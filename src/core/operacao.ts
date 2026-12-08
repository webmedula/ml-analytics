import { config } from '../config';
import { logger } from '../logger';
import { getMlAuthStatus } from '../ml/mlOauthClient';
import {
  getFreteGratis, getItemPerformanceRaw, getItemsAttributes, getItemsSkus, getPurchaseExperienceRaw, getSaleFee,
  getSalePriceRaw, getSellerItemIds, parsePrecoDeVenda, type MlItemAttributes,
} from '../ml/mlClient';
import {
  custosPorSku, dataDaUltimaFoto, fotosDoAnuncio, fotosDoDia, gravarFotosAnuncios, pedidosNoPeriodo, serieDiaria,
  vendasPorAnuncioNoPeriodo, visitasPorAnuncioNoPeriodo, type FotoDoAnuncio,
} from '../db/banco';
import { getCatalogCompetition } from './catalogCompetition';
import { getMargem } from './margemScan';
import { chaveSku } from './custos';
import { freteNoEnvioDoComprador } from './freteVendedor';

/**
 * v58: OPERACAO — as metricas da "Gestao de anuncios" do ML, guardadas por dia.
 *
 * O ML mostra o agora (visitas e vendas de 7 dias, quanto voce recebe, qualidade, experiencia, catalogo,
 * estoque) e esquece. Aqui:
 * - a foto diaria de cada anuncio vai para `fotos_anuncios`;
 * - as visitas por dia vao para `visitas_diarias` (varredura de conversao) e as vendas ja estao em `vendas`;
 * - com isso sai o painel geral (periodo contra o periodo anterior) e a lista do que precisa de atencao.
 *
 * Os periodos terminam ONTEM: o dia de hoje esta pela metade e faria tudo parecer queda.
 */

// ------------------------------------------------------------------ datas (horario de Brasilia)

export function hojeBrasilia(agora = new Date()): string {
  return agora.toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

export function somarDias(data: string, n: number): string {
  return new Date(Date.parse(data + 'T12:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

/** Periodo de `dias` terminando ontem e o periodo imediatamente anterior, do mesmo tamanho. */
export function janelas(dias: number, hoje = hojeBrasilia()): { atual: { de: string; ate: string }; anterior: { de: string; ate: string } } {
  const ate = somarDias(hoje, -1);
  const de = somarDias(ate, -(dias - 1));
  return { atual: { de, ate }, anterior: { de: somarDias(de, -dias), ate: somarDias(de, -1) } };
}

// ------------------------------------------------------------------ leitura das respostas do ML (puras)

/**
 * Qualidade: o ML responde algo como { score: 76, level, buckets: [{ status, variables: [{ status, rules }] }] }.
 * Formato nao conferido nesta conta, entao lemos com tolerancia. Objetivos pendentes = itens com status
 * diferente de COMPLETED no nivel mais fundo que existir.
 */
export function lerQualidade(raw: any): { qualidade: number | null; objetivosPendentes: number | null } {
  if (!raw || typeof raw !== 'object') return { qualidade: null, objetivosPendentes: null };
  const n = Number(raw.score ?? raw.performance ?? raw.value);
  const qualidade = Number.isFinite(n) ? Math.round(n <= 1 && n > 0 && !Number.isInteger(n) ? n * 100 : n) : null;
  let pendentes: number | null = null;
  const buckets: any[] = Array.isArray(raw.buckets) ? raw.buckets : [];
  if (buckets.length) {
    pendentes = 0;
    for (const b of buckets) {
      const vars: any[] = Array.isArray(b?.variables) ? b.variables : [];
      if (vars.length) {
        for (const v of vars) if (String(v?.status ?? '').toUpperCase() !== 'COMPLETED') pendentes++;
      } else if (String(b?.status ?? '').toUpperCase() !== 'COMPLETED') pendentes++;
    }
  }
  return { qualidade, objetivosPendentes: pendentes };
}

/**
 * Experiencia de compra: algo como { reputation: { color, text, value }, title: { text } }.
 * Problema = cor vermelha/laranja/amarela, ou texto falando em problema.
 */
export function lerExperiencia(raw: any): { texto: string | null; cor: string | null; problema: boolean | null } {
  if (!raw || typeof raw !== 'object') return { texto: null, cor: null, problema: null };
  const rep = raw.reputation ?? {};
  const textoBruto = rep.text ?? raw.title?.text ?? raw.status?.text ?? raw.subtitles?.[0]?.text ?? null;
  const texto = typeof textoBruto === 'string' ? textoBruto.replace(/\{[^}]*\}/g, '').trim() || null : null;
  const corBruta = rep.color ?? raw.color ?? null;
  const cor = typeof corBruta === 'string' ? corBruta.toLowerCase() : null;
  let problema: boolean | null = null;
  if (cor) problema = /red|orange|yellow|vermelh|laranja|amarel/.test(cor);
  if (texto && /problema|ruim|aten[cç][aã]o|cr[ií]tic/i.test(texto)) problema = true;
  else if (problema == null && texto && /muito bem|bom|[oó]tim/i.test(texto)) problema = false;
  return { texto, cor, problema };
}

// ------------------------------------------------------------------ foto diaria

const r2 = (n: number | null | undefined): number | null => (n == null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);

async function etapa<T>(nome: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err: any) {
    throw new Error(`${nome}: ${err?.message || err}`);
  }
}

async function emLotes<T>(lista: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, lista.length) }, async () => {
    while (i < lista.length) await fn(lista[i++]!);
  }));
}

let fotoEmAndamento: Promise<{ data: string; anuncios: number; falhas: number }> | null = null;
let ultimaFalha: { quando: string; erro: string } | null = null;
/** v62: andamento da foto (o botao do painel acompanha). */
let andamento: { iniciadaEm: string; feitos: number; total: number } | null = null;
let ultimaFoto: { quando: string; anuncios: number; falhas: number } | null = null;

export function estadoDaFoto(): { emAndamento: boolean; iniciadaEm: string | null; feitos: number; total: number; ultima: typeof ultimaFoto; ultimaFalha: typeof ultimaFalha } {
  return { emAndamento: !!fotoEmAndamento, iniciadaEm: andamento?.iniciadaEm ?? null, feitos: andamento?.feitos ?? 0, total: andamento?.total ?? 0, ultima: ultimaFoto, ultimaFalha };
}

/** Tira a foto de hoje de todos os anuncios ativos. Regravar no mesmo dia sobrescreve. */
export function tirarFotoDaOperacao(): Promise<{ data: string; anuncios: number; falhas: number }> {
  if (fotoEmAndamento) return fotoEmAndamento;
  fotoEmAndamento = fazerFoto()
    .then((r) => { ultimaFalha = null; ultimaFoto = { quando: new Date().toISOString(), anuncios: r.anuncios, falhas: r.falhas }; return r; })
    .catch((err: any) => { ultimaFalha = { quando: new Date().toISOString(), erro: err?.message || String(err) }; throw err; })
    .finally(() => { fotoEmAndamento = null; andamento = null; });
  return fotoEmAndamento;
}

async function fazerFoto(): Promise<{ data: string; anuncios: number; falhas: number }> {
  if (!getMlAuthStatus().authenticated) throw new Error('Mercado Livre nao autorizado.');
  const inicio = Date.now();
  andamento = { iniciadaEm: new Date().toISOString(), feitos: 0, total: 0 };
  const data = hojeBrasilia();
  // v61: cada etapa diz o nome no erro (antes so chegava "Resource deprecated", sem dizer onde).
  const ids = await etapa('lista de anuncios do ML', () => getSellerItemIds(config.conversionMaxItems, false));
  const itens = await etapa('dados dos anuncios no ML', () => getItemsAttributes(ids));
  const porId = new Map<string, MlItemAttributes>(itens.map((i) => [i.id, i]));

  // SKU e custo: a varredura de margem ja junta ML + Tiny + custo digitado no painel.
  const margem = new Map((getMargem()?.anuncios ?? []).map((a) => [a.itemId, a]));
  const semSku = ids.filter((id) => !margem.get(id)?.sku);
  const skus = semSku.length ? await getItemsSkus(semSku).catch(() => new Map()) : new Map();
  let custoTiny = new Map<string, number>();
  try { custoTiny = custosPorSku(); } catch { /* sem banco de custos: segue sem */ }
  const buybox = new Map((getCatalogCompetition()?.items ?? []).map((c) => [c.itemId, c.situacao]));

  const fotos: FotoDoAnuncio[] = [];
  let falhas = 0;
  if (andamento) andamento.total = ids.length;
  await emLotes(ids, 4, async (id) => {
    if (andamento) andamento.feitos++;
    const it = porId.get(id);
    if (!it) { falhas++; return; }
    let precoAgora: number | null = null, tarifa: number | null = null, frete: number | null = null;
    try { precoAgora = parsePrecoDeVenda(await getSalePriceRaw(id))?.preco ?? null; } catch { /* usa o preco do anuncio */ }
    const preco = it.price != null ? Number(it.price) : null;
    const cobrado = precoAgora ?? preco;
    if (cobrado != null && it.listing_type_id) {
      tarifa = await getSaleFee(id.slice(0, 3), cobrado, it.listing_type_id, it.category_id).catch(() => null);
      // v100: sem frete gratis, o ML ainda pode cobrar parte do envio do vendedor: media das vendas reais.
      frete = it.shipping?.free_shipping ? await getFreteGratis(it, cobrado).catch(() => null) : freteNoEnvioDoComprador(id).valor;
    }
    const q = lerQualidade(await getItemPerformanceRaw(id).catch(() => null));
    const e = lerExperiencia(await getPurchaseExperienceRaw(id).catch(() => null));
    const m = margem.get(id);
    const sku = m?.sku ?? skus.get(id)?.sku ?? null;
    const chave = chaveSku(sku);
    const custo = m?.custo ?? (chave ? custoTiny.get(chave) ?? null : null);
    fotos.push({
      data,
      itemId: id,
      titulo: it.title ?? m?.titulo ?? null,
      sku,
      permalink: it.permalink ?? null,
      status: it.status ?? null,
      tipo: it.listing_type_id ?? null,
      preco: r2(preco),
      precoAgora: r2(cobrado),
      tarifa: r2(tarifa),
      frete: r2(frete),
      voceRecebe: cobrado != null && tarifa != null && frete != null ? r2(cobrado - tarifa - frete) : null,
      custo: r2(custo),
      estoque: it.available_quantity ?? null,
      logistica: it.shipping?.logistic_type === 'fulfillment' ? 'full' : 'deposito',
      qualidade: q.qualidade ?? (it.health != null ? Math.round(Number(it.health) * 100) : null),
      objetivosPendentes: q.objetivosPendentes,
      experienciaTexto: e.texto,
      experienciaCor: e.cor,
      experienciaProblema: e.problema,
      catalogo: !!it.catalog_listing,
      buybox: it.catalog_listing ? buybox.get(id) ?? null : null,
      tiradaEm: new Date().toISOString(),
    });
  });

  gravarFotosAnuncios(fotos);
  logger.info(`[OPERACAO] Foto de ${data}: ${fotos.length} anuncio(s), ${falhas} falha(s), ${Math.round((Date.now() - inicio) / 1000)}s.`);
  return { data, anuncios: fotos.length, falhas };
}

/** Uma foto por dia, a partir das 6h de Brasilia (o ML ja fechou o dia anterior). Confere de hora em hora. */
export function startOperacaoLoop(): void {
  const rodar = async () => {
    if (!getMlAuthStatus().authenticated) return;
    const hora = Number(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', hour12: false }));
    let ultima: string | null = null;
    try { ultima = dataDaUltimaFoto(); } catch { return; }
    if (ultima === hojeBrasilia() || (hora < 6 && ultima != null)) return;
    // Depois de uma falha, espera 3h antes de tentar de novo (nao martela o ML de hora em hora).
    if (ultimaFalha && Date.now() - Date.parse(ultimaFalha.quando) < 3 * 3600_000) return;
    try {
      await tirarFotoDaOperacao();
    } catch (err: any) {
      logger.warn('[OPERACAO] Falha na foto do dia:', err?.message || err);
    }
  };
  // Espera as outras varreduras do boot (custos, catalogo) para a foto sair completa.
  setTimeout(() => rodar().catch(() => undefined), 10 * 60_000).unref();
  setInterval(() => rodar().catch(() => undefined), 60 * 60_000).unref();
  logger.info('[OPERACAO] Foto diaria dos anuncios ligada.');
}

// ------------------------------------------------------------------ analise (pura)

export interface Limites {
  /** queda (%) de vendas/visitas/conversao que acende o alerta */
  quedaPct: number;
  /** minimo de unidades no periodo anterior para levar a queda de vendas a serio */
  minVendas: number;
  /** minimo de visitas para levar queda de visitas/conversao a serio */
  minVisitas: number;
  /** estoque para menos de X dias */
  estoqueDias: number;
  qualidadeMin: number;
  /** margem (voce recebe − custo) / preco abaixo disso = margem baixa */
  margemMinPct: number;
}

export const LIMITES_PADRAO: Limites = {
  quedaPct: config.operacaoQuedaPct,
  minVendas: config.operacaoMinVendas,
  minVisitas: config.operacaoMinVisitas,
  estoqueDias: config.operacaoEstoqueDias,
  qualidadeMin: config.operacaoQualidadeMin,
  margemMinPct: config.operacaoMargemMinPct,
};

export interface EntradaDoAnuncio {
  itemId: string;
  titulo: string | null;
  permalink: string | null;
  sku: string | null;
  unidades: number;
  unidadesAnt: number;
  bruto: number;
  brutoAnt: number;
  visitas: number;
  visitasAnt: number;
  /** unidades nos ultimos 30 dias: ritmo de venda para o estoque */
  unidades30: number;
  foto: FotoDoAnuncio | null;
}

export type Gravidade = 'alta' | 'media' | 'baixa';
export interface Motivo { codigo: string; gravidade: Gravidade; texto: string; acao: string }

const pct = (a: number, b: number): number | null => (b > 0 ? Math.round(((a - b) / b) * 1000) / 10 : null);
const conv = (u: number, v: number): number | null => (v > 0 ? Math.round((u / v) * 1000) / 10 : null);
const br = (n: number): string => String(Math.round(n * 10) / 10).replace('.', ',');

/** Por que este anuncio precisa de atencao. Lista vazia = esta bem. */
export function motivosDeAtencao(a: EntradaDoAnuncio, mediaConversao: number | null, lim: Limites = LIMITES_PADRAO, dias = 7): Motivo[] {
  const out: Motivo[] = [];
  const f = a.foto;
  const queda = 1 - lim.quedaPct / 100;

  if (f?.estoque === 0 && a.unidades30 > 0) {
    out.push({ codigo: 'sem_estoque', gravidade: 'alta', texto: `Sem estoque. Vendeu ${a.unidades30} un. nos últimos 30 dias.`, acao: 'Repor o estoque ou pausar o anúncio.' });
  } else if (f?.estoque != null && f.estoque > 0 && a.unidades30 > 0) {
    const diasDeEstoque = f.estoque / (a.unidades30 / 30);
    if (diasDeEstoque < lim.estoqueDias) {
      out.push({
        codigo: 'estoque_acabando', gravidade: diasDeEstoque < 7 ? 'alta' : 'media',
        texto: `Estoque de ${f.estoque} un. dá para uns ${Math.max(1, Math.round(diasDeEstoque))} dias no ritmo atual.`,
        acao: 'Programar reposição.',
      });
    }
  }

  if (f?.custo != null && f.voceRecebe != null) {
    const sobra = f.voceRecebe - f.custo;
    const base = f.precoAgora ?? f.preco;
    if (sobra < 0) {
      out.push({ codigo: 'margem_negativa', gravidade: 'alta', texto: `Prejuízo: recebe R$ ${br(f.voceRecebe)} e o produto custa R$ ${br(f.custo)}.`, acao: 'Rever preço, promoção ou custo cadastrado.' });
    } else if (base && (sobra / base) * 100 < lim.margemMinPct) {
      out.push({ codigo: 'margem_baixa', gravidade: 'media', texto: `Sobra só R$ ${br(sobra)} por venda (${br((sobra / base) * 100)}% do preço).`, acao: 'Rever preço ou promoção.' });
    }
  }

  if (f?.buybox === 'perdendo') {
    out.push({
      codigo: 'perdendo_catalogo', gravidade: a.unidades + a.unidadesAnt > 0 ? 'alta' : 'media',
      texto: 'Perdendo no catálogo: outro vendedor aparece na frente.', acao: 'Ver o preço para ganhar na aba Hoje.',
    });
  }

  if (a.unidadesAnt >= lim.minVendas && a.unidades <= a.unidadesAnt * queda) {
    const p = pct(a.unidades, a.unidadesAnt)!;
    out.push({
      codigo: 'vendas_caindo', gravidade: p <= -50 ? 'alta' : 'media',
      texto: `Vendas caíram ${br(-p)}%: ${a.unidades} un. nos últimos ${dias} dias contra ${a.unidadesAnt} antes.`,
      acao: 'Ver se mudou preço, promoção, estoque ou concorrente.',
    });
  }

  const visitasCairam = a.visitasAnt >= lim.minVisitas && a.visitas <= a.visitasAnt * queda;
  if (visitasCairam) {
    out.push({
      codigo: 'visitas_caindo', gravidade: 'media',
      texto: `Visitas caíram ${br(-pct(a.visitas, a.visitasAnt)!)}%: ${a.visitas} contra ${a.visitasAnt}.`,
      acao: 'Ver posição na busca, publicidade e se alguma promoção acabou.',
    });
  }

  const c = conv(a.unidades, a.visitas);
  const cAnt = conv(a.unidadesAnt, a.visitasAnt);
  if (!visitasCairam && a.visitas >= lim.minVisitas && c != null && cAnt != null && cAnt > 0 && c <= cAnt * queda) {
    out.push({
      codigo: 'conversao_caindo', gravidade: 'media',
      texto: `Conversão caiu de ${br(cAnt)}% para ${br(c)}%: as pessoas visitam mas compram menos.`,
      acao: 'Comparar preço e frete com concorrentes; olhar perguntas e opiniões recentes.',
    });
  } else if (a.visitas >= lim.minVisitas * 2 && c != null && mediaConversao != null && c < mediaConversao / 2) {
    out.push({
      codigo: 'conversao_baixa', gravidade: 'baixa',
      texto: `Muita visita e pouca venda: conversão de ${br(c)}% (média da loja ${br(mediaConversao)}%).`,
      acao: 'Rever fotos, título, preço e frete.',
    });
  }

  if (f?.experienciaProblema) {
    out.push({ codigo: 'experiencia_ruim', gravidade: 'media', texto: `Experiência de compra: ${f.experienciaTexto || 'com problemas'}.`, acao: 'Ver reclamações e devoluções do anúncio no ML.' });
  }

  if (f?.qualidade != null && f.qualidade < lim.qualidadeMin) {
    out.push({
      codigo: 'qualidade_baixa', gravidade: 'baixa',
      texto: `Qualidade ${f.qualidade}${f.objetivosPendentes ? ` (${f.objetivosPendentes} objetivo(s) pendente(s))` : ''}.`,
      acao: 'Completar ficha técnica, fotos e vídeo pedidos pelo ML.',
    });
  }

  return out;
}

const PESO: Record<Gravidade, number> = { alta: 3, media: 2, baixa: 1 };

export interface LinhaDeAtencao {
  itemId: string;
  titulo: string | null;
  permalink: string | null;
  sku: string | null;
  gravidade: Gravidade;
  motivos: Motivo[];
  unidades: number;
  unidadesAnt: number;
  bruto: number;
  brutoAnt: number;
  visitas: number;
  visitasAnt: number;
  conversao: number | null;
  conversaoAnt: number | null;
  estoque: number | null;
  logistica: string | null;
  qualidade: number | null;
  experiencia: string | null;
  precoAgora: number | null;
  voceRecebe: number | null;
  custo: number | null;
}

/** Monta e ordena: mais grave primeiro; no empate, o que mais fatura (ou faturava). */
export function listaDeAtencao(entradas: EntradaDoAnuncio[], mediaConversao: number | null, lim: Limites = LIMITES_PADRAO, dias = 7): LinhaDeAtencao[] {
  const out: LinhaDeAtencao[] = [];
  for (const a of entradas) {
    const motivos = motivosDeAtencao(a, mediaConversao, lim, dias);
    if (!motivos.length) continue;
    motivos.sort((x, y) => PESO[y.gravidade] - PESO[x.gravidade]);
    out.push({
      itemId: a.itemId, titulo: a.titulo, permalink: a.permalink, sku: a.sku,
      gravidade: motivos[0].gravidade, motivos,
      unidades: a.unidades, unidadesAnt: a.unidadesAnt, bruto: r2(a.bruto)!, brutoAnt: r2(a.brutoAnt)!,
      visitas: a.visitas, visitasAnt: a.visitasAnt,
      conversao: conv(a.unidades, a.visitas), conversaoAnt: conv(a.unidadesAnt, a.visitasAnt),
      estoque: a.foto?.estoque ?? null, logistica: a.foto?.logistica ?? null, qualidade: a.foto?.qualidade ?? null,
      experiencia: a.foto?.experienciaTexto ?? null, precoAgora: a.foto?.precoAgora ?? null,
      voceRecebe: a.foto?.voceRecebe ?? null, custo: a.foto?.custo ?? null,
    });
  }
  const peso = (l: LinhaDeAtencao) => l.motivos.reduce((t, m) => t + PESO[m.gravidade], 0);
  out.sort((x, y) => PESO[y.gravidade] - PESO[x.gravidade] || Math.max(y.bruto, y.brutoAnt) - Math.max(x.bruto, x.brutoAnt) || peso(y) - peso(x));
  return out;
}

export interface Totais {
  faturamento: number;
  pedidos: number;
  unidades: number;
  ticketMedio: number | null;
  visitas: number;
  conversao: number | null;
  comissao: number;
  frete: number;
  /** faturamento − comissao − frete */
  liquido: number;
  /** liquido − custo, so dos anuncios com custo */
  lucro: number | null;
  /** parte do faturamento que tem custo conhecido, em % */
  coberturaDoCusto: number | null;
}

export function totalizar(
  vendas: Array<{ item_id: string; unidades: number; bruto: number; comissao: number; frete: number }>,
  pedidos: number,
  visitas: number,
  custoDoAnuncio: (itemId: string) => number | null,
): Totais {
  let faturamento = 0, unidades = 0, comissao = 0, frete = 0, lucro = 0, brutoComCusto = 0;
  for (const v of vendas) {
    faturamento += v.bruto; unidades += v.unidades; comissao += v.comissao; frete += v.frete;
    const c = custoDoAnuncio(v.item_id);
    if (c != null) { lucro += v.bruto - v.comissao - v.frete - c * v.unidades; brutoComCusto += v.bruto; }
  }
  return {
    faturamento: r2(faturamento)!, pedidos, unidades,
    ticketMedio: pedidos > 0 ? r2(faturamento / pedidos) : null,
    visitas, conversao: conv(unidades, visitas),
    comissao: r2(comissao)!, frete: r2(frete)!, liquido: r2(faturamento - comissao - frete)!,
    lucro: brutoComCusto > 0 ? r2(lucro) : null,
    coberturaDoCusto: faturamento > 0 ? Math.round((brutoComCusto / faturamento) * 1000) / 10 : null,
  };
}

// ------------------------------------------------------------------ consulta (banco)

export interface ConsultaOperacao {
  dias: number;
  periodo: { de: string; ate: string };
  periodoAnterior: { de: string; ate: string };
  atual: Totais;
  anterior: Totais;
  serie: Array<{ data: string; bruto: number; unidades: number; pedidos: number; visitas: number }>;
  saude: {
    fotoDe: string | null;
    anuncios: number;
    qualidadeMedia: number | null;
    qualidadeBaixa: number;
    experienciaComProblema: number;
    perdendoCatalogo: number;
    semEstoque: number;
    estoqueFull: number;
    estoqueDeposito: number;
    valorEmEstoque: number | null;
  };
  topAnuncios: Array<{ itemId: string; titulo: string | null; permalink: string | null; bruto: number; brutoAnt: number; unidades: number; visitas: number; conversao: number | null }>;
  atencao: LinhaDeAtencao[];
  resumoAtencao: Record<string, number>;
  avisos: string[];
  ultimaFalhaDaFoto: { quando: string; erro: string } | null;
  foto: ReturnType<typeof estadoDaFoto>;
}

export function consultarOperacao(dias = 7, lim: Limites = LIMITES_PADRAO): ConsultaOperacao {
  const d = Math.min(90, Math.max(1, Math.round(dias)));
  const { atual, anterior } = janelas(d);
  const v = vendasPorAnuncioNoPeriodo(atual.de, atual.ate);
  const vAnt = vendasPorAnuncioNoPeriodo(anterior.de, anterior.ate);
  const j30 = janelas(30).atual;
  const v30 = new Map(vendasPorAnuncioNoPeriodo(j30.de, j30.ate).map((x) => [x.item_id, x]));
  const vis = visitasPorAnuncioNoPeriodo(atual.de, atual.ate);
  const visAnt = visitasPorAnuncioNoPeriodo(anterior.de, anterior.ate);

  const fotoDe = dataDaUltimaFoto();
  const fotos = fotoDe ? fotosDoDia(fotoDe) : [];
  const fotoPorId = new Map(fotos.map((f) => [f.itemId, f]));
  let custoSku = new Map<string, number>();
  try { custoSku = custosPorSku(); } catch { /* sem custos */ }
  const skuPorId = new Map<string, string | null>([...v, ...vAnt].map((x) => [x.item_id, x.sku]));
  const custoDoAnuncio = (id: string): number | null => {
    const f = fotoPorId.get(id);
    if (f?.custo != null) return f.custo;
    const k = chaveSku(f?.sku ?? skuPorId.get(id) ?? null);
    return k ? custoSku.get(k) ?? null : null;
  };
  const somaVis = (m: Map<string, number>) => [...m.values()].reduce((t, x) => t + x, 0);
  const tAtual = totalizar(v, pedidosNoPeriodo(atual.de, atual.ate), somaVis(vis), custoDoAnuncio);
  const tAnt = totalizar(vAnt, pedidosNoPeriodo(anterior.de, anterior.ate), somaVis(visAnt), custoDoAnuncio);

  // Anuncios: os da foto (ativos) + os que venderam em algum dos dois periodos.
  const vPorId = new Map(v.map((x) => [x.item_id, x]));
  const vAntPorId = new Map(vAnt.map((x) => [x.item_id, x]));
  const ids = new Set<string>([...fotoPorId.keys(), ...vPorId.keys(), ...vAntPorId.keys()]);
  const entradas: EntradaDoAnuncio[] = [...ids].map((id) => {
    const a = vPorId.get(id), b = vAntPorId.get(id), f = fotoPorId.get(id) ?? null;
    return {
      itemId: id, titulo: f?.titulo ?? a?.titulo ?? b?.titulo ?? null, permalink: f?.permalink ?? null, sku: f?.sku ?? a?.sku ?? b?.sku ?? null,
      unidades: a?.unidades ?? 0, unidadesAnt: b?.unidades ?? 0, bruto: a?.bruto ?? 0, brutoAnt: b?.bruto ?? 0,
      visitas: vis.get(id) ?? 0, visitasAnt: visAnt.get(id) ?? 0, unidades30: v30.get(id)?.unidades ?? 0, foto: f,
    };
  });
  const atencao = listaDeAtencao(entradas, tAtual.conversao, lim, d);
  const resumoAtencao: Record<string, number> = {};
  for (const l of atencao) for (const m of l.motivos) resumoAtencao[m.codigo] = (resumoAtencao[m.codigo] ?? 0) + 1;

  const comQualidade = fotos.filter((f) => f.qualidade != null);
  let valorEmEstoque = 0, temValor = false;
  for (const f of fotos) if (f.custo != null && f.estoque) { valorEmEstoque += f.custo * f.estoque; temValor = true; }

  const topAnuncios = entradas
    .filter((e) => e.bruto > 0 || e.brutoAnt > 0)
    .sort((x, y) => y.bruto - x.bruto)
    .slice(0, 15)
    .map((e) => ({ itemId: e.itemId, titulo: e.titulo, permalink: e.permalink, bruto: r2(e.bruto)!, brutoAnt: r2(e.brutoAnt)!, unidades: e.unidades, visitas: e.visitas, conversao: conv(e.unidades, e.visitas) }));

  const avisos: string[] = [];
  if (!fotoDe) avisos.push('A primeira foto dos anúncios (qualidade, experiência, quanto recebe) ainda não foi tirada. Ela sai sozinha uma vez por dia, a partir das 6h, ou na hora pelo botão "Tirar foto agora".');
  if (tAtual.visitas === 0 && tAtual.unidades > 0) avisos.push('Ainda sem visitas por dia guardadas: elas entram na próxima varredura de conversão.');
  if (tAnt.unidades === 0 && tAtual.unidades > 0) avisos.push('O período anterior ainda não tem vendas guardadas: a comparação fica completa conforme o histórico cresce.');

  return {
    dias: d, periodo: atual, periodoAnterior: anterior, atual: tAtual, anterior: tAnt,
    serie: serieDiaria(somarDias(atual.ate, -59), atual.ate),
    saude: {
      fotoDe,
      anuncios: fotos.length,
      qualidadeMedia: comQualidade.length ? Math.round(comQualidade.reduce((t, f) => t + (f.qualidade ?? 0), 0) / comQualidade.length) : null,
      qualidadeBaixa: comQualidade.filter((f) => (f.qualidade ?? 100) < lim.qualidadeMin).length,
      experienciaComProblema: fotos.filter((f) => f.experienciaProblema).length,
      perdendoCatalogo: fotos.filter((f) => f.buybox === 'perdendo').length,
      semEstoque: fotos.filter((f) => f.estoque === 0).length,
      estoqueFull: fotos.filter((f) => f.logistica === 'full').reduce((t, f) => t + (f.estoque ?? 0), 0),
      estoqueDeposito: fotos.filter((f) => f.logistica !== 'full').reduce((t, f) => t + (f.estoque ?? 0), 0),
      valorEmEstoque: temValor ? r2(valorEmEstoque) : null,
    },
    topAnuncios, atencao, resumoAtencao, avisos, ultimaFalhaDaFoto: ultimaFalha, foto: estadoDaFoto(),
  };
}

/** Evolucao de um anuncio: funil por dia + as fotos diarias (preco, quanto recebe, qualidade, estoque). */
export function evolucaoDoAnuncio(itemId: string, dias = 60): { itemId: string; porDia: ReturnType<typeof serieDiaria>; fotos: FotoDoAnuncio[] } {
  const ate = somarDias(hojeBrasilia(), -1);
  const de = somarDias(ate, -(Math.min(400, Math.max(7, dias)) - 1));
  return { itemId, porDia: serieDiaria(de, ate, itemId), fotos: fotosDoAnuncio(itemId, de) };
}

/** Resposta crua do ML para conferir o formato (qualidade e experiencia). */
export async function sondarAnuncio(itemId: string): Promise<any> {
  const tentar = (f: () => Promise<any>) => f().catch((e: any) => ({ erro: e?.message || String(e), status: e?.status ?? null }));
  const performance = await tentar(() => getItemPerformanceRaw(itemId));
  const experiencia = await tentar(() => getPurchaseExperienceRaw(itemId));
  return { itemId, performance, lidoQualidade: lerQualidade(performance), experiencia, lidoExperiencia: lerExperiencia(experiencia) };
}
