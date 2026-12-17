import { logger } from '../logger';
import { bancoDisponivel, serieDeVendasDoAnuncio, type VendaDoDia } from '../db/banco';

/**
 * v116: QUANTO O ANUNCIO VENDE POR DIA EM CADA FAIXA DE PRECO, pelo historico de vendas guardado
 * (ate 12 meses, o botao "Buscar 12 meses de vendas no ML" enche o banco).
 *
 * Pedido do vendedor (2026-12-17): produto com custo baixo vende muito mais barato e da mais lucro
 * no mes, mas a adesao automatica comparava so o lucro POR VENDA. Com isto ela compara o lucro POR
 * DIA = lucro por venda x vendas por dia naquele preco.
 *
 * Como estima: monta um dia a dia desde a primeira venda da janela ate ontem. O preco de cada dia e o
 * preco medio pago nas vendas do dia; dia sem venda herda o preco do ultimo dia com venda (por ate
 * `diasHerdados` dias; depois disso o dia fica sem preco conhecido e nao conta). Vendas por dia num
 * preco = unidades dos dias com preco ate `faixaPct` dele / numero desses dias. Com menos de
 * `diasMinimos` dias na faixa, nao estima (null): a regra volta ao lucro por venda.
 */

export interface Estimativa {
  /** unidades por dia nessa faixa de preco */
  porDia: number;
  /** dias do historico que caem na faixa */
  dias: number;
}

export interface OpcoesDaEstimativa {
  faixaPct: number;
  diasMinimos: number;
  diasHerdados: number;
}

export const OPCOES_PADRAO: OpcoesDaEstimativa = { faixaPct: 10, diasMinimos: 7, diasHerdados: 14 };

const DIA = 86400000;
const dia = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Dia a dia (data, preco vigente, unidades) a partir das vendas. PURA. */
export function diaADia(serie: VendaDoDia[], ateDia: string, o: OpcoesDaEstimativa = OPCOES_PADRAO): Array<{ data: string; preco: number; unidades: number }> {
  const porData = new Map(serie.filter((s) => s.unidades > 0 && s.preco > 0).map((s) => [s.data, s]));
  if (!porData.size) return [];
  const datas = [...porData.keys()].sort();
  const out: Array<{ data: string; preco: number; unidades: number }> = [];
  let preco: number | null = null;
  let herdados = 0;
  const fim = Date.parse(ateDia);
  for (let t = Date.parse(datas[0]); t <= fim; t += DIA) {
    const d = dia(t);
    const v = porData.get(d);
    if (v) {
      preco = v.preco;
      herdados = 0;
      out.push({ data: d, preco: v.preco, unidades: v.unidades });
    } else if (preco != null && herdados < o.diasHerdados) {
      herdados++;
      out.push({ data: d, preco, unidades: 0 });
    }
  }
  return out;
}

/** Vendas por dia perto de um preco. PURA. */
export function estimarVendasPorDia(dias: Array<{ preco: number; unidades: number }>, preco: number, o: OpcoesDaEstimativa = OPCOES_PADRAO): Estimativa | null {
  if (!(preco > 0)) return null;
  const naFaixa = dias.filter((d) => Math.abs(d.preco - preco) <= (preco * o.faixaPct) / 100 + 0.005);
  if (naFaixa.length < o.diasMinimos) return null;
  const u = naFaixa.reduce((t, d) => t + d.unidades, 0);
  return { porDia: Math.round((u / naFaixa.length) * 1000) / 1000, dias: naFaixa.length };
}

export type Estimador = (itemId: string, preco: number | null) => Estimativa | null;

/**
 * Estimador que le o banco, com a serie de cada anuncio lida uma vez. Sem banco, devolve sempre null
 * (a regra fica no lucro por venda). `hojeMs` so para teste.
 */
export function estimadorDoBanco(janelaDias = 365, hojeMs = Date.now()): Estimador {
  let banco = false;
  try {
    banco = bancoDisponivel();
  } catch {
    banco = false;
  }
  if (!banco) return () => null;
  const desde = dia(hojeMs - janelaDias * DIA);
  const ontem = dia(hojeMs - DIA);
  const cache = new Map<string, Array<{ preco: number; unidades: number }>>();
  return (itemId, preco) => {
    if (preco == null) return null;
    let dias = cache.get(itemId);
    if (!dias) {
      try {
        dias = diaADia(serieDeVendasDoAnuncio(itemId, desde), ontem);
      } catch (err: any) {
        logger.warn(`[PROMO-AUTO] Historico de vendas de ${itemId} ilegivel:`, err?.message || err);
        dias = [];
      }
      cache.set(itemId, dias);
    }
    return estimarVendasPorDia(dias, preco);
  };
}
