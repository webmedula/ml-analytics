import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import type { LinhaDePedido } from '../ml/mlClient';
import {
  buscarProdutoDetalhe,
  lerPedidoTiny,
  listarPedidosTiny,
  normalizarProduto,
  produtosDoPedido,
  type ProdutoDoPedidoTiny,
} from '../tiny/tinyClient';

/**
 * v66: PRODUTO DO TINY VINCULADO A CADA ANUNCIO DO ML.
 *
 * No Tiny, cada anuncio do ML aponta para um produto do cadastro (tela Anuncios, coluna "SKU (produto)").
 * O SKU do anuncio e o SKU do produto muitas vezes sao diferentes: o anuncio MLB3616985151 tem SKU MCS9029,
 * mas o produto vinculado no Tiny e MCS-LEDECOMMERCE-60. Procurar o custo pelo SKU do anuncio dava
 * "sem custo" num produto que tem custo no Tiny.
 *
 * A API publica do Tiny (v3) NAO tem a lista de anuncios. Mas o pedido que o Tiny importa do ML ja vem
 * com o produto vinculado nos itens. Entao: pega um pedido recente do ML com SO esse anuncio, acha o mesmo
 * pedido no Tiny (numero do pedido no canal) e le qual produto o Tiny colocou nele. E exatamente o
 * vinculo que o Tiny usa, sem adivinhar por texto.
 *
 * Fica guardado em arquivo e e conferido de novo a cada 7 dias (o vinculo muda pouco). Anuncio sem venda
 * na janela nao tem pedido para olhar: continua pelo SKU do anuncio, como antes.
 */

export interface VinculoTiny {
  itemId: string;
  produtoId: string | null;
  /** SKU do produto no Tiny (null quando o produto do Tiny nao tem SKU) */
  sku: string | null;
  descricao: string | null;
  /** custo lido do detalhe do produto: so preenchido quando o SKU nao esta no cache de custos (ex.: produto sem SKU) */
  custo: number | null;
  pedidoTiny: string;
  verificadoEm: string;
}

interface ArquivoVinculos {
  porItem: Record<string, VinculoTiny>;
  /** itemId -> ultima tentativa sem sucesso (nao repete no mesmo dia) */
  tentativas: Record<string, string>;
  atualizadoEm: string | null;
}

export interface StatusVinculos {
  vinculados: number;
  rodando: boolean;
  atualizadoEm: string | null;
  ultimoErro: string | null;
}

const SETE_DIAS = 7 * 24 * 3_600_000;
const UM_DIA = 24 * 3_600_000;
const SEIS_HORAS = 6 * 3_600_000;

const caminho = () => path.join(config.dataDir, 'vinculos-tiny.json');
let cache: ArquivoVinculos | null = null;
let rodando = false;
let ultimaRodada = 0;
let ultimoErro: string | null = null;

function carregar(): ArquivoVinculos {
  if (cache) return cache;
  try {
    if (fs.existsSync(caminho())) {
      const d = JSON.parse(fs.readFileSync(caminho(), 'utf-8'));
      cache = { porItem: d?.porItem ?? {}, tentativas: d?.tentativas ?? {}, atualizadoEm: d?.atualizadoEm ?? null };
      return cache;
    }
  } catch {
    // arquivo corrompido: recomeca do zero (os vinculos sao reaprendidos dos pedidos)
  }
  cache = { porItem: {}, tentativas: {}, atualizadoEm: null };
  return cache;
}

function salvar(d: ArquivoVinculos): void {
  try {
    if (!fs.existsSync(config.dataDir)) fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = caminho() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d), 'utf-8');
    fs.renameSync(tmp, caminho());
  } catch (err: any) {
    logger.warn('[VINCULOS] Falha ao gravar:', err?.message || err);
  }
}

/** Vinculos conhecidos, por anuncio (MLB...). */
export function obterVinculos(): Record<string, VinculoTiny> {
  return carregar().porItem;
}

export function statusVinculos(): StatusVinculos {
  const d = carregar();
  return { vinculados: Object.keys(d.porItem).length, rodando, atualizadoEm: d.atualizadoEm, ultimoErro };
}

/**
 * Para cada anuncio, os numeros de pedido do ML (pedido e carrinho) em que ele foi o UNICO anuncio vendido,
 * do mais recente para o mais antigo. Pedido com dois anuncios nao serve: nao da para saber qual item do
 * Tiny e de qual anuncio. PURA.
 */
export function candidatosPorAnuncio(linhas: Array<Pick<LinhaDePedido, 'itemId' | 'orderId' | 'packId' | 'dataCriacao'>>, maxPorAnuncio = 3): Map<string, string[]> {
  const itensPorChave = new Map<string, Set<string>>();
  const dataPorChave = new Map<string, number>();
  const anota = (chave: string | null | undefined, itemId: string, data: number) => {
    if (!chave) return;
    const s = itensPorChave.get(chave) ?? new Set<string>();
    s.add(itemId);
    itensPorChave.set(chave, s);
    dataPorChave.set(chave, Math.max(dataPorChave.get(chave) ?? 0, data));
  };
  for (const l of linhas) {
    if (!l.itemId) continue;
    const data = Date.parse(l.dataCriacao ?? '') || 0;
    anota(l.orderId, l.itemId, data);
    anota(l.packId, l.itemId, data);
  }
  const chaves = [...itensPorChave.entries()]
    .filter(([, itens]) => itens.size === 1)
    .sort((a, b) => (dataPorChave.get(b[0]) ?? 0) - (dataPorChave.get(a[0]) ?? 0));
  const out = new Map<string, string[]>();
  for (const [chave, itens] of chaves) {
    const itemId = [...itens][0];
    const lista = out.get(itemId) ?? [];
    if (lista.length < maxPorAnuncio) lista.push(chave);
    out.set(itemId, lista);
  }
  return out;
}

/** O pedido do Tiny so prova o vinculo quando tem UM produto. PURA. */
export function produtoUnico(produtos: ProdutoDoPedidoTiny[]): ProdutoDoPedidoTiny | null {
  return produtos.length === 1 ? produtos[0] : null;
}

/** Anuncios que precisam (re)descobrir o vinculo agora. PURA. */
export function pendentes(itemIds: string[], d: ArquivoVinculos, candidatos: Map<string, string[]>, agora = Date.now()): string[] {
  return itemIds.filter((id) => {
    if (!candidatos.get(id)?.length) return false;
    const v = d.porItem[id];
    if (v && agora - Date.parse(v.verificadoEm) < SETE_DIAS) return false;
    const t = d.tentativas[id];
    if (t && agora - Date.parse(t) < UM_DIA) return false;
    return true;
  });
}

const dataTiny = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const pausa = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Descobre os vinculos que faltam. `itemIds` em ordem de prioridade (quem mais fatura primeiro).
 * `skuConhecido` diz se o SKU ja esta no cache de custos: quando nao esta, le o detalhe do produto para pegar o custo.
 */
export async function atualizarVinculos(
  linhas: LinhaDePedido[],
  itemIds: string[],
  opcoes: { dias?: number; maxPedidos?: number; skuConhecido?: (sku: string | null) => boolean } = {},
): Promise<{ novos: number; conferidos: number; semPedidoNoTiny: number }> {
  const d = carregar();
  const candidatos = candidatosPorAnuncio(linhas);
  const fila = pendentes(itemIds, d, candidatos);
  const r = { novos: 0, conferidos: 0, semPedidoNoTiny: 0 };
  if (!fila.length) return r;

  const dias = opcoes.dias ?? 31;
  const agora = Date.now();
  const pedidos = await listarPedidosTiny(dataTiny(agora - dias * UM_DIA), dataTiny(agora + UM_DIA));
  const porNumero = new Map<string, string>();
  for (const p of pedidos) for (const n of p.numerosNoCanal) if (!porNumero.has(n)) porNumero.set(n, p.id);

  let chamadas = 0;
  let interrompido = false;
  const max = opcoes.maxPedidos ?? 400;
  for (const itemId of fila) {
    if (chamadas >= max || interrompido) break;
    let achou: ProdutoDoPedidoTiny | null = null;
    let pedidoTiny: string | null = null;
    for (const chave of candidatos.get(itemId) ?? []) {
      const idTiny = porNumero.get(chave);
      if (!idTiny) continue;
      chamadas++;
      let detalhe: any;
      try {
        detalhe = await lerPedidoTiny(idTiny);
      } catch (err: any) {
        // Limite de chamadas do Tiny: para aqui e guarda o que ja achou; a proxima rodada continua.
        if (err?.status === 429) { interrompido = true; break; }
        logger.warn(`[VINCULOS] pedido ${idTiny} no Tiny: ${err?.message || err}`);
        continue;
      }
      const unico = produtoUnico(produtosDoPedido(detalhe));
      await pausa(350);
      if (unico) { achou = unico; pedidoTiny = idTiny; break; }
      if (chamadas >= max) break;
    }
    if (interrompido) break;
    if (!achou || !pedidoTiny) {
      d.tentativas[itemId] = new Date().toISOString();
      r.semPedidoNoTiny++;
      continue;
    }
    let custo: number | null = null;
    let sku = achou.sku;
    const conhecido = opcoes.skuConhecido ? opcoes.skuConhecido(sku) : !!sku;
    if (!conhecido && achou.id) {
      try {
        const p = normalizarProduto(await buscarProdutoDetalhe(achou.id));
        custo = p.custo;
        sku = sku ?? p.sku;
        chamadas++;
        await pausa(350);
      } catch (err: any) {
        logger.warn(`[VINCULOS] detalhe do produto ${achou.id}: ${err?.message || err}`);
      }
    }
    const antes = d.porItem[itemId];
    if (antes) r.conferidos++; else r.novos++;
    d.porItem[itemId] = { itemId, produtoId: achou.id, sku, descricao: achou.descricao, custo, pedidoTiny, verificadoEm: new Date().toISOString() };
    delete d.tentativas[itemId];
    if ((r.novos + r.conferidos) % 25 === 0) salvar(d);
  }

  d.atualizadoEm = new Date().toISOString();
  salvar(d);
  logger.info(`[VINCULOS] ${r.novos} novo(s), ${r.conferidos} conferido(s), ${r.semPedidoNoTiny} sem pedido unico no Tiny; ${Object.keys(d.porItem).length} no total.`);
  return r;
}

/**
 * Roda em segundo plano (a primeira vez le um pedido do Tiny por anuncio e pode levar alguns minutos).
 * No maximo uma rodada a cada 6 h, a nao ser que `forcar`. `aoTerminar` recebe true quando algo mudou.
 */
export function agendarVinculos(
  linhas: LinhaDePedido[],
  itemIds: string[],
  aoTerminar: (mudou: boolean) => void | Promise<void>,
  opcoes: { forcar?: boolean; skuConhecido?: (sku: string | null) => boolean } = {},
): boolean {
  if (rodando) return false;
  if (!opcoes.forcar && Date.now() - ultimaRodada < SEIS_HORAS) return false;
  rodando = true;
  ultimaRodada = Date.now();
  void (async () => {
    let mudou = false;
    try {
      const r = await atualizarVinculos(linhas, itemIds, { skuConhecido: opcoes.skuConhecido });
      mudou = r.novos + r.conferidos > 0;
      ultimoErro = null;
    } catch (err: any) {
      ultimoErro = String(err?.message || err);
      logger.warn('[VINCULOS] Falha ao descobrir os produtos vinculados no Tiny:', ultimoErro);
    } finally {
      rodando = false;
    }
    try { await aoTerminar(mudou); } catch (err: any) { logger.warn('[VINCULOS] Falha ao reaplicar:', err?.message || err); }
  })();
  return true;
}

/** So para testes. */
export function _definirVinculos(d: ArquivoVinculos | null): void {
  cache = d;
}
