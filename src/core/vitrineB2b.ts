import { logger } from '../logger';
import { extrairSku, getMlUserId, lerItensEmLote, mlGet } from '../ml/mlClient';
import { obterVinculos, type VinculoTiny } from './vinculosTiny';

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
  /** v110: 'vinculo' quando o SKU e o do produto ligado ao anuncio no Tiny (o SKU do anuncio e outro ou esta vazio). */
  origem?: 'vinculo';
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

type VinculoSimples = Pick<VinculoTiny, 'sku' | 'componentes'>;

/**
 * SKU do produto do Tiny quando o vinculo e de UM produto vendido de um em um. Kit (varios produtos) e
 * pacote (2, 5, 10 unidades por venda) ficam de fora: o preco do anuncio nao e o preco de uma unidade.
 */
export function skuDoVinculo(v: VinculoSimples | undefined): string | null {
  if (!v) return null;
  const comp = v.componentes ?? [];
  if (comp.length > 1) return null;
  if (comp.length === 1 && Number(comp[0].quantidade) !== 1) return null;
  return texto(comp[0]?.sku) ?? texto(v.sku);
}

/**
 * v110: entradas pelo produto que o Tiny ligou ao anuncio (aprendido da tela de Anuncios ou dos pedidos),
 * para o anuncio cujo SKU nao e o codigo do produto. Uma por anuncio e uma por variacao ligada. Funcao pura.
 */
export function entradasPorVinculo(item: any, categoria: string | null, vinculos: Record<string, VinculoSimples>): AnuncioParaVitrine[] {
  const itemId = texto(item?.id);
  if (!itemId) return [];
  const fotosDoItem: Array<{ id: string | null; url: string }> = [];
  for (const f of Array.isArray(item?.pictures) ? item.pictures : []) {
    const url = urlDaFoto(f);
    if (url) fotosDoItem.push({ id: texto(f?.id), url });
  }
  const todas = fotosDoItem.map((f) => f.url).slice(0, MAX_FOTOS);
  const titulo = texto(item?.title) ?? '';
  const precoDoItem = precoDe(item?.price);
  const out: AnuncioParaVitrine[] = [];
  const vistos = new Set<string>();
  const guardar = (sku: string | null, fotos: string[], variacao: string | null, preco: number | null) => {
    if (!sku || vistos.has(sku.toUpperCase())) return;
    vistos.add(sku.toUpperCase());
    out.push({ sku, itemId, titulo, categoria, fotos, variacao, preco, origem: 'vinculo' });
  };
  const variacoes: any[] = Array.isArray(item?.variations) ? item.variations : [];
  for (const v of variacoes) {
    const id = texto(v?.id);
    const sku = id ? skuDoVinculo(vinculos[`${itemId}#${id}`]) : null;
    if (!sku) continue;
    const ids: string[] = Array.isArray(v?.picture_ids) ? v.picture_ids.map((x: unknown) => String(x)) : [];
    const daVariacao = ids
      .map((pid) => fotosDoItem.find((f) => f.id === pid)?.url)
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
    guardar(sku, daVariacao.length ? daVariacao : todas, combinacao || null, precoDe(v?.price) ?? precoDoItem);
  }
  // Vinculo do anuncio inteiro: so vale sozinho quando nao ha variacoes (com variacoes, cada uma tem o seu produto).
  if (!variacoes.length || !out.length) guardar(skuDoVinculo(vinculos[itemId]), todas, null, precoDoItem);
  return out;
}

/** SKU casado direto sempre vale mais: a entrada por vinculo so preenche o SKU que nenhum anuncio tem. */
export function juntarComVinculos(diretas: AnuncioParaVitrine[], porVinculo: AnuncioParaVitrine[]): AnuncioParaVitrine[] {
  const base = juntarPorSku(diretas);
  const tem = new Set(base.map((e) => e.sku.toUpperCase()));
  return [...base, ...juntarPorSku(porVinculo.filter((e) => !tem.has(e.sku.toUpperCase())))];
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
  /** v110: SKUs que so entraram pelo produto ligado ao anuncio no Tiny */
  porVinculo: number;
  /** v111: anuncios ativos que nao deram nenhum SKU (sem SKU no anuncio e sem produto ligado no Tiny) */
  semSkuItens: Array<{ itemId: string; titulo: string; preco: number | null }>;
  /** v111: anuncios cujo SKU ja era de outro anuncio (varios anuncios do mesmo produto) */
  repetidos: number;
  itens: AnuncioParaVitrine[];
}

const VALIDADE_MS = 30 * 60 * 1000;
let guardado: { em: number; dados: Resultado } | null = null;
let emAndamento: Promise<Resultado> | null = null;

/** Variacao sem SKU na leitura em lote: o ML so manda os atributos da variacao (onde fica o SELLER_SKU) com include_attributes=all. */
export function precisaReler(item: any): boolean {
  const variacoes: any[] = Array.isArray(item?.variations) ? item.variations : [];
  // v118: anuncio sem variacao e sem SKU na leitura em lote tambem e relido (o SKU pode vir so na leitura completa).
  if (!variacoes.length) return !skuDe(item);
  return variacoes.some((v) => !skuDe(v));
}

/**
 * v112: rele um por um os anuncios com variacao sem SKU, pedindo os atributos das variacoes. Sem isso o
 * produto de cada cor (SKU da variacao) nao casava com o anuncio e ficava sem foto no site.
 */
async function completarVariacoes(corpos: any[]): Promise<number> {
  let relidos = 0;
  for (let i = 0; i < corpos.length; i++) {
    const item = corpos[i];
    if (!precisaReler(item)) continue;
    try {
      const completo = await mlGet<any>(`/items/${encodeURIComponent(String(item.id))}?include_attributes=all`);
      if (completo && typeof completo === 'object') {
        corpos[i] = {
          ...item,
          variations: Array.isArray(completo.variations) ? completo.variations : item.variations,
          attributes: Array.isArray(completo.attributes) && completo.attributes.length ? completo.attributes : item.attributes,
          seller_custom_field: completo.seller_custom_field ?? item.seller_custom_field,
          pictures: Array.isArray(completo.pictures) && completo.pictures.length ? completo.pictures : item.pictures,
        };
        relidos++;
      }
    } catch (err) {
      logger.warn(`[VITRINE B2B] variacoes de ${item.id}: ${(err as Error).message}`);
    }
  }
  return relidos;
}

async function montar(): Promise<Resultado> {
  const ids = await idsAtivos(5000);
  const corpos = await lerItensEmLote(ids, CAMPOS);
  const relidos = await completarVariacoes(corpos);
  const entradas: AnuncioParaVitrine[] = [];
  const ligadas: AnuncioParaVitrine[] = [];
  let vinculos: Record<string, VinculoTiny> = {};
  try {
    vinculos = obterVinculos();
  } catch (err) {
    logger.warn(`[VITRINE B2B] vinculos do Tiny: ${(err as Error).message}`);
  }
  let semSku = 0;
  const semSkuItens: Resultado['semSkuItens'] = [];
  const porItem = new Map<string, string[]>();
  for (const item of corpos) {
    const categoria = await caminhoDaCategoria(texto(item?.category_id));
    const doItem = entradasDoAnuncio(item, categoria);
    if (!doItem.length) semSku++;
    entradas.push(...doItem);
    const doVinculo = entradasPorVinculo(item, categoria, vinculos);
    ligadas.push(...doVinculo);
    const id = texto(item?.id);
    if (id && !doItem.length && !doVinculo.length) semSkuItens.push({ itemId: id, titulo: texto(item?.title) ?? '', preco: precoDe(item?.price) });
    else if (id) porItem.set(id, [...doItem, ...doVinculo].map((e) => e.sku.toUpperCase()));
  }
  const itens = juntarComVinculos(entradas, ligadas);
  const ficaram = new Set(itens.map((i) => i.itemId));
  const repetidos = [...porItem.keys()].filter((id) => !ficaram.has(id)).length;
  const porVinculo = itens.filter((i) => i.origem === 'vinculo').length;
  logger.info(`[VITRINE B2B] ${relidos} anuncio(s) relidos para pegar o SKU das variacoes.`);
  logger.info(`[VITRINE B2B] ${corpos.length} anuncio(s) ativos, ${itens.length} SKU(s) (${porVinculo} pelo produto ligado no Tiny), ${semSku} anuncio(s) sem SKU.`);
  return { geradoEm: new Date().toISOString(), anuncios: corpos.length, semSku, porVinculo, semSkuItens, repetidos, itens };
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
