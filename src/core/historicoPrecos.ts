import type { VendaPorPreco } from '../db/banco';

/**
 * v89: HISTORICO DE VENDAS COM E SEM PROMOCAO, por anuncio (pedido do vendedor, 2026-12-07:
 * "um historico dos ultimos meses para dar embasamento as promocoes").
 *
 * Fonte: as linhas de pedido do banco local. Cada venda tem o preco pago e, desde a v89, o preco
 * sem desconto (full_unit_price do ML). Desconto da venda = 1 - pago / cheio. Venda antiga sem o
 * preco cheio usa o maior preco "de verdade" do anuncio no periodo (o que tem >= 10% das unidades).
 *
 * Por mes: o mes conta como "com promocao" quando pelo menos metade das unidades saiu com
 * desconto de 3% ou mais. Compara vendas por dia e quanto recebeu por dia (pago - tarifa - frete)
 * nos meses com e sem promocao. E uma comparacao simples: sazonalidade e estoque tambem mudam as
 * vendas; por isso o veredito so sai com pelo menos 14 dias de cada lado e 10 unidades no total.
 */

export const DESCONTO_MINIMO = 3;

export interface MesDoAnuncio {
  mes: string;
  dias: number;
  unidades: number;
  recebido: number;
  descontoMedio: number;
  pctComDesconto: number;
  comPromocao: boolean;
}

export interface LadoDaComparacao {
  meses: number;
  dias: number;
  unidades: number;
  vendasPorDia: number;
  recebidoPorDia: number;
  recebidoPorVenda: number | null;
  descontoMedio: number;
}

export type Veredito = 'compensa' | 'nao_compensa' | 'empata' | 'sem_base' | 'pouca_venda';

export interface HistoricoDoAnuncio {
  itemId: string;
  titulo: string | null;
  sku: string | null;
  unidades: number;
  recebido: number;
  sem: LadoDaComparacao;
  com: LadoDaComparacao;
  veredito: Veredito;
  /** recebido por dia com promocao / sem, em % (100 = igual) */
  variacaoRecebido: number | null;
  variacaoVendas: number | null;
  faixas: Array<{ faixa: string; unidades: number; pct: number; recebidoPorVenda: number | null }>;
  meses: MesDoAnuncio[];
}

export interface HistoricoPrecos {
  desde: string | null;
  ate: string;
  anuncios: HistoricoDoAnuncio[];
  contagem: Record<Veredito, number>;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r1 = (v: number) => Math.round(v * 10) / 10;
const diaMs = 86400000;

/** Dias do mes que entram na conta: corta pelo inicio da base e por hoje. PURA. */
export function diasDoMes(mes: string, desde: string | null, hoje: string): number {
  const ini = Date.parse(mes + '-01T12:00:00Z');
  const d = new Date(ini);
  const fim = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 12);
  const de = Math.max(ini, desde ? Date.parse(desde + 'T12:00:00Z') : ini);
  const ate = Math.min(fim, Date.parse(hoje + 'T12:00:00Z'));
  return ate < de ? 0 : Math.round((ate - de) / diaMs) + 1;
}

function lado(ms: MesDoAnuncio[], recebidoPorUnidade: (m: MesDoAnuncio) => number): LadoDaComparacao {
  const dias = ms.reduce((t, m) => t + m.dias, 0);
  const unidades = ms.reduce((t, m) => t + m.unidades, 0);
  const recebido = ms.reduce((t, m) => t + recebidoPorUnidade(m), 0);
  const desc = unidades ? ms.reduce((t, m) => t + m.descontoMedio * m.unidades, 0) / unidades : 0;
  return {
    meses: ms.length,
    dias,
    unidades,
    vendasPorDia: dias ? r2(unidades / dias) : 0,
    recebidoPorDia: dias ? r2(recebido / dias) : 0,
    recebidoPorVenda: unidades ? r2(recebido / unidades) : null,
    descontoMedio: r1(desc),
  };
}

export function montarHistoricoPrecos(linhas: VendaPorPreco[], desde: string | null, hoje: string): HistoricoPrecos {
  const porItem = new Map<string, VendaPorPreco[]>();
  for (const l of linhas) {
    if (!porItem.has(l.item_id)) porItem.set(l.item_id, []);
    porItem.get(l.item_id)!.push(l);
  }
  const anuncios: HistoricoDoAnuncio[] = [];
  for (const [itemId, ls] of porItem) {
    const totalU = ls.reduce((t, l) => t + Number(l.unidades), 0);
    if (!totalU) continue;
    // frete medio por unidade, das vendas em que ele e conhecido
    const uFrete = ls.reduce((t, l) => t + Number(l.unidades_com_frete), 0);
    const fretePorUn = uFrete ? ls.reduce((t, l) => t + Number(l.frete), 0) / uFrete : 0;
    // preco de referencia: o maior que tem pelo menos 10% das unidades
    const porPreco = new Map<number, number>();
    for (const l of ls) porPreco.set(l.preco, (porPreco.get(l.preco) ?? 0) + Number(l.unidades));
    const referencia = Math.max(...[...porPreco].filter(([, u]) => u >= totalU * 0.1).map(([p]) => p));

    const meses = new Map<string, { u: number; rec: number; descU: number; uDesc: number }>();
    const faixas = new Map<string, { u: number; rec: number }>();
    for (const l of ls) {
      const u = Number(l.unidades);
      const cheio = l.preco_cheio != null && l.preco_cheio > l.preco + 0.01 ? l.preco_cheio : Math.max(referencia, l.preco);
      const desconto = Math.max(0, r1((1 - l.preco / cheio) * 100));
      const frete = Number(l.frete) + (u - Number(l.unidades_com_frete)) * fretePorUn;
      const rec = Number(l.bruto) - Number(l.comissao) - frete;
      const m = meses.get(l.mes) ?? { u: 0, rec: 0, descU: 0, uDesc: 0 };
      m.u += u;
      m.rec += rec;
      m.descU += desconto * u;
      if (desconto >= DESCONTO_MINIMO) m.uDesc += u;
      meses.set(l.mes, m);
      const fx = desconto < DESCONTO_MINIMO ? 'sem desconto' : desconto < 10 ? '3 a 10%' : desconto < 20 ? '10 a 20%' : '20% ou mais';
      const f = faixas.get(fx) ?? { u: 0, rec: 0 };
      f.u += u;
      f.rec += rec;
      faixas.set(fx, f);
    }
    // meses sem nenhuma venda tambem contam (como "sem promocao"): vender zero e informacao
    // (a partir do primeiro mes com venda do anuncio: antes disso ele pode nem existir)
    const todosMeses: string[] = [];
    if (desde) {
      const primeiroMes = [...meses.keys()].sort()[0];
      const d = new Date((primeiroMes > desde.slice(0, 7) ? primeiroMes : desde.slice(0, 7)) + '-01T12:00:00Z');
      while (d.toISOString().slice(0, 7) <= hoje.slice(0, 7)) {
        todosMeses.push(d.toISOString().slice(0, 7));
        d.setUTCMonth(d.getUTCMonth() + 1);
      }
    } else todosMeses.push(...[...meses.keys()].sort());
    const listaMeses: MesDoAnuncio[] = todosMeses.map((mes) => {
      const m = meses.get(mes) ?? { u: 0, rec: 0, descU: 0, uDesc: 0 };
      return {
        mes,
        dias: diasDoMes(mes, desde, hoje),
        unidades: m.u,
        recebido: r2(m.rec),
        descontoMedio: m.u ? r1(m.descU / m.u) : 0,
        pctComDesconto: m.u ? Math.round((m.uDesc / m.u) * 100) : 0,
        comPromocao: m.u > 0 && m.uDesc / m.u >= 0.5,
      };
    }).filter((m) => m.dias > 0);
    const sem = lado(listaMeses.filter((m) => !m.comPromocao), (m) => m.recebido);
    const com = lado(listaMeses.filter((m) => m.comPromocao), (m) => m.recebido);
    let veredito: Veredito;
    let variacaoRecebido: number | null = null;
    let variacaoVendas: number | null = null;
    if (sem.dias >= 14 && com.dias >= 14) {
      variacaoRecebido = sem.recebidoPorDia > 0 ? Math.round((com.recebidoPorDia / sem.recebidoPorDia) * 100) : null;
      variacaoVendas = sem.vendasPorDia > 0 ? Math.round((com.vendasPorDia / sem.vendasPorDia) * 100) : null;
    }
    if (totalU < 10) veredito = 'pouca_venda';
    else if (sem.dias < 14 || com.dias < 14) veredito = 'sem_base';
    else if (sem.recebidoPorDia <= 0) veredito = com.recebidoPorDia > 0 ? 'compensa' : 'empata';
    else veredito = com.recebidoPorDia > sem.recebidoPorDia * 1.1 ? 'compensa' : com.recebidoPorDia < sem.recebidoPorDia * 0.9 ? 'nao_compensa' : 'empata';
    anuncios.push({
      itemId,
      titulo: ls.find((l) => l.titulo)?.titulo ?? null,
      sku: ls.find((l) => l.sku)?.sku ?? null,
      unidades: totalU,
      recebido: r2(listaMeses.reduce((t, m) => t + m.recebido, 0)),
      sem,
      com,
      veredito,
      variacaoRecebido,
      variacaoVendas,
      faixas: ['sem desconto', '3 a 10%', '10 a 20%', '20% ou mais']
        .filter((f) => faixas.has(f))
        .map((f) => ({ faixa: f, unidades: faixas.get(f)!.u, pct: Math.round((faixas.get(f)!.u / totalU) * 100), recebidoPorVenda: faixas.get(f)!.u ? r2(faixas.get(f)!.rec / faixas.get(f)!.u) : null })),
      meses: listaMeses,
    });
  }
  anuncios.sort((a, b) => b.recebido - a.recebido);
  const contagem = { compensa: 0, nao_compensa: 0, empata: 0, sem_base: 0, pouca_venda: 0 } as Record<Veredito, number>;
  for (const a of anuncios) contagem[a.veredito]++;
  return { desde, ate: hoje, anuncios, contagem };
}
