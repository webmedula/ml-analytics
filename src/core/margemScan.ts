import { obterCustos } from './custos';
import { classificarComVinculo, comCustoManual, LacunaDoAnuncio, resumirLacunas, ResumoDeLacunas } from './margem';
import { listarManuais } from './custosManuais';
import { getItemsSkus, getSalesByItem, getSellerItemIds } from '../ml/mlClient';
import { logger } from '../logger';
import { chaveSku } from './custos';
import { agendarVinculos, obterVinculos, statusVinculos, unidadesPorVariacao, vinculoDoAnuncio, type StatusVinculos, type VinculoTiny } from './vinculosTiny';

/** v93: unidades vendidas por anuncio#variacao na ultima varredura (pesa o custo de anuncios com variacoes). */
let unidadesVar = new Map<string, number>();

/** v93: o vinculo do anuncio, juntando as variacoes quando houver. */
function vinculoPara(itemId: string, vinculos: Record<string, VinculoTiny>, custos: Record<string, number>, semCusto: Set<string>) {
  return vinculoDoAnuncio(itemId, vinculos, unidadesVar, (v) => classificarComVinculo(null, v, custos, semCusto).custo);
}

/**
 * Varredura que junta anuncio (ML), custo (Tiny) e venda (ML) num unico mapa.
 *
 * O objetivo nao e so calcular margem: e produzir a LISTA DE LACUNAS ordenada por dinheiro. Um
 * anuncio sem custo cadastrado que fatura R$ 4 mil vale mais atencao que trinta que faturam R$ 30
 * juntos, e sem o faturamento do lado a lista viraria um monte de tarefa sem prioridade.
 */

export interface ResultadoMargem {
  atualizadoEm: string;
  janelaDias: number;
  resumo: ResumoDeLacunas;
  anuncios: LacunaDoAnuncio[];
  custoDoTiny: { produtosLidos: number; skusComCusto: number; skusSemCusto: number; atualizadoEm: string };
  /** v66: anuncios cujo custo veio do produto vinculado no Tiny (e o estado da busca desses vinculos) */
  vinculos?: StatusVinculos & { usados: number };
}

/** v66: quem quer saber quando os vinculos do Tiny mudaram a margem (diagnostico, fichas). */
const ouvintes: Array<() => void | Promise<void>> = [];
export function quandoMargemMudar(f: () => void | Promise<void>): void {
  ouvintes.push(f);
}

let cache: ResultadoMargem | null = null;

async function etapa<T>(nome: string, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (err: any) {
    const e = new Error(`${nome}: ${err?.message || err}`);
    (e as any).status = err?.status;
    throw e;
  }
}

/**
 * v53: SKU e titulo de cada anuncio ativo, sem custo e sem vendas. E o que o Gerente precisa para
 * juntar anuncios do mesmo produto; nao depende do Tiny nem da busca de pedidos. Cache de 6h.
 */
export interface SkusDosAnuncios { atualizadoEm: string; anuncios: Array<{ itemId: string; sku: string | null; titulo: string }> }
let skusCache: SkusDosAnuncios | null = null;
const SEIS_HORAS = 6 * 60 * 60 * 1000;

export async function obterSkusDosAnuncios(forcar = false, maxAnuncios = 500): Promise<SkusDosAnuncios> {
  if (!forcar && skusCache && Date.now() - Date.parse(skusCache.atualizadoEm) < SEIS_HORAS) return skusCache;
  const ids = await etapa('lista de anuncios do ML', () => getSellerItemIds(maxAnuncios, false));
  const skus = await etapa('SKU dos anuncios no ML', () => getItemsSkus(ids));
  skusCache = { atualizadoEm: new Date().toISOString(), anuncios: [...skus.entries()].map(([itemId, x]) => ({ itemId, sku: x.sku, titulo: x.title ?? '' })) };
  return skusCache;
}

export function getMargem(): ResultadoMargem | null {
  return cache;
}

/** v54: reaplica os custos manuais na ultima varredura, sem ir ao ML nem ao Tiny de novo. */
export function reaplicarCustosManuais(): ResultadoMargem | null {
  if (!cache) return null;
  const manuais = listarManuais();
  const anuncios = cache.anuncios.map((a) => comCustoManual(a, manuais));
  cache = { ...cache, anuncios, resumo: resumirLacunas(anuncios) };
  return cache;
}

/** v66: reclassifica a ultima varredura com os vinculos do Tiny atuais (sem ir ao ML de novo). */
export async function reaplicarVinculos(): Promise<ResultadoMargem | null> {
  if (!cache) return null;
  const custos = await obterCustos();
  const semCusto = new Set(custos.semCusto);
  const vinculos = obterVinculos();
  const manuais = listarManuais();
  const anuncios = cache.anuncios.map((a) => {
    const skuDoMl = a.skuDoMl !== undefined ? a.skuDoMl : a.sku;
    const c = classificarComVinculo(skuDoMl, vinculoPara(a.itemId, vinculos, custos.custos, semCusto), custos.custos, semCusto);
    return comCustoManual({ ...a, ...c, skuDoMl, estadoTiny: undefined, custoTiny: undefined, custoOrigem: undefined }, manuais);
  });
  cache = { ...cache, anuncios, resumo: resumirLacunas(anuncios), vinculos: { ...statusVinculos(), usados: anuncios.filter((a) => a.vinculadoNoTiny).length } };
  logger.info(`[MARGEM] vinculos do Tiny reaplicados: ${cache.vinculos!.usados} anuncio(s) com o produto vinculado.`);
  for (const f of ouvintes) { try { await f(); } catch (err: any) { logger.warn('[MARGEM] ouvinte:', err?.message || err); } }
  return cache;
}

export async function refreshMargem(maxAnuncios = 500, dias = 30, forcarVinculos = false): Promise<ResultadoMargem> {
  // v53: cada etapa diz o nome quando falha (antes vinha so a mensagem crua do ML, sem saber de onde).
  const ids = await etapa('lista de anuncios do ML', () => getSellerItemIds(maxAnuncios, false));
  const skus = await etapa('SKU dos anuncios no ML', () => getItemsSkus(ids));
  skusCache = { atualizadoEm: new Date().toISOString(), anuncios: [...skus.entries()].map(([itemId, x]) => ({ itemId, sku: x.sku, titulo: x.title ?? '' })) };
  const custos = await etapa('custo no Tiny', () => obterCustos());
  const { porItem, linhas } = await etapa('vendas dos ultimos dias no ML', () => getSalesByItem(dias));

  const semCusto = new Set(custos.semCusto);
  const manuais = listarManuais();
  const vinculos = obterVinculos();
  unidadesVar = unidadesPorVariacao(linhas);
  const anuncios: LacunaDoAnuncio[] = [];

  for (const [itemId, info] of skus.entries()) {
    // v66: o custo e o do produto VINCULADO ao anuncio no Tiny, nao o do SKU escrito no anuncio
    const { estado, custo, sku, vinculadoNoTiny } = classificarComVinculo(info.sku, vinculoPara(itemId, vinculos, custos.custos, semCusto), custos.custos, semCusto);
    const v = porItem.get(itemId);
    // Liquido = bruto - comissao - frete. O mesmo numero que a aba Desempenho usa; margem so
    // acrescenta a mercadoria. Manter a conta em UM lugar evita dois "liquidos" diferentes no painel.
    const liquido = v ? Math.round((v.bruto - v.comissao - v.frete) * 100) / 100 : 0;

    anuncios.push(comCustoManual({
      itemId,
      titulo: info.title || '',
      sku,
      skuDoMl: info.sku,
      vinculadoNoTiny,
      origemDoSku: info.origem,
      estado,
      custo,
      liquido,
      unidades: v?.unidades ?? 0,
      bruto: v ? Math.round(v.bruto * 100) / 100 : 0,
      unidadesD7: v?.unidadesD7 ?? 0,
    }, manuais));
  }

  // Ordena por dinheiro preso: quem cuida do cadastro comeca pelo topo e para quando quiser, tendo
  // resolvido a maior parte do valor.
  anuncios.sort((a, b) => b.liquido - a.liquido);

  const resultado: ResultadoMargem = {
    atualizadoEm: new Date().toISOString(),
    janelaDias: dias,
    resumo: resumirLacunas(anuncios),
    anuncios,
    custoDoTiny: {
      produtosLidos: custos.produtosLidos,
      skusComCusto: Object.keys(custos.custos).length,
      skusSemCusto: custos.semCusto.length,
      atualizadoEm: custos.atualizadoEm,
    },
    vinculos: { ...statusVinculos(), usados: anuncios.filter((a) => a.vinculadoNoTiny).length },
  };

  cache = resultado;

  // v66: descobre (em segundo plano) o produto vinculado no Tiny dos anuncios que venderam; quando acaba, reclassifica.
  const conhecidos = new Set([...Object.keys(custos.custos), ...custos.semCusto]);
  const prioridade = anuncios.filter((a) => (a.unidades || 0) > 0).map((a) => a.itemId);
  agendarVinculos(linhas, prioridade, async (mudou) => { if (mudou) await reaplicarVinculos(); }, {
    forcar: forcarVinculos,
    skuConhecido: (s) => { const k = chaveSku(s); return !!k && conhecidos.has(k); },
    custoDoSku: (s) => { const k = chaveSku(s); return k && custos.custos[k] > 0 ? custos.custos[k] : null; },
    todos: anuncios.map((a) => a.itemId),
  });
  logger.info(
    `[MARGEM] ${anuncios.length} anuncios; cobertura ${resultado.resumo.cobertura}% ` +
    `(${resultado.resumo.coberturaPorLiquido}% do faturamento).`,
  );
  return resultado;
}
