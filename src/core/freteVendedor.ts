import { getConversion } from './conversion';
import { fretePorUnidadeNoBanco } from '../db/banco';

/**
 * FRETE QUE O VENDEDOR PAGA MESMO COM "ENVIO POR CONTA DO COMPRADOR" (v100).
 *
 * Em parte dos anuncios sem frete gratis o ML ainda cobra do vendedor uma parte do envio (a tela de
 * anuncios mostra "Envio por conta do comprador · A pagar R$ 6,85"; MLB5483206325: 19 − 2,18 − 6,85 =
 * 9,97). Em outros nao cobra nada (MLB4466707117). Como o ML nao expoe esse valor por anuncio, usamos o
 * que ele de fato cobrou nos envios das vendas: o frete do vendedor de cada envio (/shipments/{id}/costs),
 * rateado e dividido pelas unidades. Primeiro os 30 dias da aba Desempenho; sem venda la, as vendas
 * gravadas no banco (90 dias). Sem nenhuma venda medida, fica 0 e `medido = false`.
 */
export interface FreteDoComprador {
  /** frete que o vendedor paga por unidade */
  valor: number;
  /** true quando veio de vendas reais; false = sem venda para medir (assume 0) */
  medido: boolean;
  unidades: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

export function mediaDasVendas(frete30: number | null | undefined, vendas30: number | null | undefined): number | null {
  if (!vendas30 || vendas30 <= 0 || frete30 == null || !Number.isFinite(frete30)) return null;
  return r2(frete30 / vendas30);
}

export function freteNoEnvioDoComprador(itemId: string): FreteDoComprador {
  const c = getConversion()?.items.find((x) => x.itemId === itemId);
  const m = mediaDasVendas(c?.frete30, c?.vendas30);
  if (m != null) return { valor: m, medido: true, unidades: c!.vendas30 };
  try {
    const b = fretePorUnidadeNoBanco(itemId);
    if (b) return { valor: b.porUnidade, medido: true, unidades: b.unidades };
  } catch { /* sem banco */ }
  return { valor: 0, medido: false, unidades: 0 };
}
