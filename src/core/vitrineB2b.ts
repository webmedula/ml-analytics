import { logger } from '../logger';
import { extrairSku, getMlUserId, lerItensEmLote, mlGet } from '../ml/mlClient';

/**
 * v68: conteudo dos anuncios para o portal de atacado (mcs-b2b).
 *
 * No Tiny da MCS as fotos, a arvore de categoria e a descricao completa ficam no ANUNCIO do Mercado
 * Livre, nao no cadastro do produto. O portal pede esses dados aqui e casa pelo SKU.
 * Somente leitura no ML.
 */

export interface AnuncioParaVitrine {
  sku: string;
  itemId: string;
  titulo: string;
  /** Arvore de categoria do ML, do nivel mais alto ao mais baixo ("A > B > C"). */
  categoria: string | null;
  fotos: string[];
  /** Quando o SKU e de uma variacao do anuncio: "Cor: Azul". */
  variacao: string | null;
  /** Preco de venda no anuncio (da variacao, quando o SKU e dela). null quando o ML nao informa. */
  preco: number | null;
}

const CAMPOS = ['id', 'title', 'status', 'category_id', 'pictures', 'attributes', 'seller_custom_field', 'variations', 'price'];
const MAX_FOTOS = 8;

function texto(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return s ? s : null;
}

function precoDe(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function skuDe(alvo: any): string | null {
  const lista = Array.isArray(alvo?.attributes) ? alvo.attributes : [];
  const a = lista.find((x: any) => x?.id === 'SELLER_SKU');
  return texto(a?.value_name ?? a?.values?.[0]?.name) ?? texto(alvo?.seller_custom_field);
}

function urlDaFoto(f: any): string | null {
  const u = texto(f?.secure_url) ?? texto(f?.url);
  return u && /^https?:\/\//.test(u) ? u.replace(/^http:\/\//, 'https://') : null;
}

/**
 * Um anuncio vira uma entrada por SKU: a do proprio anuncio (todas as fotos) e uma por variacao
 * que tenha SKU (so as fotos daquela variacao; se ela nao tiver, as do anuncio). Funcao pura.
 */
export function entradasDoAnuncio(item: any, categoria: string | null): AnuncioParaVitrine[] {
  const itemId = texto(item?.id);
  if (!itemId) return [];
  const fotosDoItem: Array<{ id: string | null; url: string }> = [];
  for (const f of Array.isArray(item?.pictures) ? item.pictures : []) {
    const url = urlDaFoto(f);
    if (url) fotosDoItem.push({ id: texto(f?.id), url });
  }
  const todas = fotosDoItem.map((f) => f.url).slice(0, MAX_FOTOS);
  const titulo = texto(item?.title) ?? '';
  const out: AnuncioParaVitrine[] = [];
  const vistos = new Set<string>();
  const precoDoItem = precoDe(item?.price);
  const guardar = (sku: string | null, fotos: string[], variacao: string | null, preco: number | null = precoDoItem) => {
    if (!sku) return;
    const chave = sku.toUpperCase();
    if (vistos.has(chave)) return;
    vistos.add(chave);
    out.push({ sku, itemId, titulo, categoria, fotos, variacao, preco });
  };

  guardar(skuDe(item), todas, null);

  for (const v of Array.isArray(item?.variations) ? item.variations : []) {
    const ids: string[] = Array.isArray(v?.picture_ids) ? v.picture_ids.map((x: unknown) => String(x)) : [];
    const daVariacao = ids
      .map((id) => fotosDoItem.find((f) => f.id === id)?.url)
      .filter((u): u is string => !!u)
      .slice(0, MAX_FOTOS);
    const combinacao = (Array.isArray(v?.attribute_combinations) ? v.attribute_combinations : [])
      .map((c: any) => {
        const nome = texto(c?.name);
        const valor = texto(c?.value_name);
        return nome && valor ? `${nome}: ${valor}` : valor;
      })
      .filter(Boolean)
      .join(', ');
    guardar(skuDe(v), daVariacao.length ? daVariacao : todas, combinacao || null, precoDe(v?.price) ?? precoDoItem);
  }

  // Anuncio sem SKU proprio mas com variacoes: extrairSku ja cobre os formatos antigos.
  if (!out.length) guardar(extrairSku(item).sku, todas, null);
  return out;
}

/** Junta as entradas de varios anuncios: quando o SKU se repete, fica a que tem mais fotos. */
export function juntarPorSku(entradas: AnuncioParaVitrine[]): AnuncioParaVitrine[] {
  const porSku = new Map<string, AnuncioParaVitrine>();
  for (const e of entradas) {
    const chave = e.sku.toUpperCase();
    const atual = porSku.get(chave);
    if (!atual) porSku.set(chave, e);
    else if (e.fotos.length > atual.fotos.length) porSku.set(chave, { ...e, preco: e.preco ?? atual.preco });
    else if (atual.preco == null && e.preco != null) porSku.set(chave, { ...atual, preco: e.preco });
  }
  return [...porSku.values()];
}

/** Ids de TODOS os anuncios ativos (modo scan, que nao tem o teto de 1000 da busca paginada). */
async function idsAtivos(max: number): Promise<string[]> {
  const sellerId = await getMlUserId();
  const ids: string[] = [];
  let scroll: string | null = null;
  for (;;) {
    const rota: string =
      `/users/${sellerId}/items/search?search_type=scan&status=active&limit=100` + (scroll ? `&scroll_id=${encodeURIComponent(scroll)}` : '');
    const r = await mlGet<{ results?: string[]; scroll_id?: string }>(rota);
    const lote = r?.results ?? [];
    ids.push(...lote);
    scroll = r?.scroll_id ?? null;
    if (!lote.length || !scroll || ids.length >= max) break;
  }
  return [...new Set(ids)].slice(0, max);
}

const caminhos = new Map<string, string | null>();
async function caminhoDaCategoria(id: string | null): Promise<string | null> {
  if (!id) return null;
  if (caminhos.has(id)) return caminhos.get(id) ?? null;
  let caminho: string | null = null;
  try {
    const c = await mlGet<{ name?: string; path_from_root?: Array<{ name?: string }> }>(`/categories/${id}`);
    const nomes = (c?.path_from_root ?? []).map((p) => texto(p?.name)).filter(Boolean);
    caminho = nomes.length ? nomes.join(' > ') : texto(c?.name);
  } catch (err) {
    logger.warn(`[VITRINE B2B] categoria ${id}: ${(err as Error).message}`);
  }
  caminhos.set(id, caminho);
  return caminho;
}

interface Resultado {
  geradoEm: string;
  anuncios: number;
  semSku: number;
  itens: AnuncioParaVitrine[];
}

const VALIDADE_MS = 30 * 60 * 1000;
let guardado: { em: number; dados: Resultado } | null = null;
let emAndamento: Promise<Resultado> | null = null;

async function montar(): Promise<Resultado> {
  const ids = await idsAtivos(5000);
  const corpos = await lerItensEmLote(ids, CAMPOS);
  const entradas: AnuncioParaVitrine[] = [];
  let semSku = 0;
  for (const item of corpos) {
    const doItem = entradasDoAnuncio(item, await caminhoDaCategoria(texto(item?.category_id)));
    if (!doItem.length) semSku++;
    entradas.push(...doItem);
  }
  const itens = juntarPorSku(entradas);
  logger.info(`[VITRINE B2B] ${corpos.length} anuncio(s) ativos, ${itens.length} SKU(s), ${semSku} anuncio(s) sem SKU.`);
  return { geradoEm: new Date().toISOString(), anuncios: corpos.length, semSku, itens };
}

/** Lista por SKU, guardada por 30 minutos (a leitura completa custa dezenas de chamadas ao ML). */
export async function anunciosParaVitrine(forcar = false): Promise<Resultado> {
  if (!forcar && guardado && Date.now() - guardado.em < VALIDADE_MS) return guardado.dados;
  if (!emAndamento) {
    emAndamento = montar()
      .then((dados) => {
        guardado = { em: Date.now(), dados };
        return dados;
      })
      .finally(() => {
        emAndamento = null;
      });
  }
  return emAndamento;
}

/** Descricao em texto puro de um anuncio. null quando o anuncio nao tem. */
export async function descricaoDoAnuncio(itemId: string): Promise<string | null> {
  const d = await mlGet<{ plain_text?: string; text?: string }>(`/items/${encodeURIComponent(itemId)}/description`);
  return texto(d?.plain_text) ?? texto(d?.text);
}
