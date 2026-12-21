import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import { getMlAuthStatus } from '../ml/mlOauthClient';
import { comLucro, getFichas, lucroDaPromocao, type Fichas, type LucroDaPromocao } from './lucro';
import { getFreteGratis, getItemsAttributes, getSaleFee } from '../ml/mlClient';
import { estimadorDoBanco, type Estimador } from './vendasPorPreco';
import { freteNoEnvioDoComprador } from './freteVendedor';
import { aoTerminarVarredura, chaveDaPromocao, getPromocoes, type LinhaPromocao } from './promocoes';
import { AdesaoBloqueada, aderir, MODO_DO_TIPO, sairDaPromocao, simularAdesao } from './promocoesAdesao';
import { diaBrasilia, paraIso } from './promocoesAcompanhamento';
import { getConversion } from './conversion';
import { bancoDisponivel, unidadesDoAnuncioNoPeriodo } from '../db/banco';

/**
 * ADESAO AUTOMATICA A PROMOCOES DO ML (v64).
 *
 * Depois de cada varredura de promocoes, escolhe no maximo UMA proposta por anuncio que passa nas
 * regras. Sao DUAS chaves independentes (pedido do vendedor, 2026-12-03):
 *  - `simular`: so anota o que teria aderido e calcula quanto teria ganhado (nada muda no ML);
 *  - `ligado`: adere de verdade.
 * Cada adesao passa
 * pelo mesmo caminho do botao Participar: rele a promocao no ML (simularAdesao), confere que o preco
 * nao piorou desde a varredura e so entao chama aderir(). A trava PROMOCOES_ENABLED continua valendo.
 *
 * Regras (decisao do vendedor, editaveis no painel):
 *  - ganho: so adere se a proposta render pelo menos `ganhoMinimo` a mais por venda do que ele
 *    recebe hoje (o "vs. hoje" da aba, que ja inclui a parte do ML na promocao ativa). Como nunca
 *    reduz o que ele recebe, vale tambem para anuncio sem custo cadastrado.
 *  - desconto com lucro (opcional, `aceitarComDesconto`): aceita proposta que reduz o que ele recebe,
 *    desde que o lucro por venda fique em pelo menos `margemMinimaPct` do preco. So com custo no Tiny.
 *  - nunca: proposta que da prejuizo, que nao muda nada (preco acima do de hoje), tipo que o sistema
 *    nao sabe aderir, anuncio pausado, anuncio que ja tem promocao programada.
 *  - v113: RELAMPAGO corre em paralelo com as outras promocoes e entra SEMPRE que houver (pedido do
 *    vendedor, 2026-12-17), com a chave `relampago` ligada: nao pede ganho minimo nem margem, nao e
 *    barrada por programada e nao tira o lugar da escolha normal do anuncio. So nunca entra com
 *    prejuizo, anuncio pausado, tipo desconhecido ou recusa recente do ML. Relampago programada
 *    tambem nao barra mais as outras propostas do anuncio.
 *  - v114: SAIR DA ANTERIOR (pedido do vendedor, 2026-12-17). Quando o anuncio fica com duas
 *    promocoes valendo, o ML segue na que ja estava, mesmo pagando menos. Com `sairDaAnterior`
 *    ligada, a rodada sai da ativa quando outra em que ele ja entrou (agora ou antes) paga pelo menos
 *    `ganhoMinimo` a mais por venda, ja comecou e dura pelo menos ate o fim da ativa (nunca deixa o
 *    anuncio sem promocao antes da hora). Relampago nunca entra nessa conta: nem sai, nem tira.
 */

export interface RegrasAuto {
  /** chave 1: simulacao (anota o que aderiria e a vantagem, sem tocar no ML) */
  simular: boolean;
  /** chave 2: adesao automatica de verdade */
  ligado: boolean;
  /** R$ a mais por venda, contra hoje, para aderir sozinho */
  ganhoMinimo: number;
  aceitarComDesconto: boolean;
  /** lucro por venda / preco, em %, quando aceitarComDesconto */
  margemMinimaPct: number;
  /** incluir relampago (reserva o estoque minimo que o ML pede) */
  relampago: boolean;
  /** teto de adesoes por rodada, para um erro de conta nao virar 200 adesoes */
  maxPorRodada: number;
  /**
   * v88: anuncio SEM nenhuma promocao ativa entra na proposta que deixa o vendedor recebendo mais,
   * mesmo que reduza o que ele recebe hoje (pedido do vendedor, 2026-12-07). Limites: nunca da
   * prejuizo, desconto ate `descontoMaxPct` do preco de hoje e, com custo no Tiny, lucro >= margemMinimaPct.
   */
  semPromocao: boolean;
  /** v88/v115: desconto maximo, sobre o preco de hoje, para entrar em anuncio sem promocao nas datas */
  descontoMaxPct: number;
  /** v114: sair da promocao ativa quando ele ja esta numa que paga mais (ver escolherSaidas) */
  sairDaAnterior: boolean;
  /** v116: comparar pelo lucro POR DIA (lucro por venda x vendas por dia no preco, pelo historico) */
  lucroPorDia: boolean;
}

export const REGRAS_PADRAO: RegrasAuto = {
  simular: false,
  ligado: false,
  ganhoMinimo: 0.5,
  aceitarComDesconto: false,
  margemMinimaPct: 15,
  relampago: true,
  maxPorRodada: 20,
  semPromocao: true,
  descontoMaxPct: 15,
  sairDaAnterior: true,
  lucroPorDia: true,
};

export type Linha = LinhaPromocao &
  Partial<LucroDaPromocao> & {
    /** v116: vendas por dia estimadas no preco desta linha (historico) e no preco de hoje */
    vendasDia?: number | null;
    vendasDiaHoje?: number | null;
    /** v116: lucro por venda x vendas por dia (so com custo no Tiny e historico no preco) */
    lucroDia?: number | null;
    lucroDiaHoje?: number | null;
  };

const r2 = (v: number) => Math.round(v * 100) / 100;

/** v116: recalcula o lucro por dia a partir do lucro por venda e das vendas por dia. PURA. */
export function comLucroDia(l: Linha): Linha {
  const lucroDia = l.lucroPorVenda != null && l.vendasDia != null ? r2(l.lucroPorVenda * l.vendasDia) : null;
  const lucroDiaHoje = l.lucroHoje != null && l.vendasDiaHoje != null ? r2(l.lucroHoje * l.vendasDiaHoje) : null;
  return { ...l, lucroDia, lucroDiaHoje };
}

/** v116: poe em cada linha as vendas por dia no preco dela e no de hoje, e o lucro por dia. PURA. */
export function comVendasPorDia(linhas: Linha[], estimar: Estimador): Linha[] {
  return linhas.map((l) =>
    comLucroDia({
      ...l,
      vendasDia: estimar(l.itemId, l.precoProposto)?.porDia ?? null,
      vendasDiaHoje: estimar(l.itemId, l.precoAtual)?.porDia ?? null,
    }),
  );
}

const brl = (v: number) => 'R$ ' + v.toFixed(2).replace('.', ',');
const ehRelampago = (tipo: string) => /LIGHTNING|DOD/.test(tipo);

/** Por que uma proposta NAO pode ser aderida sozinha, ou null se pode. PURA. */
export function motivoParaPular(l: Linha, r: RegrasAuto): string | null {
  if (l.situacao !== 'proposta') return 'nao e proposta';
  if (l.semEfeito) return 'preco acima do de hoje (nao muda nada)';
  if (!MODO_DO_TIPO[l.tipo]) return 'tipo que o sistema nao sabe aderir';
  if (l.statusAnuncio && l.statusAnuncio !== 'active') return 'anuncio nao esta ativo';
  if (l.precoProposto == null || l.diferencaPorVenda == null) return 'sem conta do quanto recebe';
  if (l.daPrejuizo === true) return 'da prejuizo';
  if (ehRelampago(l.tipo) && !r.relampago) return 'relampago desligada nas regras';
  if (l.diferencaPorVenda >= r.ganhoMinimo) return null;
  if (r.aceitarComDesconto) {
    if (l.lucroPorVenda == null) return 'reduz o que voce recebe e nao tem custo cadastrado';
    const margem = (l.lucroPorVenda / l.precoProposto) * 100;
    if (margem >= r.margemMinimaPct) return null;
    return 'lucro abaixo da margem minima';
  }
  return l.diferencaPorVenda > 0 ? 'ganho abaixo do minimo' : 'reduz o que voce recebe';
}

/** v113: por que uma relampago NAO pode ser aderida, ou null. Sem ganho minimo nem margem. PURA. */
export function motivoParaPularRelampago(l: Linha, r: RegrasAuto): string | null {
  if (l.situacao !== 'proposta') return 'nao e proposta';
  if (!r.relampago) return 'relampago desligada nas regras';
  if (l.semEfeito) return 'preco acima do de hoje (nao muda nada)';
  if (!MODO_DO_TIPO[l.tipo]) return 'tipo que o sistema nao sabe aderir';
  if (l.statusAnuncio && l.statusAnuncio !== 'active') return 'anuncio nao esta ativo';
  if (l.precoProposto == null) return 'sem conta do quanto recebe';
  if (l.daPrejuizo === true) return 'relampago: da prejuizo';
  return null;
}

/** v88: desconto da proposta sobre o preco de hoje, em %. */
const descontoPct = (l: Linha): number | null =>
  l.precoAtual && l.precoProposto != null ? (1 - l.precoProposto / l.precoAtual) * 100 : null;

/** v88: por que uma proposta de anuncio SEM promocao ativa nao pode ser aderida, ou null. PURA. */
export function motivoParaPularSemPromocao(l: Linha, r: RegrasAuto): string | null {
  if (l.situacao !== 'proposta') return 'nao e proposta';
  if (l.semEfeito) return 'preco acima do de hoje (nao muda nada)';
  if (!MODO_DO_TIPO[l.tipo]) return 'tipo que o sistema nao sabe aderir';
  if (l.statusAnuncio && l.statusAnuncio !== 'active') return 'anuncio nao esta ativo';
  if (l.precoProposto == null || l.diferencaPorVenda == null) return 'sem conta do quanto recebe';
  if (l.daPrejuizo === true) return 'da prejuizo';
  if (ehRelampago(l.tipo) && !r.relampago) return 'relampago desligada nas regras';
  const d = descontoPct(l);
  if (d != null && d > r.descontoMaxPct + 0.005) return 'sem promocao: desconto acima do maximo';
  if (l.lucroPorVenda != null && (l.lucroPorVenda / l.precoProposto) * 100 < r.margemMinimaPct) return 'sem promocao: lucro abaixo da margem minima';
  return null;
}

function motivoParaAderir(l: Linha): string {
  const d = l.diferencaPorVenda ?? 0;
  if (d > 0) return `rende ${brl(d)} a mais por venda`;
  const margem = l.lucroPorVenda != null && l.precoProposto ? ` (lucro ${brl(l.lucroPorVenda)}, ${((l.lucroPorVenda / l.precoProposto) * 100).toFixed(1).replace('.', ',')}% do preco)` : '';
  return `reduz ${brl(Math.abs(d))} por venda, mas o lucro segura${margem}`;
}

function motivoDaRelampago(l: Linha): string {
  const d = l.diferencaPorVenda;
  const conta = d == null ? '' : d >= 0 ? `, rende ${brl(d)} a mais por venda` : `, recebe ${brl(Math.abs(d))} a menos por venda nessas horas`;
  return `relampago: entra sempre, em paralelo com as outras promocoes${conta}`;
}

/** v115: o que a venda deixa no bolso: lucro (com custo no Tiny) ou, sem custo, o "voce recebe". */
export function valorDaVenda(l: Pick<Linha, 'lucroPorVenda' | 'voceRecebe'>): number | null {
  return l.lucroPorVenda ?? l.voceRecebe ?? null;
}

/** v115: os periodos se encontram? Sem data, conta como se encontrassem (o lado seguro). PURA. */
export function sobrepoe(a: { inicio: string | null; fim: string | null }, b: { inicio: string | null; fim: string | null }): boolean {
  const t = (v: string | null, padrao: number) => {
    const ms = Date.parse(paraIso(v) ?? '');
    return Number.isFinite(ms) ? ms : padrao;
  };
  return t(a.inicio, -Infinity) < t(b.fim, Infinity) && t(b.inicio, -Infinity) < t(a.fim, Infinity);
}

/** v115: mais lucro por venda primeiro; empate: a que recebe mais, depois a que dura mais. PURA. */
export function melhorPrimeiro(a: Linha, b: Linha): number {
  const fim = (l: Linha) => Date.parse(paraIso(l.fim) ?? '') || 0;
  return (
    (valorDaVenda(b) ?? -Infinity) - (valorDaVenda(a) ?? -Infinity) ||
    (b.diferencaPorVenda ?? -Infinity) - (a.diferencaPorVenda ?? -Infinity) ||
    (b.voceRecebe ?? -Infinity) - (a.voceRecebe ?? -Infinity) ||
    fim(b) - fim(a)
  );
}

/**
 * v116: ordem da regra. Com `lucroPorDia` e as duas linhas com lucro por dia conhecido, vale o lucro
 * POR DIA; senao, o de sempre (melhorPrimeiro, lucro por venda). PURA.
 */
export function ordemDaRegra(r: RegrasAuto): (a: Linha, b: Linha) => number {
  return (a, b) => (r.lucroPorDia && a.lucroDia != null && b.lucroDia != null ? b.lucroDia - a.lucroDia : 0) || melhorPrimeiro(a, b);
}

/** v116: `g` (que o anuncio ja tem) rende pelo menos o mesmo que `c`? Lucro por dia quando der. PURA. */
export function rendeOMesmoOuMais(g: Linha, c: Linha, r: RegrasAuto): boolean {
  if (r.lucroPorDia && g.lucroDia != null && c.lucroDia != null) return g.lucroDia >= c.lucroDia - 0.005;
  const vg = valorDaVenda(g);
  const v = valorDaVenda(c);
  return vg == null || v == null || vg >= v - 0.005;
}

/**
 * v116: `c` passaria na frente de `g` enquanto as duas valem? O ML aplica o menor preco e, no
 * empate, fica com a que ja estava. Se `c` custa o mesmo ou mais, `g` continua valendo e entrar em
 * `c` nao tira nada dela (so vale nos dias em que `g` nao vale). PURA.
 */
export function passaNaFrente(c: Linha, g: Linha): boolean {
  if (c.precoProposto == null || g.precoProposto == null) return true;
  return c.precoProposto < g.precoProposto - 0.005;
}

const fimMs = (l: { fim: string | null }) => Date.parse(paraIso(l.fim) ?? '');

/**
 * v116: proposta com preco ACIMA do de hoje nao muda nada enquanto a ativa vale, mas pode segurar o
 * preco DEPOIS que ela acaba (caso do sensor TPMS, 2026-12-17: a Natal a R$ 34,91 acaba em 24/dez e
 * sem a DEZEMBRO a R$ 36,99 o preco pularia para R$ 74,95). true quando toda ativa que se encontra
 * com ela acaba antes dela. PURA.
 */
export function seguraDepoisDaAtual(l: Linha, ativas: Linha[]): boolean {
  if (!l.semEfeito || !ativas.length) return false;
  const fl = fimMs(l);
  const encontram = ativas.filter((a) => sobrepoe(a, l));
  if (!encontram.length) return false;
  return encontram.every((a) => {
    const fa = fimMs(a);
    return Number.isFinite(fa) && (!Number.isFinite(fl) || fa < fl);
  });
}

/** v116: a linha vista como "valendo depois da ativa": conta contra hoje, sem o semEfeito. PURA. */
export function comoDepoisDaAtual(l: Linha): Linha {
  return comLucroDia({
    ...l,
    semEfeito: false,
    diferencaPorVenda: l.voceRecebe != null && l.voceRecebeHoje != null ? r2(l.voceRecebe - l.voceRecebeHoje) : null,
  });
}

/** Qual regra deixou a proposta entrar (para refazer a conta no preco exato do ML com a mesma regra). */
export type Caminho = 'ganho' | 'semPromocao' | 'relampago' | 'lucroDia';

export interface Escolha {
  linha: Linha;
  motivo: string;
  caminho?: Caminho;
  /** v116: entrou para valer depois que a ativa acaba (preco acima do de hoje) */
  depoisDaAtual?: boolean;
}

/** v115: o que a regra decidiu para cada proposta (a previa do painel). */
export interface DecisaoDaProposta {
  linha: Linha;
  entra: boolean;
  motivo: string;
}

export interface Avaliacao {
  escolhas: Escolha[];
  /** motivo -> quantos anuncios com proposta ficaram de fora por ele */
  pulados: Record<string, number>;
  /** v115: cada proposta, com o que a regra decidiu e por que */
  porProposta: DecisaoDaProposta[];
}

/**
 * v115: a regra de uma proposta que NAO e relampago, ou o motivo de ficar de fora. PURA.
 * `semPromocaoNoPeriodo`: nenhuma promocao ativa do anuncio vale nas datas dela. Ai ela pode entrar
 * mesmo reduzindo o que ele recebe hoje (com o desconto maximo e a margem minima das regras).
 * Sempre ligado desde a v115 (decisao do vendedor, 2026-12-17): a chave `semPromocao` nao vale mais.
 */
export function regraDaProposta(l: Linha, r: RegrasAuto, semPromocaoNoPeriodo: boolean): { caminho: Caminho; motivo: string } | { pular: string } {
  const m = motivoParaPular(l, r);
  if (!m) return { caminho: 'ganho', motivo: motivoParaAderir(l) };
  // v116: reduz o que recebe por venda, mas vende tanto mais nesse preco que o lucro POR DIA sobe.
  // So com custo no Tiny (lucro de verdade), historico nos dois precos e lucro acima da margem minima.
  if (r.lucroPorDia && /reduz|ganho abaixo|margem minima/.test(m) && l.lucroDia != null && l.lucroDiaHoje != null && l.lucroPorVenda != null && l.precoProposto) {
    const margem = (l.lucroPorVenda / l.precoProposto) * 100;
    const ganhoDia = l.lucroDia - l.lucroDiaHoje;
    if (l.lucroPorVenda > 0 && margem >= r.margemMinimaPct && ganhoDia >= r.ganhoMinimo) {
      const un = (v: number | null | undefined) => (v ?? 0).toFixed(1).replace('.', ',');
      return {
        caminho: 'lucroDia',
        motivo: `lucra ${brl(ganhoDia)} a mais por dia: vende ~${un(l.vendasDia)}/dia a ${brl(l.precoProposto)} contra ~${un(l.vendasDiaHoje)}/dia hoje (lucro ${brl(l.lucroPorVenda)} por venda, ${margem.toFixed(0)}% do preco)`,
      };
    }
  }
  if (semPromocaoNoPeriodo && /reduz|ganho abaixo|margem minima|custo cadastrado/.test(m)) {
    const s = motivoParaPularSemPromocao(l, r);
    if (!s) {
      const d = descontoPct(l);
      const lucro = l.lucroPorVenda != null ? `, lucro ${brl(l.lucroPorVenda)}` : '';
      return { caminho: 'semPromocao', motivo: `anuncio sem promocao nessas datas: a de maior lucro entre as propostas (recebe ${brl(l.voceRecebe ?? 0)}${lucro}${d != null ? `, ${d.toFixed(0)}% de desconto` : ''})` };
    }
    return { pular: s };
  }
  return { pular: m };
}

/**
 * Escolhe o que aderir. PURA.
 * v115 (pedido do vendedor, 2026-12-17, igual ao FlashPromo): por anuncio, as propostas vao da de
 * MAIOR LUCRO por venda (sem custo: a que recebe mais) para a pior. A melhor que passa nas regras
 * entra; uma pior so entra se as datas dela nao se encontram com as de uma melhor que o anuncio ja
 * tem (ativa, programada ou escolhida agora): com as duas valendo, o ML fica com uma so e o vendedor
 * pode acabar na pior. Programada so barra as propostas das datas dela que pagam menos (antes barrava
 * o anuncio inteiro).
 * Excecao (v113): as relampago do anuncio entram todas, alem dessas (ver motivoParaPularRelampago).
 * `evitar`: chaves que o ML recusou ha pouco (nao insiste toda rodada).
 */
export function escolherAdesoes(linhas: Linha[], r: RegrasAuto, evitar: Set<string> = new Set()): Avaliacao {
  const porItem = new Map<string, Linha[]>();
  for (const l of linhas) {
    if (!porItem.has(l.itemId)) porItem.set(l.itemId, []);
    porItem.get(l.itemId)!.push(l);
  }
  const escolhas: Escolha[] = [];
  const pulados: Record<string, number> = {};
  const porProposta: DecisaoDaProposta[] = [];
  const pular = (m: string) => (pulados[m] = (pulados[m] ?? 0) + 1);
  for (const todas of porItem.values()) {
    // v113: relampago corre em paralelo: entra sempre (regra propria) e sai da conta das outras.
    for (const l of todas) {
      if (l.situacao !== 'proposta' || !ehRelampago(l.tipo)) continue;
      const m = evitar.has(chaveDaPromocao(l.itemId, l)) ? 'o ML recusou ha pouco' : motivoParaPularRelampago(l, r);
      if (m) {
        pular(m);
        porProposta.push({ linha: l, entra: false, motivo: m });
      } else {
        const motivo = motivoDaRelampago(l);
        escolhas.push({ linha: l, motivo, caminho: 'relampago' });
        porProposta.push({ linha: l, entra: true, motivo });
      }
    }
    const ls = todas.filter((l) => !ehRelampago(l.tipo));
    const propostas = ls.filter((l) => l.situacao === 'proposta');
    if (!propostas.length) continue;
    const ativas = ls.filter((l) => l.situacao === 'ativa');
    /** o que o anuncio ja tem (ou acabou de ganhar nesta rodada), com as datas */
    const garantidas: Linha[] = ls.filter((l) => l.situacao === 'ativa' || l.situacao === 'programada');

    const candidatas: Array<{ l: Linha; caminho: Caminho; motivo: string; depoisDaAtual: boolean }> = [];
    const fora: Array<{ l: Linha; motivo: string }> = [];
    for (const l0 of propostas) {
      if (evitar.has(chaveDaPromocao(l0.itemId, l0))) {
        fora.push({ l: l0, motivo: 'o ML recusou ha pouco' });
        continue;
      }
      const depois = seguraDepoisDaAtual(l0, ativas);
      const l = depois ? comoDepoisDaAtual(l0) : l0;
      const semPromocaoNoPeriodo = depois || !ativas.some((a) => sobrepoe(a, l));
      const x = regraDaProposta(l, r, semPromocaoNoPeriodo);
      if ('pular' in x) fora.push({ l: l0, motivo: x.pular });
      else {
        const fimAtiva = Math.max(...ativas.filter((a) => sobrepoe(a, l0)).map(fimMs));
        const dd = Number.isFinite(fimAtiva) ? diaBrasilia(fimAtiva) : null;
        const quando = depois && dd ? `segura o preco depois que a atual acaba (${dd.slice(8, 10)}/${dd.slice(5, 7)}); ` : '';
        candidatas.push({ l, caminho: x.caminho, motivo: quando + x.motivo, depoisDaAtual: depois });
      }
    }
    const ordem = ordemDaRegra(r);
    candidatas.sort((a, b) => ordem(a.l, b.l));
    let entrouAlguma = false;
    for (const c of candidatas) {
      // barra: uma que o anuncio ja tem nas mesmas datas e rende o mesmo ou mais. A que so vale depois da
      // ativa (v116) so e barrada por quem ela tiraria do lugar (preco menor), nao pela ativa mais barata.
      const barra = garantidas.find((g) => sobrepoe(g, c.l) && (!c.depoisDaAtual || passaNaFrente(c.l, g)) && rendeOMesmoOuMais(g, c.l, r));
      if (barra) {
        const vg = valorDaVenda(barra);
        const motivo =
          barra.situacao === 'programada' && vg == null
            ? 'ja tem promocao programada'
            : `o anuncio ja tem uma opcao melhor nas mesmas datas (${barra.nome || barra.rotulo}${vg != null ? `, ${brl(vg)} por venda` : ''})`;
        fora.push({ l: c.l, motivo });
        continue;
      }
      escolhas.push({ linha: c.l, motivo: c.motivo, caminho: c.caminho, depoisDaAtual: c.depoisDaAtual });
      porProposta.push({ linha: c.l, entra: true, motivo: c.motivo });
      garantidas.push(c.l);
      entrouAlguma = true;
    }
    for (const f of fora) porProposta.push({ linha: f.l, entra: false, motivo: f.motivo });
    if (!entrouAlguma) {
      // o motivo da proposta "mais perto" de passar: a de maior lucro
      const melhor = [...fora].sort((a, b) => ordem(a.l, b.l))[0];
      if (melhor) pular(melhor.motivo);
    }
  }
  // relampago primeiro (entra sempre, e o teto por rodada nao deve corta-la); depois o maior ganho
  const rel = (e: Escolha) => (ehRelampago(e.linha.tipo) ? 0 : 1);
  escolhas.sort((a, b) => rel(a) - rel(b) || (b.linha.diferencaPorVenda ?? 0) - (a.linha.diferencaPorVenda ?? 0));
  return { escolhas, pulados, porProposta };
}

/**
 * v114: de quais promocoes ATIVAS sair, porque o anuncio ja esta numa que paga mais. PURA.
 * `entrouAgora`: propostas aderidas nesta rodada (ainda aparecem como proposta no cache).
 * `evitar`: chaves de que ja saiu ou que o ML recusou ha pouco.
 */
export function escolherSaidas(linhas: Linha[], r: RegrasAuto, agoraMs: number, entrouAgora: Linha[] = [], evitar: Set<string> = new Set()): Escolha[] {
  if (!r.sairDaAnterior) return [];
  const novas = new Set(entrouAgora.map((l) => chaveDaPromocao(l.itemId, l)));
  const ms = (v: string | null | undefined) => Date.parse(paraIso(v ?? null) ?? '');
  const saidas: Escolha[] = [];
  const porItem = new Map<string, Linha[]>();
  for (const l of linhas) {
    if (!porItem.has(l.itemId)) porItem.set(l.itemId, []);
    porItem.get(l.itemId)!.push(l);
  }
  for (const ls of porItem.values()) {
    // v121 (pedido do vendedor, 2026-12-21): relampago nunca substitui nada. Enquanto o anuncio tem
    // relampago ativa, programada ou aderida nesta rodada, a rodada nao sai de nenhuma promocao dele:
    // a relampago dura poucas horas e sempre fica junto com as outras.
    if (ls.some((l) => ehRelampago(l.tipo) && (l.situacao === 'ativa' || l.situacao === 'programada' || novas.has(chaveDaPromocao(l.itemId, l))))) continue;
    const ativa = ls.find((l) => l.situacao === 'ativa' && !ehRelampago(l.tipo));
    if (!ativa || ativa.voceRecebe == null || evitar.has(chaveDaPromocao(ativa.itemId, ativa))) continue;
    if (!ativa.promocaoId && !ativa.ofertaId) continue;
    const fimAtiva = ms(ativa.fim);
    const melhores = ls.filter((l) => {
      if (l === ativa || ehRelampago(l.tipo) || l.voceRecebe == null || l.daPrejuizo === true) return false;
      if (l.situacao !== 'programada' && !(l.situacao === 'proposta' && novas.has(chaveDaPromocao(l.itemId, l)))) return false;
      const ini = ms(l.inicio);
      if (Number.isFinite(ini) && ini > agoraMs) return false; // ainda nao comecou
      const fim = ms(l.fim);
      if (Number.isFinite(fim) && (fim < agoraMs || !Number.isFinite(fimAtiva) || fim < fimAtiva)) return false; // acabaria antes
      if (r.lucroPorDia && l.lucroDia != null && ativa.lucroDia != null) return l.lucroDia - ativa.lucroDia >= r.ganhoMinimo;
      return l.voceRecebe - ativa.voceRecebe! >= r.ganhoMinimo;
    });
    if (!melhores.length) continue;
    melhores.sort((a, b) => ordemDaRegra(r)(a, b) || b.voceRecebe! - a.voceRecebe!);
    const m = melhores[0];
    saidas.push({
      linha: ativa,
      motivo: `sai desta (recebe ${brl(ativa.voceRecebe)}) porque ja esta em ${m.nome || m.rotulo} (recebe ${brl(m.voceRecebe!)}, ${brl(m.voceRecebe! - ativa.voceRecebe)} a mais por venda); com as duas, o ML seguia na que paga menos`,
    });
  }
  return saidas;
}

/** Normaliza o que vem do painel. PURA. */
export function validarRegras(entrada: any, atual: RegrasAuto = REGRAS_PADRAO): RegrasAuto {
  const e = entrada || {};
  const n = (v: unknown, padrao: number, min: number, max: number) => {
    const x = Number(typeof v === 'string' ? v.replace(',', '.') : v);
    return v == null || v === '' || !Number.isFinite(x) ? padrao : Math.min(max, Math.max(min, x));
  };
  return {
    simular: typeof e.simular === 'boolean' ? e.simular : atual.simular,
    ligado: typeof e.ligado === 'boolean' ? e.ligado : atual.ligado,
    ganhoMinimo: Math.round(n(e.ganhoMinimo, atual.ganhoMinimo, 0.01, 10000) * 100) / 100,
    aceitarComDesconto: typeof e.aceitarComDesconto === 'boolean' ? e.aceitarComDesconto : atual.aceitarComDesconto,
    margemMinimaPct: n(e.margemMinimaPct, atual.margemMinimaPct, 1, 90),
    relampago: typeof e.relampago === 'boolean' ? e.relampago : atual.relampago,
    maxPorRodada: Math.trunc(n(e.maxPorRodada, atual.maxPorRodada, 1, 100)),
    semPromocao: true, // v115: sempre ligado
    descontoMaxPct: n(e.descontoMaxPct, atual.descontoMaxPct ?? 15, 1, 90),
    sairDaAnterior: typeof e.sairDaAnterior === 'boolean' ? e.sairDaAnterior : atual.sairDaAnterior ?? true,
    lucroPorDia: typeof e.lucroPorDia === 'boolean' ? e.lucroPorDia : atual.lucroPorDia ?? true,
  };
}

// ------------------------------------------------------------------ estado em disco

export interface DecisaoAuto {
  itemId: string;
  titulo: string | null;
  tipo: string;
  rotulo: string;
  nome: string | null;
  promocaoId: string | null;
  chave: string;
  precoAtual: number | null;
  precoProposto: number | null;
  diferencaPorVenda: number | null;
  lucroPorVenda: number | null;
  motivo: string;
  /** aderiu | aderiria (simulacao) | recusada (pelo ML) | pulou (mudou no ML, trava desligada...) |
   * v114: saiu / sairia (simulacao) da promocao anterior */
  acao: 'aderiu' | 'aderiria' | 'recusada' | 'pulou' | 'saiu' | 'sairia';
  detalhe: string | null;
}

export interface RodadaAuto {
  quando: string;
  simular: boolean;
  ligado: boolean;
  gatilho: 'varredura' | 'manual';
  decisoes: DecisaoAuto[];
  pulados: Record<string, number>;
  aviso: string | null;
}

/**
 * Uma proposta que a simulacao teria aderido. Uma entrada por proposta (chave), mesmo que ela
 * apareca em varias rodadas: e daqui que sai a conta de "quanto voce teria ganhado".
 */
export interface Simulada {
  chave: string;
  itemId: string;
  titulo: string | null;
  rotulo: string;
  nome: string | null;
  precoAtual: number | null;
  precoProposto: number | null;
  diferencaPorVenda: number;
  lucroPorVenda: number | null;
  motivo: string;
  /** quando a simulacao decidiu aderir (primeira rodada que escolheu esta proposta) */
  decididaEm: string;
  ultimaVezEscolhida: string;
  inicio: string | null;
  fim: string | null;
}

interface EstadoAuto {
  regras: RegrasAuto;
  alteradoEm: string | null;
  rodadas: RodadaAuto[];
  /** chave -> proposta que a simulacao teria aderido */
  simuladas: Record<string, Simulada>;
  /** quando a simulacao comecou (primeira vez em "simular" desde que foi zerada) */
  simulandoDesde: string | null;
}

function lerEstado(): EstadoAuto {
  try {
    if (fs.existsSync(config.promocoesAutoPath)) {
      const e = JSON.parse(fs.readFileSync(config.promocoesAutoPath, 'utf-8'));
      return {
        regras: validarRegras(e.regras, REGRAS_PADRAO),
        alteradoEm: e.alteradoEm ?? null,
        rodadas: Array.isArray(e.rodadas) ? e.rodadas : [],
        simuladas: e.simuladas && typeof e.simuladas === 'object' ? e.simuladas : {},
        simulandoDesde: e.simulandoDesde ?? null,
      };
    }
  } catch (err: any) {
    logger.warn('[PROMO-AUTO] Arquivo de regras ilegivel, usando o padrao (desligado):', err?.message || err);
  }
  return { regras: { ...REGRAS_PADRAO }, alteradoEm: null, rodadas: [], simuladas: {}, simulandoDesde: null };
}

function gravarEstado(e: EstadoAuto): void {
  fs.mkdirSync(path.dirname(config.promocoesAutoPath), { recursive: true });
  const tmp = config.promocoesAutoPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ ...e, rodadas: e.rodadas.slice(0, 60) }, null, 2), 'utf-8');
  fs.renameSync(tmp, config.promocoesAutoPath);
}

export function obterAuto() {
  const { simuladas: _s, ...e } = lerEstado();
  return { ...e, rodadas: e.rodadas.slice(0, 20), vantagem: vantagemDaSimulacao(), escritaHabilitada: config.promocoesEnabled, rodando: !!emAndamento, naoRodou, falhou };
}

export function salvarRegras(entrada: unknown): RegrasAuto {
  const e = lerEstado();
  const regras = validarRegras(entrada, e.regras);
  const simulandoDesde = regras.simular ? e.simulandoDesde ?? new Date().toISOString() : e.simulandoDesde;
  gravarEstado({ ...e, regras, simulandoDesde, alteradoEm: new Date().toISOString() });
  logger.info(`[PROMO-AUTO] Regras: ${JSON.stringify(regras)}`);
  return regras;
}

/** Zera a simulacao (comeca a contar de novo, ex.: depois de mudar as regras). */
export function zerarSimulacao(): void {
  const e = lerEstado();
  gravarEstado({ ...e, simuladas: {}, simulandoDesde: e.regras.simular ? new Date().toISOString() : null });
}

/** Junta as escolhas de uma rodada simulada no registro de simuladas. PURA. */
export function registrarSimuladas(atual: Record<string, Simulada>, decisoes: Array<{ d: DecisaoAuto; l: Linha }>, quando: string): Record<string, Simulada> {
  const out = { ...atual };
  for (const { d, l } of decisoes) {
    const ja = out[d.chave];
    out[d.chave] = ja
      ? { ...ja, ultimaVezEscolhida: quando, fim: l.fim ?? ja.fim }
      : {
          chave: d.chave,
          itemId: d.itemId,
          titulo: d.titulo,
          rotulo: d.rotulo,
          nome: d.nome,
          precoAtual: d.precoAtual,
          precoProposto: d.precoProposto,
          diferencaPorVenda: d.diferencaPorVenda ?? 0,
          lucroPorVenda: d.lucroPorVenda,
          motivo: d.motivo,
          decididaEm: quando,
          ultimaVezEscolhida: quando,
          inicio: l.inicio,
          fim: l.fim,
        };
  }
  return out;
}

/**
 * Janela em que a promocao simulada estaria valendo, em dias de Brasilia: da decisao (ou do inicio
 * da promocao, se for depois) ate hoje (ou o fim da promocao, se ja passou). null = ainda nao comecou. PURA.
 */
export function janelaDaSimulada(s: Pick<Simulada, 'decididaEm' | 'inicio' | 'fim'>, agoraMs: number): { de: string; ate: string; dias: number } | null {
  const ini = Math.max(Date.parse(s.decididaEm), Date.parse(paraIso(s.inicio) ?? '') || 0);
  const fimMs = Date.parse(paraIso(s.fim) ?? '');
  const ate = Math.min(agoraMs, Number.isFinite(fimMs) ? fimMs : agoraMs);
  if (!Number.isFinite(ini) || ate < ini) return null;
  const de = diaBrasilia(ini);
  const ateDia = diaBrasilia(ate);
  return { de, ate: ateDia, dias: Math.round((Date.parse(ateDia) - Date.parse(de)) / 86400000) + 1 };
}

export interface LinhaVantagem {
  itemId: string;
  titulo: string | null;
  rotulo: string;
  nome: string | null;
  motivo: string;
  decididaEm: string;
  fim: string | null;
  diferencaPorVenda: number;
  janela: { de: string; ate: string; dias: number } | null;
  /** unidades vendidas na janela (do banco) ou estimadas pela media de 30 dias */
  unidades: number;
  unidadesEstimadas: boolean;
  teriaGanho: number;
  /** a promocao ja virou ativa/programada (alguem aderiu pela tela do ML ou pelo painel) */
  aderidaNaMao: boolean;
}

export interface Vantagem {
  simulandoDesde: string | null;
  propostas: number;
  anuncios: number;
  unidades: number;
  teriaGanho: number;
  /** quanto disso e de propostas que voce acabou aderindo na mao (ja esta no seu bolso) */
  jaAderidoNaMao: number;
  algumaEstimada: boolean;
  linhas: LinhaVantagem[];
}

export function vantagemDaSimulacao(agoraMs = Date.now()): Vantagem {
  const e = lerEstado();
  const banco = (() => {
    try {
      return bancoDisponivel();
    } catch {
      return false;
    }
  })();
  const media = new Map<string, number>();
  for (const c of getConversion()?.items ?? []) media.set(c.itemId, (c.vendas30 ?? 0) / 30);
  const situacao = new Map<string, string>();
  for (const l of getPromocoes()?.itens ?? []) situacao.set(chaveDaPromocao(l.itemId, l), l.situacao);

  const linhas: LinhaVantagem[] = Object.values(e.simuladas).map((s) => {
    const janela = janelaDaSimulada(s, agoraMs);
    let unidades = 0;
    let estimadas = false;
    if (janela) {
      if (banco) {
        try {
          unidades = unidadesDoAnuncioNoPeriodo(s.itemId, janela.de, janela.ate);
        } catch {
          estimadas = true;
        }
      } else estimadas = true;
      if (estimadas) unidades = Math.round((media.get(s.itemId) ?? 0) * janela.dias * 10) / 10;
    }
    const sit = situacao.get(s.chave);
    return {
      itemId: s.itemId,
      titulo: s.titulo,
      rotulo: s.rotulo,
      nome: s.nome,
      motivo: s.motivo,
      decididaEm: s.decididaEm,
      fim: s.fim,
      diferencaPorVenda: s.diferencaPorVenda,
      janela,
      unidades,
      unidadesEstimadas: estimadas,
      teriaGanho: Math.round(unidades * s.diferencaPorVenda * 100) / 100,
      aderidaNaMao: sit === 'ativa' || sit === 'programada',
    };
  });
  linhas.sort((a, b) => b.teriaGanho - a.teriaGanho || b.diferencaPorVenda - a.diferencaPorVenda);
  const soma = (f: (l: LinhaVantagem) => number) => Math.round(linhas.reduce((t, l) => t + f(l), 0) * 100) / 100;
  return {
    simulandoDesde: e.simulandoDesde,
    propostas: linhas.length,
    anuncios: new Set(linhas.map((l) => l.itemId)).size,
    unidades: soma((l) => l.unidades),
    teriaGanho: soma((l) => l.teriaGanho),
    jaAderidoNaMao: soma((l) => (l.aderidaNaMao ? l.teriaGanho : 0)),
    algumaEstimada: linhas.some((l) => l.unidadesEstimadas),
    linhas,
  };
}

/** Chaves que o ML recusou nas ultimas 24h: nao tenta de novo a cada varredura. PURA. */
export function recusadasRecentes(rodadas: RodadaAuto[], agoraMs: number, horas = 24, acoes: DecisaoAuto['acao'][] = ['recusada']): Set<string> {
  const s = new Set<string>();
  for (const r of rodadas) {
    if (agoraMs - Date.parse(r.quando) > horas * 3600_000) continue;
    for (const d of r.decisoes) if (acoes.includes(d.acao)) s.add(d.chave);
  }
  return s;
}

// ------------------------------------------------------------------ conta no preco exato do ML


/**
 * v115: refaz o "voce recebe", o ganho contra hoje e o lucro de uma proposta num outro preco (o que o
 * ML vai aplicar de fato), com a tarifa e o frete nesse preco. PURA.
 */
export function contaNoPreco(l: Linha, preco: number, tarifa: number, frete: number, fichas: Fichas | null): Linha {
  const voceRecebe = r2(preco + (l.mlBanca ?? 0) - tarifa - frete);
  const base = l.precoOriginal ?? l.precoAtual;
  const nova = {
    ...l,
    precoProposto: preco,
    voceRecebe,
    diferencaPorVenda: l.voceRecebeHoje != null ? r2(voceRecebe - l.voceRecebeHoje) : null,
    descontoPercentual: base ? r2((1 - preco / base) * 100) : l.descontoPercentual,
    semEfeito: l.precoAtual != null && preco > l.precoAtual + 0.005,
  };
  return { ...nova, ...lucroDaPromocao(nova, fichas) };
}

/** v115: busca no ML a tarifa e o frete no preco novo. null quando o ML nao responde (nao chuta). */
async function refazerContaNoMl(l: Linha, preco: number): Promise<Linha | null> {
  const [item] = await getItemsAttributes([l.itemId]).catch(() => []);
  if (!item?.listing_type_id) return null;
  const tarifa = await getSaleFee(l.itemId.slice(0, 3), preco, item.listing_type_id, item.category_id).catch(() => null);
  if (tarifa == null) return null;
  let frete: number;
  if (item.shipping?.free_shipping) {
    const f = await getFreteGratis(item, preco).catch(() => null);
    if (f == null) return null;
    frete = f;
  } else frete = freteNoEnvioDoComprador(item.id).valor;
  return contaNoPreco(l, preco, tarifa, frete, getFichas());
}

/**
 * v115: a proposta refeita no preco do ML ainda passa na regra pela qual foi escolhida, e nenhuma
 * promocao que o anuncio ja tem nas mesmas datas paga mais? Devolve o motivo de ficar de fora, ou null. PURA.
 */
export function motivoNoPrecoDoMl(l0: Linha, caminho: Caminho | undefined, r: RegrasAuto, linhasDoAnuncio: Linha[], depoisDaAtual = false): string | null {
  if (caminho === 'relampago') return motivoParaPularRelampago(l0, r);
  const l = depoisDaAtual ? comoDepoisDaAtual(l0) : comLucroDia(l0);
  const x = regraDaProposta(l, r, caminho === 'semPromocao' || depoisDaAtual);
  if ('pular' in x) return x.pular;
  const melhor = linhasDoAnuncio.find(
    (g) => (g.situacao === 'ativa' || g.situacao === 'programada') && !ehRelampago(g.tipo) && sobrepoe(g, l) && (!depoisDaAtual || passaNaFrente(l, g)) && rendeOMesmoOuMais(g, l, r),
  );
  return melhor ? `o anuncio ja tem uma opcao melhor nas mesmas datas (${melhor.nome || melhor.rotulo})` : null;
}

// ------------------------------------------------------------------ previa (v115)

export interface PropostaNaPrevia {
  tipo: string;
  rotulo: string;
  nome: string | null;
  situacao: string;
  inicio: string | null;
  fim: string | null;
  precoProposto: number | null;
  voceRecebe: number | null;
  diferencaPorVenda: number | null;
  lucroPorVenda: number | null;
  /** v116: vendas por dia estimadas nesse preco e lucro por dia */
  vendasDia: number | null;
  lucroDia: number | null;
  /** entra | fora | ja tem (ativa ou programada) */
  decisao: 'entra' | 'fora' | 'ja tem';
  motivo: string | null;
}

export interface AnuncioNaPrevia {
  itemId: string;
  titulo: string | null;
  precoAtual: number | null;
  voceRecebeHoje: number | null;
  entram: number;
  linhas: PropostaNaPrevia[];
}

/**
 * v115: o que a proxima rodada faria, anuncio por anuncio, sem tocar no ML: quais propostas entram e
 * por que cada uma das outras fica de fora. Usa a ultima varredura e as regras salvas. PURA.
 */
export function montarPrevia(linhas: Linha[], r: RegrasAuto, evitar: Set<string> = new Set()): AnuncioNaPrevia[] {
  const { porProposta } = escolherAdesoes(linhas, r, evitar);
  const decisao = new Map(porProposta.map((p) => [chaveDaPromocao(p.linha.itemId, p.linha), p]));
  const porItem = new Map<string, Linha[]>();
  for (const l of linhas) porItem.set(l.itemId, [...(porItem.get(l.itemId) ?? []), l]);
  const out: AnuncioNaPrevia[] = [];
  for (const ls of porItem.values()) {
    if (!ls.some((l) => l.situacao === 'proposta')) continue;
    const linhasDaPrevia: PropostaNaPrevia[] = ls
      .filter((l) => l.situacao === 'proposta' || l.situacao === 'ativa' || l.situacao === 'programada')
      .map((l) => {
        const d = decisao.get(chaveDaPromocao(l.itemId, l));
        const ja = l.situacao !== 'proposta';
        return {
          tipo: l.tipo, rotulo: l.rotulo, nome: l.nome, situacao: l.situacao, inicio: l.inicio, fim: l.fim,
          precoProposto: l.precoProposto, voceRecebe: l.voceRecebe, diferencaPorVenda: l.diferencaPorVenda, lucroPorVenda: l.lucroPorVenda ?? null,
          vendasDia: l.vendasDia ?? null, lucroDia: l.lucroDia ?? null,
          decisao: ja ? 'ja tem' : d?.entra ? 'entra' : 'fora',
          motivo: ja ? null : d?.motivo ?? motivoParaPular(l, r) ?? 'fora da regra',
        } as PropostaNaPrevia;
      })
      .sort((a, b) => (b.lucroPorVenda ?? b.voceRecebe ?? -Infinity) - (a.lucroPorVenda ?? a.voceRecebe ?? -Infinity));
    out.push({
      itemId: ls[0].itemId,
      titulo: ls[0].titulo,
      precoAtual: ls[0].precoAtual,
      voceRecebeHoje: ls.find((l) => l.situacao === 'proposta')?.voceRecebeHoje ?? null,
      entram: linhasDaPrevia.filter((l) => l.decisao === 'entra').length,
      linhas: linhasDaPrevia,
    });
  }
  out.sort((a, b) => b.entram - a.entram || (a.titulo ?? '').localeCompare(b.titulo ?? ''));
  return out;
}

/** v116: estimador do historico; se o banco falhar, segue sem (lucro por venda). */
function estadorOuNada(): Estimador {
  try {
    return estimadorDoBanco();
  } catch (err: any) {
    logger.warn('[PROMO-AUTO] Sem historico de vendas para o lucro por dia:', err?.message || err);
    return () => null;
  }
}

export function previaAuto() {
  const estado = lerEstado();
  const cache = getPromocoes();
  if (!cache) return { varreduraEm: null, anuncios: [] as AnuncioNaPrevia[], aviso: 'Ainda nao ha varredura de promocoes.' };
  const anuncios = montarPrevia(comVendasPorDia(comLucro(cache.itens, getFichas()), estado.regras.lucroPorDia ? estadorOuNada() : () => null), estado.regras, recusadasRecentes(estado.rodadas, Date.now()));
  return { varreduraEm: cache.atualizadoEm, anuncios, aviso: null };
}

// ------------------------------------------------------------------ rodada

let emAndamento: Promise<RodadaAuto | null> | null = null;
/** v87: por que a ultima chamada nao rodou (chaves desligadas, sem varredura, ML desconectado). */
let naoRodou: { quando: string; motivo: string } | null = null;
let falhou: { quando: string; erro: string } | null = null;

/** v87: dispara a rodada sem esperar (o "Rodar agora" acompanha pelo GET). */
export function rodarAutoEmSegundoPlano(): void {
  falhou = null;
  rodarAuto('manual').catch((err) => {
    falhou = { quando: new Date().toISOString(), erro: String(err?.message || err) };
    logger.warn('[PROMO-AUTO] Falha na rodada manual:', err?.message || err);
  });
}

export function rodarAuto(gatilho: 'varredura' | 'manual'): Promise<RodadaAuto | null> {
  if (emAndamento) return emAndamento;
  emAndamento = executar(gatilho).finally(() => {
    emAndamento = null;
  });
  return emAndamento;
}

async function executar(gatilho: 'varredura' | 'manual'): Promise<RodadaAuto | null> {
  const estado = lerEstado();
  const r = estado.regras;
  const parar = (motivo: string) => {
    naoRodou = { quando: new Date().toISOString(), motivo };
    return null;
  };
  if (!r.simular && !r.ligado) return parar('A Simulação e o Aderir sozinho estão desligados: ligue um dos dois.');
  const cache = getPromocoes();
  if (!cache) return parar('Ainda não há varredura de promoções. Clique em atualizar a lista e rode de novo quando ela terminar.');
  if (!getMlAuthStatus().authenticated) return parar('O Mercado Livre está desconectado. Conecte de novo e rode outra vez.');
  naoRodou = null;

  const linhas: Linha[] = comVendasPorDia(comLucro(cache.itens, getFichas()), r.lucroPorDia ? estadorOuNada() : () => null);
  const { escolhas, pulados } = escolherAdesoes(linhas, r, recusadasRecentes(estado.rodadas, Date.now()));
  const rodada: RodadaAuto = { quando: new Date().toISOString(), simular: r.simular, ligado: r.ligado, gatilho, decisoes: [], pulados, aviso: null };
  if (r.ligado && !config.promocoesEnabled) {
    rodada.aviso = 'Adesao automatica ligada, mas a trava PROMOCOES_ENABLED esta desligada no servico: nada foi aderido.';
  }
  if (r.ligado && escolhas.length > r.maxPorRodada) {
    rodada.aviso = [rodada.aviso, `${escolhas.length} propostas passaram nas regras; o teto e ${r.maxPorRodada} por rodada. As outras ficam para a proxima.`].filter(Boolean).join(' ');
  }

  const simuladasAgora: Array<{ d: DecisaoAuto; l: Linha }> = [];
  // A simulacao anota tudo (sem teto: nada e escrito no ML); a adesao de verdade respeita o teto.
  for (const [i, { linha: l, motivo, caminho, depoisDaAtual }] of escolhas.entries()) {
    if (!r.simular && i >= r.maxPorRodada) break;
    const d: DecisaoAuto = {
      itemId: l.itemId,
      titulo: l.titulo,
      tipo: l.tipo,
      rotulo: l.rotulo,
      nome: l.nome,
      promocaoId: l.promocaoId,
      chave: chaveDaPromocao(l.itemId, l),
      precoAtual: l.precoAtual,
      precoProposto: l.precoProposto,
      diferencaPorVenda: l.diferencaPorVenda,
      lucroPorVenda: l.lucroPorVenda ?? null,
      motivo,
      acao: 'pulou',
      detalhe: null,
    };
    if (r.simular) simuladasAgora.push({ d: { ...d, acao: 'aderiria' }, l });
    if (!r.ligado || i >= r.maxPorRodada) {
      if (!r.ligado) rodada.decisoes.push({ ...d, acao: 'aderiria' });
      continue;
    }
    rodada.decisoes.push(d);
    if (!config.promocoesEnabled) {
      d.detalhe = 'trava PROMOCOES_ENABLED desligada';
      continue;
    }
    try {
      const modo = MODO_DO_TIPO[l.tipo];
      const comPreco = modo === 'preco' || modo === 'preco_e_estoque';
      const sim = await simularAdesao(l.itemId, { promocaoId: l.promocaoId, tipo: l.tipo, preco: comPreco ? l.precoProposto : null });
      // v115: o ML vai aplicar outro preco (mudou desde a varredura, ou a oferta pronta nao e o teto da
      // faixa): refaz tarifa, frete e lucro nesse preco e confere a regra de novo, em vez de so pular.
      if (sim.precoFinal != null && l.precoProposto != null && Math.abs(sim.precoFinal - l.precoProposto) >= 0.015) {
        const refeita = await refazerContaNoMl(l, sim.precoFinal);
        if (!refeita) {
          d.detalhe = `o preco no ML e ${brl(sim.precoFinal)} (a varredura tinha ${brl(l.precoProposto)}) e o ML nao deu a tarifa ou o frete nele; fica para a proxima`;
          continue;
        }
        const m = motivoNoPrecoDoMl(refeita, caminho, r, linhas.filter((x) => x.itemId === l.itemId), depoisDaAtual);
        d.precoProposto = refeita.precoProposto;
        d.diferencaPorVenda = refeita.diferencaPorVenda;
        d.lucroPorVenda = refeita.lucroPorVenda ?? null;
        if (m) {
          d.detalhe = `no preco que o ML vai aplicar (${brl(sim.precoFinal)}): ${m}`;
          continue;
        }
        d.detalhe = `conta refeita no preco do ML (${brl(sim.precoFinal)}; a varredura tinha ${brl(l.precoProposto)})`;
      }
      const res = await aderir(sim.token, 'automatico');
      d.acao = res.status === 'sucesso' ? 'aderiu' : 'recusada';
      d.detalhe = res.status === 'sucesso' ? d.detalhe : res.erro;
    } catch (err: any) {
      d.acao = 'pulou';
      d.detalhe = err instanceof AdesaoBloqueada ? err.message : `erro: ${err?.message || err}`;
    }
  }

  // v114: sair da promocao anterior quando ele ja esta numa que paga mais.
  const entrou = escolhas.filter((_e, i) => {
    const d = rodada.decisoes.find((x) => x.chave === chaveDaPromocao(escolhas[i].linha.itemId, escolhas[i].linha));
    return d ? d.acao === 'aderiu' || d.acao === 'aderiria' : false;
  }).map((e) => e.linha);
  const jaTratadas = recusadasRecentes(estado.rodadas, Date.now(), 24, ['saiu', 'recusada']);
  for (const { linha: l, motivo } of escolherSaidas(linhas, r, Date.now(), entrou, jaTratadas)) {
    const d: DecisaoAuto = {
      itemId: l.itemId, titulo: l.titulo, tipo: l.tipo, rotulo: l.rotulo, nome: l.nome, promocaoId: l.promocaoId,
      chave: chaveDaPromocao(l.itemId, l), precoAtual: l.precoAtual, precoProposto: l.precoProposto,
      diferencaPorVenda: null, lucroPorVenda: l.lucroPorVenda ?? null, motivo, acao: 'sairia', detalhe: null,
    };
    rodada.decisoes.push(d);
    if (!r.ligado) continue;
    if (!config.promocoesEnabled) {
      d.acao = 'pulou';
      d.detalhe = 'trava PROMOCOES_ENABLED desligada';
      continue;
    }
    try {
      const erro = await sairDaPromocao(l.itemId, { tipo: l.tipo, promocaoId: l.promocaoId, ofertaId: l.ofertaId ?? null });
      d.acao = erro ? 'recusada' : 'saiu';
      d.detalhe = erro;
    } catch (err: any) {
      d.acao = 'pulou';
      d.detalhe = err instanceof AdesaoBloqueada ? err.message : `erro: ${err?.message || err}`;
    }
  }

  const atual = lerEstado(); // as regras podem ter mudado durante a rodada
  gravarEstado({
    ...atual,
    rodadas: [rodada, ...atual.rodadas],
    simuladas: simuladasAgora.length ? registrarSimuladas(atual.simuladas, simuladasAgora, rodada.quando) : atual.simuladas,
    simulandoDesde: r.simular ? atual.simulandoDesde ?? rodada.quando : atual.simulandoDesde,
  });
  const conta = (a: DecisaoAuto['acao']) => rodada.decisoes.filter((x) => x.acao === a).length;
  logger.info(`[PROMO-AUTO] Rodada (simular=${r.simular}, ligado=${r.ligado}, ${gatilho}): ${conta('aderiu')} aderida(s), ${conta('aderiria')} simulada(s), ${conta('recusada')} recusada(s), ${conta('pulou')} pulada(s), ${conta('saiu')} saida(s) da anterior.`);
  return rodada;
}

/** Liga a rodada automatica ao fim de cada varredura de promocoes. */
export function startPromocoesAuto(): void {
  aoTerminarVarredura(() => {
    rodarAuto('varredura').catch((err) => logger.warn('[PROMO-AUTO] Falha na rodada:', err?.message || err));
  });
  const r = lerEstado().regras;
  logger.info(`[PROMO-AUTO] Simulacao ${r.simular ? 'ligada' : 'desligada'}, adesao automatica ${r.ligado ? 'LIGADA' : 'desligada'} (roda depois de cada varredura de promocoes).`);
}
