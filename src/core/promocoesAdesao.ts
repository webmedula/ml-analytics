import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import { getItemBasico, getItemPromotionsRaw, getSalePriceRaw, joinPromotion, leavePromotion, MlApiError, parsePrecoDeVenda } from '../ml/mlClient';
import { getPromocoes, marcarAderida, marcarSaida, normalizarPromocao, PromocaoAtiva, type LinhaPromocao } from './promocoes';
import { diaBrasilia, paraIso } from './promocoesAcompanhamento';
import { bancoDisponivel, unidadesDoAnuncioNoPeriodo } from '../db/banco';

/**
 * ADERIR A UMA PROMOCAO DO MERCADO LIVRE (v39, trazido do ml-actions v22).
 *
 * Simular le tudo de novo no ML, monta o pedido e mostra a conta. Aderir so com o token da
 * simulacao + confirmacao "ADERIR" + PROMOCOES_ENABLED=true.
 *
 * O ML NAO tem rota de "validar sem gravar" para promocoes: a simulacao confere localmente o que
 * da (promocao aberta, preco na faixa, estoque da relampago no minimo/maximo). O resto so o ML
 * responde na hora de aderir, e a resposta (aceite ou recusa) vai pro historico.
 *
 * Este e o UNICO ponto do analytics que escreve no ML. Nenhuma ferramenta do assistente (e
 * portanto do Gerente no Telegram) chama isto: a adesao e so pelo painel.
 */

export class AdesaoBloqueada extends Error {}

/** Tipos que a adesao suporta e o que cada um precisa. */
type Modo = 'oferta_pronta' | 'preco' | 'preco_e_estoque' | 'so_campanha' | 'relampago_coparticipada';
export const MODO_DO_TIPO: Record<string, Modo> = {
  SMART: 'oferta_pronta',
  PRICE_MATCHING: 'oferta_pronta',
  PRICE_MATCHING_MELI_ALL: 'oferta_pronta',
  // SMART_LIGHTNING (relampago co-participada): a doc do ML nao documenta a adesao. O corpo de SMART
  // (promotion_id + offer_id CANDIDATE-...) voltou 400 sem motivo no MLB5332741758 (2026-11-04). Como
  // e relampago, o ML deve exigir o estoque reservado: tenta formatos com stock, um de cada vez, so
  // enquanto o ML responder 400 (recusa = nada foi gravado). Todas as tentativas vao pro historico.
  SMART_LIGHTNING: 'relampago_coparticipada',
  UNHEALTHY_STOCK: 'oferta_pronta',
  DEAL: 'preco',
  DOD: 'preco',
  LIGHTNING: 'preco_e_estoque',
  MARKETPLACE_CAMPAIGN: 'so_campanha',
  // Campanha criada pelo proprio vendedor (ex.: "OUTUBRO 2026"): entra com um preco na faixa.
  SELLER_CAMPAIGN: 'preco',
};


const num = (v: unknown): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const pos = (...vs: unknown[]): number | null => {
  for (const v of vs) {
    const n = num(v);
    if (n != null && n > 0) return n;
  }
  return null;
};
const r2 = (v: number) => Math.round(v * 100) / 100;

export interface PromocaoDoAnuncio {
  promocaoId: string | null;
  tipo: string;
  rotulo: string;
  nome: string | null;
  status: string;
  /** como a aba mostra: proposta, ativa, programada... */
  situacao: string;
  ofertaId: string | null;
  precoOferta: number | null;
  precoSugerido: number | null;
  precoMinimo: number | null;
  precoMaximo: number | null;
  precoOriginal: number | null;
  mlPercentual: number | null;
  estoqueMinimo: number | null;
  estoqueMaximo: number | null;
  inicio: string | null;
  fim: string | null;
  /** o sistema sabe aderir a este tipo? */
  suportada: boolean;
  /** a promocao ainda aceita adesao? (candidata, ou oferta pronta do ML ainda nao aceita) */
  aberta: boolean;
}

/**
 * Le uma promocao crua do ML para a adesao. `aberta` usa a MESMA regra da aba Promocoes
 * (situacaoDaPromocao): so o que a aba mostra como "nova proposta" pode ser aderido. Isso evita
 * oferecer de novo a oferta que ja esta ATIVA (SMART "started" que define o preco) ou a PROGRAMADA.
 * `precoSugerido` e o preco que a aba propoe (candidata de campanha nao passa do preco de hoje).
 */
export function lerPromocao(raw: any, ativa: PromocaoAtiva | null = null, precoCheio: number | null = null, precoHoje: number | null = null): PromocaoDoAnuncio {
  const n = normalizarPromocao(raw, precoCheio, ativa, precoHoje);
  const modo = MODO_DO_TIPO[n.tipo];
  return {
    promocaoId: n.promocaoId,
    tipo: n.tipo,
    rotulo: n.rotulo,
    nome: n.nome,
    status: n.status.toLowerCase(),
    situacao: n.situacao,
    ofertaId: n.ofertaId,
    precoOferta: pos(raw?.price),
    precoSugerido: n.situacao === 'proposta' ? n.precoProposto : pos(raw?.suggested_discounted_price),
    precoMinimo: n.precoMinimo,
    precoMaximo: n.precoMaximo,
    precoOriginal: n.precoOriginal,
    mlPercentual: n.mlPercentual,
    estoqueMinimo: num(raw?.stock?.min),
    estoqueMaximo: num(raw?.stock?.max),
    inicio: n.inicio,
    fim: n.fim,
    suportada: !!modo,
    aberta: n.situacao === 'proposta',
  };
}

export interface PedidoDeAdesao {
  corpo: Record<string, unknown>;
  /** formatos alternativos, tentados em ordem so se o ML recusar o anterior com 400 */
  alternativas?: Record<string, unknown>[];
  precoFinal: number | null;
}

/**
 * Monta o corpo do POST /seller-promotions/items/{id}. Funcao PURA.
 * - oferta pronta do ML (SMART, PRICE_MATCHING...): aceita a oferta que o ML ja calculou (offer_id).
 * - campanha/oferta do dia: precisa de um preco dentro da faixa.
 * - relampago: preco e quantidade reservada para a oferta.
 */
export function montarPedido(p: PromocaoDoAnuncio, escolha: { preco?: number | null; estoque?: number | null }): PedidoDeAdesao {
  const modo = MODO_DO_TIPO[p.tipo];
  if (!modo) throw new AdesaoBloqueada(`O sistema ainda nao sabe aderir a "${p.rotulo}". Use a tela de promocoes do ML.`);
  if (!p.aberta) throw new AdesaoBloqueada(`Esta promocao nao esta aberta para adesao (status "${p.status}"). A aba mostra como ${p.situacao.toUpperCase()}: voce ja participa.`);

  const base: Record<string, unknown> = { promotion_type: p.tipo };
  if (p.promocaoId) base.promotion_id = p.promocaoId;

  if (modo === 'oferta_pronta') {
    if (!p.ofertaId) throw new AdesaoBloqueada('O ML nao informou o id da oferta (ref_id/offer_id) para aceitar.');
    return { corpo: { ...base, offer_id: p.ofertaId }, precoFinal: p.precoOferta };
  }
  if (modo === 'so_campanha') return { corpo: base, precoFinal: p.precoOferta ?? p.precoSugerido };

  if (modo === 'relampago_coparticipada') {
    const estoque = num(escolha.estoque) ?? p.estoqueMinimo ?? 1;
    if (p.estoqueMinimo != null && estoque < p.estoqueMinimo) throw new AdesaoBloqueada(`A relampago exige ao menos ${p.estoqueMinimo} unidade(s).`);
    if (p.estoqueMaximo != null && estoque > p.estoqueMaximo) throw new AdesaoBloqueada(`A relampago aceita no maximo ${p.estoqueMaximo} unidade(s).`);
    const stock = Math.trunc(estoque);
    const comOferta = p.ofertaId ? { offer_id: p.ofertaId } : {};
    return {
      corpo: { ...base, ...comOferta, stock },
      alternativas: [
        { ...base, stock },
        ...(p.precoOferta ? [{ ...base, deal_price: p.precoOferta, stock }] : []),
        ...(p.precoOferta ? [{ ...base, ...comOferta, deal_price: p.precoOferta, stock }] : []),
      ],
      precoFinal: p.precoOferta,
    };
  }

  const preco = num(escolha.preco) ?? p.precoSugerido ?? p.precoMaximo;
  if (preco == null || preco <= 0) throw new AdesaoBloqueada('Informe o preco da oferta.');
  if (p.precoMinimo != null && preco < p.precoMinimo) throw new AdesaoBloqueada(`O ML aceita no minimo R$ ${p.precoMinimo.toFixed(2)} nesta promocao.`);
  if (p.precoMaximo != null && preco > p.precoMaximo) throw new AdesaoBloqueada(`O ML aceita no maximo R$ ${p.precoMaximo.toFixed(2)} nesta promocao.`);
  const corpo: Record<string, unknown> = { ...base, deal_price: r2(preco) };

  if (modo === 'preco_e_estoque') {
    const estoque = num(escolha.estoque) ?? p.estoqueMinimo;
    if (estoque == null || estoque <= 0) throw new AdesaoBloqueada('Informe quantas unidades reservar para a relampago.');
    if (p.estoqueMinimo != null && estoque < p.estoqueMinimo) throw new AdesaoBloqueada(`A relampago exige ao menos ${p.estoqueMinimo} unidade(s).`);
    if (p.estoqueMaximo != null && estoque > p.estoqueMaximo) throw new AdesaoBloqueada(`A relampago aceita no maximo ${p.estoqueMaximo} unidade(s).`);
    corpo.stock = Math.trunc(estoque);
  }
  return { corpo, precoFinal: r2(preco) };
}

// ------------------------------------------------------------------ simulacao e adesao

export interface SimulacaoAdesao {
  token: string;
  itemId: string;
  titulo: string | null;
  precoCheio: number | null;
  promocao: PromocaoDoAnuncio;
  corpo: Record<string, unknown>;
  alternativas?: Record<string, unknown>[];
  precoFinal: number | null;
  descontoPercentual: number | null;
  mlBanca: number | null;
  avisos: string[];
  simuladoEm: string;
  escritaHabilitada: boolean;
  /** v85: a conta da aba (antes x na promocao), guardada no historico ao aderir */
  conta: ContaDaAdesao;
}

/** v85: o que a aba mostrava para esta promocao na hora da adesao. */
export interface ContaDaAdesao {
  precoAntes: number | null;
  voceRecebeAntes: number | null;
  voceRecebe: number | null;
  /** voceRecebe - voceRecebeAntes. null quando o preco aderido nao e o que a aba calculou. */
  diferencaPorVenda: number | null;
  inicio: string | null;
  fim: string | null;
}

/**
 * v85: acha na varredura a linha da promocao e devolve a conta dela. PURA.
 * Se o preco aderido for diferente do proposto (preco digitado a mao), o "a mais por venda" da aba
 * nao vale para ele: fica null, mas o preco e o "recebia antes" continuam.
 */
export function contaDoCache(
  linhas: LinhaPromocao[],
  itemId: string,
  promo: Pick<PromocaoDoAnuncio, 'tipo' | 'promocaoId' | 'inicio' | 'fim'>,
  precoFinal: number | null,
): ContaDaAdesao {
  const doAnuncio = linhas.filter((l) => l.itemId === itemId && l.tipo === promo.tipo);
  const l = (promo.promocaoId ? doAnuncio.find((x) => x.promocaoId === promo.promocaoId) : null) ?? (doAnuncio.length === 1 ? doAnuncio[0] : null);
  if (!l) return { precoAntes: null, voceRecebeAntes: null, voceRecebe: null, diferencaPorVenda: null, inicio: promo.inicio, fim: promo.fim };
  const mesmoPreco = precoFinal == null || l.precoProposto == null || Math.abs(precoFinal - l.precoProposto) < 0.015;
  return {
    precoAntes: l.precoAtual ?? null,
    voceRecebeAntes: l.voceRecebeHoje ?? null,
    voceRecebe: mesmoPreco ? l.voceRecebe ?? null : null,
    diferencaPorVenda: mesmoPreco ? l.diferencaPorVenda ?? null : null,
    inicio: promo.inicio ?? l.inicio ?? null,
    fim: promo.fim ?? l.fim ?? null,
  };
}

const TTL_MS = 30 * 60 * 1000;
const simulacoes = new Map<string, SimulacaoAdesao>();

function limparExpiradas(): void {
  const agora = Date.now();
  for (const [t, s] of simulacoes) if (agora - Date.parse(s.simuladoEm) > TTL_MS) simulacoes.delete(t);
}

/** Le de novo no ML as promocoes do anuncio e qual delas define o preco agora. */
export async function listarPromocoes(itemId: string, precoCheio: number | null = null): Promise<PromocaoDoAnuncio[]> {
  const [brutos, venda] = await Promise.all([
    getItemPromotionsRaw(itemId),
    getSalePriceRaw(itemId).then(parsePrecoDeVenda).catch(() => null),
  ]);
  const ativa = venda ? { promocaoId: venda.promocaoAtivaId, ofertaId: venda.ofertaAtivaId } : null;
  return brutos.map((raw) => lerPromocao(raw, ativa, precoCheio ?? venda?.precoCheio ?? null, venda?.preco ?? null));
}

/** Escolhe a promocao pedida na lista fresca do ML: pelo id, ou pelo tipo quando nao ha id. */
export function acharPromocao(lista: PromocaoDoAnuncio[], promocaoId?: string | null, tipo?: string | null): PromocaoDoAnuncio | null {
  if (promocaoId) return lista.find((p) => p.promocaoId === promocaoId) ?? null;
  const t = String(tipo || '').toUpperCase();
  const doTipo = lista.filter((p) => p.tipo === t);
  return doTipo.length === 1 ? doTipo[0] : null;
}

export async function simularAdesao(
  itemId: string,
  pedido: { promocaoId?: string | null; tipo?: string | null; preco?: number | null; estoque?: number | null },
): Promise<SimulacaoAdesao> {
  const id = String(itemId || '').trim().toUpperCase();
  if (!/^[A-Z]{3}\d+$/.test(id)) throw new AdesaoBloqueada('Informe um MLB valido.');
  const item = await getItemBasico(id);
  const lista = await listarPromocoes(id, num(item?.price));
  const promo = acharPromocao(lista, pedido.promocaoId, pedido.tipo);
  if (!promo) throw new AdesaoBloqueada('Essa promocao nao aparece mais para este anuncio no ML (pode ter encerrado).');

  const { corpo, alternativas, precoFinal } = montarPedido(promo, pedido);
  const precoCheio = num(item?.price);
  const avisos: string[] = [];
  if (item?.status !== 'active') avisos.push(`O anuncio esta "${item?.status}", nao ativo.`);
  if (promo.tipo === 'LIGHTNING' || promo.tipo === 'SMART_LIGHTNING') avisos.push('Relampago tem poucas horas e estoque reservado: confira o estoque antes.');
  if (promo.tipo === 'SMART_LIGHTNING') avisos.push('Relampago co-participada: o ML nao documenta o formato da adesao. O sistema tenta alguns formatos; se o ML recusar todos, nada muda e a adesao fica pela tela do ML.');
  const outras = lista.filter((p) => p !== promo && (p.situacao === 'ativa' || p.situacao === 'programada'));
  if (outras.length) avisos.push(`O anuncio ja esta em: ${outras.map((o) => o.nome || o.rotulo).join(', ')}. O ML aplica o menor preco entre elas.`);

  limparExpiradas();
  const sim: SimulacaoAdesao = {
    token: crypto.randomBytes(12).toString('hex'),
    itemId: id,
    titulo: item?.title ?? null,
    precoCheio,
    promocao: promo,
    corpo,
    alternativas,
    precoFinal,
    descontoPercentual: precoCheio && precoFinal ? r2((1 - precoFinal / precoCheio) * 100) : null,
    mlBanca: promo.mlPercentual && (promo.precoOriginal ?? precoCheio) ? r2(((promo.precoOriginal ?? precoCheio)! * promo.mlPercentual) / 100) : null,
    avisos,
    simuladoEm: new Date().toISOString(),
    escritaHabilitada: config.promocoesEnabled,
    conta: contaDoCache(getPromocoes()?.itens ?? [], id, promo, precoFinal),
  };
  simulacoes.set(sim.token, sim);
  logger.info(`[PROMOCAO] Simulacao ${sim.token}: ${id} ${promo.tipo} ${promo.promocaoId ?? ''} ${JSON.stringify(corpo)}`);
  return sim;
}

export interface RegistroAdesao {
  quando: string;
  itemId: string;
  titulo: string | null;
  tipo: string;
  promocaoId: string | null;
  nome: string | null;
  corpo: Record<string, unknown>;
  precoFinal: number | null;
  status: 'sucesso' | 'erro';
  /** v64: quem pediu a adesao. Ausente em registro antigo = painel. */
  origem?: 'painel' | 'automatico';
  respostaMl: unknown;
  erro: string | null;
  /** v85: preco e "voce recebe" antes x na promocao (ausente em registro antigo) */
  conta?: ContaDaAdesao;
}

export function lerHistoricoAdesoes(): RegistroAdesao[] {
  try {
    return fs.existsSync(config.promocoesHistoricoPath) ? JSON.parse(fs.readFileSync(config.promocoesHistoricoPath, 'utf-8')) : [];
  } catch {
    return [];
  }
}

function gravar(r: RegistroAdesao): void {
  const lista = [r, ...lerHistoricoAdesoes()].slice(0, 500);
  fs.mkdirSync(path.dirname(config.promocoesHistoricoPath), { recursive: true });
  const tmp = config.promocoesHistoricoPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(lista, null, 2), 'utf-8');
  fs.renameSync(tmp, config.promocoesHistoricoPath);
}

export async function aderir(token: string, origem: 'painel' | 'automatico' = 'painel'): Promise<RegistroAdesao> {
  if (!config.promocoesEnabled) throw new AdesaoBloqueada('Adesao desligada. Ligue PROMOCOES_ENABLED=true no servico para aderir.');
  limparExpiradas();
  const sim = simulacoes.get(token);
  if (!sim) throw new AdesaoBloqueada('Simulacao expirada ou inexistente. Simule de novo.');
  simulacoes.delete(token); // um token, uma adesao: clique duplo nao vira dois POST

  const base = { quando: new Date().toISOString(), origem, itemId: sim.itemId, titulo: sim.titulo, tipo: sim.promocao.tipo, promocaoId: sim.promocao.promocaoId, nome: sim.promocao.nome, corpo: sim.corpo, precoFinal: sim.precoFinal, conta: sim.conta };
  const corpos = [sim.corpo, ...(sim.alternativas ?? [])];
  const tentativas: { corpo: Record<string, unknown>; resposta: unknown }[] = [];
  let ultimoErro: any = null;
  for (const corpo of corpos) {
    try {
      const resposta = await joinPromotion(sim.itemId, corpo);
      const r: RegistroAdesao = { ...base, corpo, status: 'sucesso', respostaMl: tentativas.length ? { resposta, recusadasAntes: tentativas } : resposta, erro: null };
      gravar(r);
      marcarAderida(sim.itemId, sim.promocao.tipo, sim.promocao.promocaoId);
      logger.info(`[PROMOCAO] Aderiu ${sim.itemId} a ${sim.promocao.tipo} ${sim.promocao.promocaoId ?? ''} com ${JSON.stringify(corpo)}.`);
      return r;
    } catch (err: any) {
      ultimoErro = err;
      tentativas.push({ corpo, resposta: err instanceof MlApiError ? err.corpo ?? { status: err.status, message: err.message } : String(err?.message || err) });
      // So segue pro proximo formato quando o ML recusou o pedido (400). Qualquer outra coisa
      // (timeout, 5xx) pode ter gravado: para aqui.
      if (!(err instanceof MlApiError && err.status === 400)) break;
    }
  }
  {
    const err = ultimoErro;
    const r: RegistroAdesao = {
      ...base,
      status: 'erro',
      respostaMl: tentativas.length > 1 ? { tentativas } : tentativas[0]?.resposta ?? null,
      erro: err instanceof MlApiError ? `${err.status}: ${err.message}${err.causas.length ? ' — ' + err.causas.join('; ') : ''}${tentativas.length > 1 ? ` (${tentativas.length} formatos tentados)` : ''}` : String(err?.message || err),
    };
    gravar(r);
    logger.warn(`[PROMOCAO] ML recusou a adesao de ${sim.itemId}: ${r.erro}`);
    return r;
  }
}

/**
 * v114: tira o anuncio de UMA promocao em que ele esta (a anterior, quando ja entrou numa que paga
 * mais). Mesma trava PROMOCOES_ENABLED da adesao. Devolve null se deu certo, ou o erro do ML.
 */
export async function sairDaPromocao(itemId: string, p: { tipo: string; promocaoId: string | null; ofertaId: string | null }): Promise<string | null> {
  if (!config.promocoesEnabled) throw new AdesaoBloqueada('Saida desligada. Ligue PROMOCOES_ENABLED=true no servico.');
  try {
    const resposta = await leavePromotion(itemId, p);
    marcarSaida(itemId, p.tipo, p.promocaoId, p.ofertaId);
    logger.info(`[PROMOCAO] Saiu de ${itemId} ${p.tipo} ${p.promocaoId ?? ''} ${p.ofertaId ?? ''}: ${JSON.stringify(resposta ?? null)}`);
    return null;
  } catch (err: any) {
    const erro = err instanceof MlApiError ? `${err.status}: ${err.message}${err.causas.length ? ' — ' + err.causas.join('; ') : ''}` : String(err?.message || err);
    logger.warn(`[PROMOCAO] ML recusou a saida de ${itemId} ${p.tipo} ${p.promocaoId ?? ''}: ${erro}`);
    return erro;
  }
}

// ------------------------------------------------------------------ historico no painel (v85)

export interface LinhaHistorico {
  quando: string;
  origem: 'painel' | 'automatico';
  itemId: string;
  titulo: string | null;
  tipo: string;
  nome: string | null;
  precoFinal: number | null;
  precoAntes: number | null;
  diferencaPorVenda: number | null;
  fim: string | null;
  aceita: boolean;
  erro: string | null;
  /** vendas do anuncio desde a adesao (ate o fim da promocao), do banco local */
  vendasDesde: number | null;
  /** vendasDesde x diferencaPorVenda */
  ganhoDesde: number | null;
}

export interface HistoricoAdesoes {
  aceitas: number;
  automaticas: number;
  recusadas: number;
  ganhoDesde: number;
  linhas: LinhaHistorico[];
}

/** Monta o historico da aba. PURA: recebe a funcao que conta as vendas. */
export function montarHistorico(
  registros: RegistroAdesao[],
  vendas: ((itemId: string, de: string, ate: string) => number) | null,
  agoraMs = Date.now(),
): HistoricoAdesoes {
  const linhas: LinhaHistorico[] = registros.map((r) => {
    const aceita = r.status === 'sucesso';
    const dif = r.conta?.diferencaPorVenda ?? null;
    let vendasDesde: number | null = null;
    if (aceita && vendas) {
      const ini = Math.max(Date.parse(r.quando), Date.parse(paraIso(r.conta?.inicio ?? null) ?? '') || 0);
      const fimMs = Date.parse(paraIso(r.conta?.fim ?? null) ?? '');
      const ate = Math.min(agoraMs, Number.isFinite(fimMs) ? fimMs : agoraMs);
      if (Number.isFinite(ini) && ate >= ini) {
        try {
          vendasDesde = vendas(r.itemId, diaBrasilia(ini), diaBrasilia(ate));
        } catch {
          vendasDesde = null;
        }
      } else vendasDesde = 0;
    }
    return {
      quando: r.quando,
      origem: r.origem ?? 'painel',
      itemId: r.itemId,
      titulo: r.titulo,
      tipo: r.tipo,
      nome: r.nome,
      precoFinal: r.precoFinal,
      precoAntes: r.conta?.precoAntes ?? null,
      diferencaPorVenda: dif,
      fim: r.conta?.fim ?? null,
      aceita,
      erro: r.erro,
      vendasDesde,
      ganhoDesde: vendasDesde != null && dif != null ? r2(vendasDesde * dif) : null,
    };
  });
  const ok = linhas.filter((l) => l.aceita);
  return {
    aceitas: ok.length,
    automaticas: ok.filter((l) => l.origem === 'automatico').length,
    recusadas: linhas.length - ok.length,
    ganhoDesde: r2(ok.reduce((t, l) => t + (l.ganhoDesde ?? 0), 0)),
    linhas,
  };
}

export function historicoParaPainel(): HistoricoAdesoes {
  const banco = (() => {
    try {
      return bancoDisponivel();
    } catch {
      return false;
    }
  })();
  return montarHistorico(lerHistoricoAdesoes(), banco ? unidadesDoAnuncioNoPeriodo : null);
}
