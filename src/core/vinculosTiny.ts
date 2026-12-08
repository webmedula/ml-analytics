import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import { getOrderRaw, getPackRaw, type LinhaDePedido } from '../ml/mlClient';
import { pedidosSozinhosDoAnuncio } from '../db/banco';
import {
  acharPedidoTinyPorNumero,
  ultimaBuscaPorNumero,
  buscarProdutoDetalhe,
  extrairComponentesDoKit,
  listarAnunciosTiny,
  type AnuncioTiny,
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
  /** pedido do Tiny que provou o vinculo (origem 'pedido') */
  pedidoTiny: string | null;
  verificadoEm: string;
  /** v91: quando o Tiny poe mais de um produto no pedido (kit desmontado), os produtos e quantidades por unidade vendida */
  componentes?: Array<{ id: string | null; sku: string | null; quantidade: number; custo: number | null }>;
  /** v90: de onde veio: tela de Anuncios do Tiny (API), planilha exportada dela, ou um pedido importado */
  origem?: 'anuncios' | 'planilha' | 'pedido';
}

interface ArquivoVinculos {
  /** v93: formato do arquivo */
  versao?: number;
  /** chave: anuncio (MLB...) ou anuncio#variacao */
  porItem: Record<string, VinculoTiny>;
  /** itemId -> ultima tentativa sem sucesso (nao repete no mesmo dia) */
  tentativas: Record<string, string>;
  atualizadoEm: string | null;
  /** v90: anuncios que o Tiny mostra como "Nao relacionado" (sem produto ligado) */
  naoRelacionados?: Record<string, { skuNoAnuncio: string | null; em: string; origem: 'anuncios' | 'planilha' }>;
  /** v94: produto do Tiny -> ultima vez que o custo foi procurado no detalhe (nao repete no mesmo dia) */
  custoConferido?: Record<string, string>;
  /** v91: por que o vinculo de um anuncio nao foi achado na ultima tentativa */
  motivos?: Record<string, string>;
  /** v90: ultima leitura da tela de Anuncios pela API */
  fonteAnuncios?: { ok: boolean; em: string; lidos: number; caminho: string | null; erro: string | null };
}

export interface StatusVinculos {
  vinculados: number;
  /** v90: quantos vieram da tela de Anuncios do Tiny (API ou planilha) e quantos dos pedidos */
  porOrigem: { anuncios: number; planilha: number; pedido: number };
  naoRelacionados: number;
  fonteAnuncios: ArquivoVinculos['fonteAnuncios'] | null;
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
      // v91: arquivo de antes da v91 (sem motivos): as tentativas falhas sao refeitas agora, com a leitura de kits.
      // v93/v98: vinculos aprendidos dos pedidos em versoes antigas (variacoes misturadas; quantidade ignorada) sao refeitos.
      const antigo = !(Number(d?.versao) >= 98);
      if (antigo && d?.porItem) for (const [k, v] of Object.entries<any>(d.porItem)) if ((v?.origem ?? 'pedido') === 'pedido') delete d.porItem[k];
      cache = { porItem: d?.porItem ?? {}, tentativas: d?.motivos && !antigo ? d?.tentativas ?? {} : {}, versao: 98, atualizadoEm: d?.atualizadoEm ?? null, naoRelacionados: d?.naoRelacionados ?? {}, fonteAnuncios: d?.fonteAnuncios, motivos: d?.motivos ?? {}, custoConferido: d?.custoConferido ?? {} };
      return cache;
    }
  } catch {
    // arquivo corrompido: recomeca do zero (os vinculos sao reaprendidos dos pedidos)
  }
  cache = { porItem: {}, tentativas: {}, atualizadoEm: null, versao: 98 };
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
  const porOrigem = { anuncios: 0, planilha: 0, pedido: 0 };
  for (const v of Object.values(d.porItem)) porOrigem[v.origem ?? 'pedido']++;
  return {
    vinculados: Object.keys(d.porItem).length, porOrigem, naoRelacionados: Object.keys(d.naoRelacionados ?? {}).length,
    fonteAnuncios: d.fonteAnuncios ?? null, rodando, atualizadoEm: d.atualizadoEm, ultimoErro,
  };
}

/** v91: motivo da ultima tentativa sem vinculo, por anuncio. */
export function obterMotivos(): Record<string, string> {
  return carregar().motivos ?? {};
}

/** v90: anuncios que o Tiny mostra como "Nao relacionado". */
export function obterNaoRelacionados(): Record<string, { skuNoAnuncio: string | null; em: string; origem: 'anuncios' | 'planilha' }> {
  return carregar().naoRelacionados ?? {};
}

/** v93: chave do que foi vendido: o anuncio, ou anuncio#variacao quando o anuncio tem variacoes. PURA. */
export function chaveUnidade(l: Pick<LinhaDePedido, 'itemId' | 'variationId'>): string {
  return l.variationId ? `${l.itemId}#${l.variationId}` : l.itemId;
}

/** v93: unidades vendidas por anuncio#variacao. PURA. */
export function unidadesPorVariacao(linhas: Array<Pick<LinhaDePedido, 'itemId' | 'variationId' | 'quantidade'>>): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of linhas) if (l.variationId) out.set(chaveUnidade(l), (out.get(chaveUnidade(l)) ?? 0) + (Number(l.quantidade ?? 0) || 0));
  return out;
}

/**
 * v93: vinculo que vale para o anuncio. Anuncio com variacoes (cada uma com o seu SKU/produto no Tiny): o custo e a
 * media das variacoes pesada pelas unidades vendidas de cada uma. Sem variacoes: o vinculo do anuncio. PURA.
 */
export function vinculoDoAnuncio(
  itemId: string,
  vinculos: Record<string, Pick<VinculoTiny, 'sku' | 'custo' | 'origem'>>,
  unidades: Map<string, number>,
  custoDe: (v: Pick<VinculoTiny, 'sku' | 'custo'>) => number | null,
): Pick<VinculoTiny, 'sku' | 'custo'> | undefined {
  const prefixo = itemId + '#';
  const variacoes = Object.keys(vinculos).filter((k) => k.startsWith(prefixo));
  if (!variacoes.length) return vinculos[itemId];
  let soma = 0, peso = 0, somaSimples = 0, n = 0;
  const skus = new Set<string>();
  for (const k of variacoes) {
    const v = vinculos[k];
    skus.add(String(v.sku ?? ''));
    const c = custoDe(v);
    if (c == null || !(c > 0)) continue;
    const u = unidades.get(k) ?? 0;
    soma += c * u; peso += u; somaSimples += c; n++;
  }
  const unico = skus.size === 1 ? (vinculos[variacoes[0]].sku ?? null) : null;
  if (!n) return { sku: vinculos[variacoes[0]].sku ?? null, custo: null };
  const custo = Math.round((peso > 0 ? soma / peso : somaSimples / n) * 100) / 100;
  // SKU comum a todas as variacoes: deixa a busca normal pelo SKU; senao, o custo medio vale direto.
  return unico ? { sku: unico, custo } : { sku: null, custo };
}

/**
 * Para cada anuncio, os numeros de pedido do ML (pedido e carrinho) em que ele foi o UNICO anuncio vendido,
 * do mais recente para o mais antigo. Pedido com dois anuncios nao serve: nao da para saber qual item do
 * Tiny e de qual anuncio. PURA.
 */
export function candidatosPorAnuncio(linhas: Array<Pick<LinhaDePedido, 'itemId' | 'orderId' | 'packId' | 'dataCriacao'>>, maxPorAnuncio = 5): Map<string, string[]> {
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

/**
 * v91: custo por unidade vendida no ML de um pedido do Tiny com varios produtos (kit que o Tiny desmonta no pedido).
 * null quando falta o custo de algum produto. PURA.
 */
export function custoDaComposicao(componentes: Array<{ quantidade: number; custo: number | null }>, unidadesNoMl: number): number | null {
  if (!componentes.length || !(unidadesNoMl > 0)) return null;
  let total = 0;
  for (const c of componentes) {
    if (c.custo == null || !(c.custo > 0)) return null;
    total += c.custo * c.quantidade;
  }
  return Math.round((total / unidadesNoMl) * 100) / 100;
}

/** v91: unidades do anuncio em cada pedido/carrinho do ML. PURA. */
export function unidadesPorPedido(linhas: Array<Pick<LinhaDePedido, 'itemId' | 'orderId' | 'packId' | 'quantidade'>>): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of linhas) {
    const q = Number(l.quantidade ?? 0) || 0;
    for (const k of [l.orderId, l.packId]) if (k) out.set(`${k}|${l.itemId}`, (out.get(`${k}|${l.itemId}`) ?? 0) + q);
  }
  return out;
}

/**
 * v94: custo de um produto pelo detalhe do Tiny. Kit (ex.: kitamor-2) costuma nao ter custo proprio no Tiny: o custo
 * e a soma dos produtos do kit x quantidade. null quando falta o custo de algum componente. PURA.
 */
export function custoDoDetalhe(detalhe: any, custoDoSku: (sku: string | null) => number | null): number | null {
  const proprio = normalizarProduto(detalhe).custo;
  if (proprio != null && proprio > 0) return proprio;
  const comps = extrairComponentesDoKit(detalhe);
  if (!comps.length) return null;
  let total = 0;
  for (const c of comps) {
    const cu = custoDoSku(c.sku);
    if (cu == null || !(cu > 0)) return null;
    total += cu * c.quantidade;
  }
  return Math.round(total * 100) / 100;
}

/** O pedido do Tiny so prova o vinculo quando tem UM produto. PURA. */
export function produtoUnico(produtos: ProdutoDoPedidoTiny[]): ProdutoDoPedidoTiny | null {
  return produtos.length === 1 ? produtos[0] : null;
}

/** Anuncios que precisam (re)descobrir o vinculo agora. PURA. */
export function pendentes(itemIds: string[], d: ArquivoVinculos, candidatos: Map<string, string[]>, agora = Date.now()): string[] {
  return itemIds.filter((id) => {
    if (!candidatos.get(id)?.length) return false;
    // v90: o que a tela de Anuncios do Tiny diz (vinculado ou "Nao relacionado") vale mais que o pedido
    if (d.naoRelacionados?.[id] || d.naoRelacionados?.[id.split('#')[0]]) return false;
    if (d.porItem[id]?.origem === 'anuncios' || d.porItem[id]?.origem === 'planilha') return false;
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
  opcoes: { dias?: number; maxPedidos?: number; skuConhecido?: (sku: string | null) => boolean; custoDoSku?: (sku: string | null) => number | null } = {},
): Promise<{ novos: number; conferidos: number; semPedidoNoTiny: number }> {
  const d = carregar();
  let chamadas = 0;
  d.motivos = d.motivos ?? {};
  // v93: cada variacao do anuncio e uma "unidade" propria (pode ser outro produto no Tiny)
  linhas = linhas.map((l) => ({ ...l, itemId: chaveUnidade(l) }));
  const ordem = new Map(itemIds.map((id, i) => [id, i]));
  const base = (k: string) => k.split('#')[0];
  itemIds = [...new Set(linhas.map((l) => l.itemId))]
    .filter((k) => ordem.has(base(k)))
    .sort((a, b) => (ordem.get(base(a)) ?? 0) - (ordem.get(base(b)) ?? 0));
  const candidatos = candidatosPorAnuncio(linhas);
  const unidades = unidadesPorPedido(linhas);
  // custo de um produto do Tiny: pelo SKU no cache, senao pelo detalhe (guardado para nao repetir)
  const custoPorId = new Map<string, number | null>();
  const custoDoProduto = async (pr: ProdutoDoPedidoTiny): Promise<number | null> => {
    const c = opcoes.custoDoSku ? opcoes.custoDoSku(pr.sku) : null;
    if (c != null) return c;
    if (!pr.id) return null;
    if (custoPorId.has(pr.id)) return custoPorId.get(pr.id) ?? null;
    let v: number | null = null;
    try { v = custoDoDetalhe(await buscarProdutoDetalhe(pr.id), opcoes.custoDoSku ?? (() => null)); chamadas++; await pausa(350); } catch { /* sem custo */ }
    custoPorId.set(pr.id, v);
    return v;
  };
  const fila = pendentes(itemIds, d, candidatos);
  const r = { novos: 0, conferidos: 0, semPedidoNoTiny: 0 };
  if (!fila.length) return r;

  const dias = opcoes.dias ?? 31;
  const agora = Date.now();
  const pedidos = await listarPedidosTiny(dataTiny(agora - dias * UM_DIA), dataTiny(agora + UM_DIA));
  const porNumero = new Map<string, string>();
  for (const p of pedidos) for (const n of p.numerosNoCanal) if (!porNumero.has(n)) porNumero.set(n, p.id);

  let interrompido = false;
  // v96: sem teto baixo: anuncios de pouca venda ficavam no fim da fila e nunca eram lidos (o 429 do Tiny ja para a rodada)
  const max = opcoes.maxPedidos ?? 2000;
  for (const itemId of fila) {
    if (chamadas >= max || interrompido) break;
    let achou: ProdutoDoPedidoTiny | null = null;
    let pedidoTiny: string | null = null;
    let composicao: { produtos: ProdutoDoPedidoTiny[]; unidadesMl: number } | null = null;
    const vistos: string[] = [];
    for (const chave of candidatos.get(itemId) ?? []) {
      const idTiny = porNumero.get(chave);
      if (!idTiny) { vistos.push(`pedido ${chave} do ML nao achado no Tiny`); continue; }
      chamadas++;
      let detalhe: any;
      try {
        detalhe = await lerPedidoTiny(idTiny);
      } catch (err: any) {
        // Limite de chamadas do Tiny: para aqui e guarda o que ja achou; a proxima rodada continua.
        if (err?.status === 429) { interrompido = true; break; }
        logger.warn(`[VINCULOS] pedido ${idTiny} no Tiny: ${err?.message || err}`);
        vistos.push(`erro ao ler o pedido ${idTiny} do Tiny`);
        continue;
      }
      const produtos = produtosDoPedido(detalhe);
      await pausa(350);
      const unico = produtoUnico(produtos);
      // v97: um produto so, mas em quantidade diferente das unidades vendidas no ML (ex.: "par" = 2 unidades do
      // produto no Tiny): o custo e o do produto x quantidade por venda, como um kit de um item.
      const unMl = unidades.get(`${chave}|${itemId}`) ?? 0;
      if (unico && unMl > 0 && Math.abs((unico.quantidade ?? 1) / unMl - 1) > 1e-9) {
        composicao = { produtos: [unico], unidadesMl: unMl }; pedidoTiny = idTiny; break;
      }
      if (unico) { achou = unico; pedidoTiny = idTiny; break; }
      // v91: varios produtos num pedido com um anuncio so = kit que o Tiny desmonta no pedido
      if (produtos.length > 1 && !composicao) { composicao = { produtos, unidadesMl: unidades.get(`${chave}|${itemId}`) ?? 0 }; pedidoTiny = idTiny; }
      if (!produtos.length) vistos.push(`pedido ${idTiny} do Tiny sem itens`);
      if (chamadas >= max) break;
    }
    if (interrompido) break;
    if (!achou && composicao && pedidoTiny) {
      const componentes = [];
      for (const pr of composicao.produtos) {
        const un = composicao.unidadesMl > 0 ? (pr.quantidade ?? 1) / composicao.unidadesMl : (pr.quantidade ?? 1);
        componentes.push({ id: pr.id, sku: pr.sku, quantidade: Math.round(un * 1000) / 1000, custo: await custoDoProduto(pr) });
      }
      const custo = custoDaComposicao(componentes, 1);
      const antes = d.porItem[itemId];
      if (antes) r.conferidos++; else r.novos++;
      d.porItem[itemId] = {
        itemId, produtoId: null, sku: null,
        descricao: componentes.map((c) => `${c.quantidade}x ${c.sku ?? c.id}`).join(' + '),
        custo, componentes, pedidoTiny, verificadoEm: new Date().toISOString(), origem: 'pedido',
      };
      delete d.tentativas[itemId];
      delete d.motivos[itemId];
      continue;
    }
    if (!achou || !pedidoTiny) {
      d.tentativas[itemId] = new Date().toISOString();
      d.motivos[itemId] = vistos.length ? vistos.join('; ') : 'nenhum pedido do ML com so este anuncio nos ultimos 30 dias';
      r.semPedidoNoTiny++;
      continue;
    }
    let custo: number | null = null;
    let sku = achou.sku;
    // v94: le o detalhe sempre que o SKU nao tem custo no cache (kit, produto sem SKU...), nao so quando o SKU e desconhecido
    const temCusto = opcoes.custoDoSku ? opcoes.custoDoSku(sku) != null : (opcoes.skuConhecido ? opcoes.skuConhecido(sku) : !!sku);
    if (!temCusto && achou.id) {
      try {
        const det = await buscarProdutoDetalhe(achou.id);
        custo = custoDoDetalhe(det, opcoes.custoDoSku ?? (() => null));
        sku = sku ?? normalizarProduto(det).sku;
        chamadas++;
        await pausa(350);
      } catch (err: any) {
        logger.warn(`[VINCULOS] detalhe do produto ${achou.id}: ${err?.message || err}`);
      }
    }
    const antes = d.porItem[itemId];
    if (antes) r.conferidos++; else r.novos++;
    d.porItem[itemId] = { itemId, produtoId: achou.id, sku, descricao: achou.descricao, custo, pedidoTiny, verificadoEm: new Date().toISOString(), origem: 'pedido' };
    delete d.motivos[itemId];
    delete d.tentativas[itemId];
    if ((r.novos + r.conferidos) % 25 === 0) salvar(d);
  }

  d.atualizadoEm = new Date().toISOString();
  salvar(d);
  logger.info(`[VINCULOS] ${r.novos} novo(s), ${r.conferidos} conferido(s), ${r.semPedidoNoTiny} sem pedido unico no Tiny; ${Object.keys(d.porItem).length} no total.`);
  return r;
}

/** v96: numeros (pedido e carrinho) das vendas recentes em que so este anuncio (qualquer variacao) foi vendido. PURA. */
export function vendasSozinhasRecentes(linhas: Array<Pick<LinhaDePedido, 'itemId' | 'orderId' | 'packId' | 'quantidade' | 'dataCriacao'>>, max = 4): Map<string, Array<{ orderId: string; quantidade: number }>> {
  const itens = new Map<string, Set<string>>();
  const qtd = new Map<string, number>();
  const data = new Map<string, number>();
  for (const l of linhas) {
    for (const k of [l.orderId, l.packId]) {
      if (!k) continue;
      const s = itens.get(k) ?? new Set<string>(); s.add(l.itemId); itens.set(k, s);
      qtd.set(k, (qtd.get(k) ?? 0) + (Number(l.quantidade ?? 0) || 0));
      data.set(k, Math.max(data.get(k) ?? 0, Date.parse(l.dataCriacao ?? '') || 0));
    }
  }
  const out = new Map<string, Array<{ orderId: string; quantidade: number }>>();
  for (const [k, s] of [...itens.entries()].sort((a, b) => (data.get(b[0]) ?? 0) - (data.get(a[0]) ?? 0))) {
    if (s.size !== 1) continue;
    const id = [...s][0];
    const l = out.get(id) ?? [];
    if (l.length < max) l.push({ orderId: k, quantidade: qtd.get(k) || 1 });
    out.set(id, l);
  }
  return out;
}

const ultimaBusca = () => ultimaBuscaPorNumero;

/**
 * v101: unidades do anuncio num carrinho do ML, se TODOS os itens dos pedidos do carrinho forem desse anuncio
 * (qualquer variacao). null quando o carrinho tem outro anuncio (o pedido do Tiny teria produtos misturados). PURA.
 */
export function unidadesSeSoEsteAnuncio(pedidos: any[], itemId: string): number | null {
  let q = 0;
  for (const o of pedidos) {
    const itens: any[] = Array.isArray(o?.order_items) ? o.order_items : [];
    if (!itens.length) return null;
    for (const it of itens) {
      if (String(it?.item?.id ?? '') !== itemId) return null;
      q += Number(it?.quantity ?? 0) || 0;
    }
  }
  return q > 0 ? q : null;
}

/** v101: carrinho (pack_id) de uma venda e quantas unidades do anuncio ele tem. null se nao tem carrinho ou e misturado. */
async function carrinhoDaVenda(orderId: string, itemId: string): Promise<{ packId: string; quantidade: number } | null> {
  const o = await getOrderRaw(orderId);
  const packId = o?.pack_id != null ? String(o.pack_id) : null;
  if (!packId || packId === orderId) return null;
  const pack = await getPackRaw(packId).catch(() => null);
  const ids: string[] = Array.isArray(pack?.orders) ? pack.orders.map((x: any) => String(x?.id ?? x)).filter(Boolean) : [orderId];
  const pedidos = [o];
  for (const id of ids) {
    if (id === orderId) continue;
    if (pedidos.length >= 4) return null;
    pedidos.push(await getOrderRaw(id));
  }
  const q = unidadesSeSoEsteAnuncio(pedidos, itemId);
  return q == null ? null : { packId, quantidade: q };
}

/**
 * v95: anuncios sem venda nos ultimos 30 dias: procura uma venda antiga (banco local, ate 12 meses) em que o anuncio
 * foi o unico item, acha o mesmo pedido no Tiny pelo numero e le o produto que o Tiny colocou nele.
 */
export async function completarPeloHistorico(
  itemIds: string[],
  custoDoSku: (sku: string | null) => number | null,
  max = 400,
  recentes: Map<string, Array<{ orderId: string; quantidade: number }>> = new Map(),
): Promise<number> {
  const d = carregar();
  d.motivos = d.motivos ?? {};
  let novos = 0, chamadas = 0;
  for (const itemId of itemIds) {
    if (chamadas >= max) break;
    if (d.porItem[itemId] || Object.keys(d.porItem).some((k) => k.startsWith(itemId + '#'))) continue;
    if (d.naoRelacionados?.[itemId]) continue;
    const chaveT = 'hist4:' + itemId; // v101: chave nova refaz hoje as tentativas (agora com carrinho e mais vendas)
    const t = d.tentativas[chaveT];
    if (t && Date.now() - Date.parse(t) < (recentes.has(itemId) ? UM_DIA : SETE_DIAS)) continue;
    let pedidos: Array<{ orderId: string; quantidade: number }> = [];
    // v96: primeiro as vendas recentes (pedido E carrinho do ML: o Tiny as vezes guarda o numero do carrinho), depois o banco
    pedidos = [...(recentes.get(itemId) ?? [])];
    try { pedidos.push(...pedidosSozinhosDoAnuncio(itemId, 8).filter((p) => !pedidos.some((x) => x.orderId === p.orderId))); } catch { /* banco indisponivel: so as recentes */ }
    if (!pedidos.length) { d.tentativas[chaveT] = new Date().toISOString(); d.motivos[itemId] = d.motivos[itemId] ?? 'sem venda registrada deste anuncio'; continue; }
    let feito = false;
    const tentou: string[] = [];
    for (const p of pedidos) {
      if (chamadas >= max) break;
      chamadas++;
      let idTiny: string | null = null;
      try { idTiny = await acharPedidoTinyPorNumero(p.orderId); } catch (err: any) { if (err?.status === 429) return novos; tentou.push(`${p.orderId}: erro ${err?.status ?? ''}`); }
      await pausa(300);
      if (!idTiny) {
        const u = ultimaBusca();
        let motivo = u?.numero === p.orderId ? (u.resultados ? u.resultados + ' pedido(s) no Tiny com outro numero (' + u.numeros.join(', ') + ')' : 'nao existe no Tiny') : 'nao achado';
        // v101: o Tiny guarda a venda de carrinho pelo numero do carrinho (pack_id), que o banco nao tem: pergunta ao ML.
        if (!p.orderId.startsWith('pack:') && chamadas < max) {
          chamadas++;
          let c: { packId: string; quantidade: number } | null = null;
          try { c = await carrinhoDaVenda(p.orderId, itemId); } catch { /* sem acesso ao pedido no ML */ }
          if (c && !pedidos.some((x) => x.orderId === c!.packId)) {
            try { idTiny = await acharPedidoTinyPorNumero(c.packId); } catch (err: any) { if (err?.status === 429) return novos; }
            await pausa(300);
            if (idTiny) p.quantidade = c.quantidade;
            else motivo += `; carrinho ${c.packId}: nao existe no Tiny`;
          }
        }
        if (!idTiny) { tentou.push(`${p.orderId}: ${motivo}`); continue; }
      }
      chamadas++;
      let produtos: ProdutoDoPedidoTiny[] = [];
      try { produtos = produtosDoPedido(await lerPedidoTiny(idTiny)); } catch (err: any) { if (err?.status === 429) return novos; tentou.push(`pedido ${idTiny} do Tiny: erro ao ler`); continue; }
      await pausa(300);
      if (!produtos.length) { tentou.push(`pedido ${idTiny} do Tiny sem produto nos itens`); continue; }
      const em = new Date().toISOString();
      if (produtos.length === 1 && Math.abs((produtos[0].quantidade ?? 1) / (p.quantidade || 1) - 1) < 1e-9) {
        const pr = produtos[0];
        let custo: number | null = null;
        if (custoDoSku(pr.sku) == null && pr.id) {
          try { custo = custoDoDetalhe(await buscarProdutoDetalhe(pr.id), custoDoSku); chamadas++; await pausa(300); } catch { /* segue */ }
        }
        d.porItem[itemId] = { itemId, produtoId: pr.id, sku: pr.sku, descricao: pr.descricao, custo, pedidoTiny: idTiny, verificadoEm: em, origem: 'pedido' };
      } else {
        const componentes = [];
        for (const pr of produtos) {
          let c = custoDoSku(pr.sku);
          if (c == null && pr.id) { try { c = custoDoDetalhe(await buscarProdutoDetalhe(pr.id), custoDoSku); chamadas++; await pausa(300); } catch { /* segue */ } }
          componentes.push({ id: pr.id, sku: pr.sku, quantidade: Math.round(((pr.quantidade ?? 1) / (p.quantidade || 1)) * 1000) / 1000, custo: c });
        }
        d.porItem[itemId] = {
          itemId, produtoId: null, sku: null, descricao: componentes.map((c) => `${c.quantidade}x ${c.sku ?? c.id}`).join(' + '),
          custo: custoDaComposicao(componentes, 1), componentes, pedidoTiny: idTiny, verificadoEm: em, origem: 'pedido',
        };
      }
      delete d.motivos[itemId];
      novos++; feito = true;
      break;
    }
    if (!feito) { d.tentativas[chaveT] = new Date().toISOString(); d.motivos[itemId] = 'vendas deste anuncio nao achadas no Tiny' + (tentou.length ? ': ' + tentou.join('; ') : ''); }
    if (novos && novos % 20 === 0) salvar(d);
  }
  if (chamadas) salvar(d);
  if (novos) logger.info(`[VINCULOS] ${novos} vinculo(s) achados em vendas antigas.`);
  return novos;
}

/** v94: completa o custo dos vinculos guardados sem custo (produto kit ou sem custo proprio). Devolve quantos achou. */
export async function completarCustos(custoDoSku: (sku: string | null) => number | null, max = 150): Promise<number> {
  const d = carregar();
  d.custoConferido = d.custoConferido ?? {};
  let achados = 0, chamadas = 0;
  for (const v of Object.values(d.porItem)) {
    if (chamadas >= max) break;
    if (!v.produtoId || v.componentes?.length) continue;
    if (v.custo != null && v.custo > 0) continue;
    if (custoDoSku(v.sku) != null) continue;
    const ultima = d.custoConferido[v.produtoId];
    if (ultima && Date.now() - Date.parse(ultima) < UM_DIA) continue;
    chamadas++;
    try {
      const det = await buscarProdutoDetalhe(v.produtoId);
      const c = custoDoDetalhe(det, custoDoSku);
      d.custoConferido[v.produtoId] = new Date().toISOString();
      if (c != null) { v.custo = c; achados++; }
    } catch (err: any) {
      if (err?.status === 429) break;
    }
    await pausa(350);
  }
  if (chamadas) salvar(d);
  if (achados) logger.info(`[VINCULOS] custo calculado pelo detalhe/kit do Tiny em ${achados} vinculo(s).`);
  return achados;
}

/**
 * Roda em segundo plano (a primeira vez le um pedido do Tiny por anuncio e pode levar alguns minutos).
 * No maximo uma rodada a cada 6 h, a nao ser que `forcar`. `aoTerminar` recebe true quando algo mudou.
 */
export function agendarVinculos(
  linhas: LinhaDePedido[],
  itemIds: string[],
  aoTerminar: (mudou: boolean) => void | Promise<void>,
  opcoes: { forcar?: boolean; skuConhecido?: (sku: string | null) => boolean; custoDoSku?: (sku: string | null) => number | null; todos?: string[] } = {},
): boolean {
  if (rodando) return false;
  if (!opcoes.forcar && Date.now() - ultimaRodada < SEIS_HORAS) return false;
  rodando = true;
  ultimaRodada = Date.now();
  void (async () => {
    let mudou = false;
    try {
      // v90: primeiro a tela de Anuncios do Tiny (fonte principal); os pedidos so completam o que faltar
      const a = await atualizarPelosAnuncios({ skuConhecido: opcoes.skuConhecido, custoDoSku: opcoes.custoDoSku });
      // v94: vinculos ja guardados cujo produto nao tem custo no cache (kits): calcula pelo detalhe/componentes
      const k = await completarCustos(opcoes.custoDoSku ?? (() => null));
      const r = await atualizarVinculos(linhas, itemIds, { skuConhecido: opcoes.skuConhecido, custoDoSku: opcoes.custoDoSku });
      // v95: quem nao vendeu nos 30 dias: procura em vendas antigas
      const h = opcoes.todos?.length ? await completarPeloHistorico(opcoes.todos, opcoes.custoDoSku ?? (() => null), 400, vendasSozinhasRecentes(linhas)) : 0;
      mudou = a.mudou || k > 0 || h > 0 || r.novos + r.conferidos > 0;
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

/**
 * v90: aplica uma lista de anuncios do Tiny (da API ou da planilha) aos vinculos. Substitui os vinculos e os
 * "Nao relacionado" que vieram dessa mesma origem; nao mexe nos de outra origem. PURA (devolve o arquivo novo).
 */
export function aplicarAnuncios(
  d: ArquivoVinculos,
  anuncios: Array<{ itemId: string; skuNoAnuncio: string | null; produto: { id: string | null; sku: string | null; descricao: string | null } | null; custo?: number | null }>,
  origem: 'anuncios' | 'planilha',
  agora = new Date(),
): { arquivo: ArquivoVinculos; vinculados: number; naoRelacionados: number } {
  const em = agora.toISOString();
  const porItem: Record<string, VinculoTiny> = {};
  const nao: NonNullable<ArquivoVinculos['naoRelacionados']> = {};
  // mantem o que veio de outra origem
  for (const [k, v] of Object.entries(d.porItem)) if ((v.origem ?? 'pedido') !== origem) porItem[k] = v;
  for (const [k, v] of Object.entries(d.naoRelacionados ?? {})) if (v.origem !== origem) nao[k] = v;
  let vinculados = 0, naoRel = 0;
  for (const a of anuncios) {
    const id = a.itemId.trim().toUpperCase();
    if (a.produto && (a.produto.id || a.produto.sku)) {
      porItem[id] = { itemId: id, produtoId: a.produto.id, sku: a.produto.sku, descricao: a.produto.descricao, custo: a.custo ?? null, pedidoTiny: null, verificadoEm: em, origem };
      delete nao[id];
      vinculados++;
    } else {
      nao[id] = { skuNoAnuncio: a.skuNoAnuncio, em, origem };
      if (porItem[id] && porItem[id].origem === 'pedido') delete porItem[id];
      naoRel++;
    }
  }
  return { arquivo: { ...d, porItem, naoRelacionados: nao, atualizadoEm: em }, vinculados, naoRelacionados: naoRel };
}

/** v90: le a tela de Anuncios do Tiny pela API e grava os vinculos. Falha da API so fica registrada. */
export async function atualizarPelosAnuncios(opcoes: { skuConhecido?: (sku: string | null) => boolean; custoDoSku?: (sku: string | null) => number | null } = {}): Promise<{ ok: boolean; mudou: boolean }> {
  const d = carregar();
  let lidos: Awaited<ReturnType<typeof listarAnunciosTiny>>;
  try {
    lidos = await listarAnunciosTiny();
  } catch (err: any) {
    d.fonteAnuncios = { ok: false, em: new Date().toISOString(), lidos: 0, caminho: null, erro: `${err?.status ? err.status + ' ' : ''}${err?.message || err}` };
    salvar(d);
    logger.warn('[VINCULOS] A API de anuncios do Tiny nao respondeu; seguindo pelos pedidos:', d.fonteAnuncios.erro);
    return { ok: false, mudou: false };
  }
  if (!lidos.anuncios.length) {
    d.fonteAnuncios = { ok: false, em: new Date().toISOString(), lidos: lidos.brutos, caminho: lidos.caminho, erro: lidos.brutos ? 'a resposta veio num formato que o sistema nao reconheceu (veja /debug/tiny-anuncios)' : 'a API devolveu zero anuncios' };
    salvar(d);
    return { ok: false, mudou: false };
  }
  // Produto sem SKU (ou com SKU fora do cache de custos): le o custo no detalhe, no maximo 150 por rodada.
  const comCusto = [] as Array<AnuncioTiny & { custo: number | null }>;
  let detalhes = 0;
  const custoPorProduto = new Map<string, number | null>();
  for (const a of lidos.anuncios) {
    let custo: number | null = null;
    const conhecido = opcoes.custoDoSku ? opcoes.custoDoSku(a.produto?.sku ?? null) != null : opcoes.skuConhecido ? opcoes.skuConhecido(a.produto?.sku ?? null) : !!a.produto?.sku;
    if (a.produto?.id && !conhecido) {
      if (custoPorProduto.has(a.produto.id)) custo = custoPorProduto.get(a.produto.id) ?? null;
      else if (detalhes < 150) {
        try {
          const det = await buscarProdutoDetalhe(a.produto.id);
          const p = normalizarProduto(det);
          custo = custoDoDetalhe(det, opcoes.custoDoSku ?? (() => null));
          if (!a.produto.sku && p.sku) a.produto.sku = p.sku;
        } catch { /* sem custo do detalhe: segue pelo SKU */ }
        custoPorProduto.set(a.produto.id, custo);
        detalhes++;
        await pausa(300);
      }
    }
    comCusto.push({ ...a, custo });
  }
  const r = aplicarAnuncios(d, comCusto, 'anuncios');
  r.arquivo.fonteAnuncios = { ok: true, em: new Date().toISOString(), lidos: lidos.anuncios.length, caminho: lidos.caminho, erro: null };
  cache = r.arquivo;
  salvar(r.arquivo);
  logger.info(`[VINCULOS] tela de Anuncios do Tiny: ${r.vinculados} vinculado(s), ${r.naoRelacionados} nao relacionado(s).`);
  return { ok: true, mudou: true };
}

/**
 * v90: le a planilha exportada da tela de Anuncios do Tiny (CSV, com ; ou , ou tab). Precisa das colunas
 * "Identificador" e "SKU (produto)"; "SKU" (do anuncio) e opcional. PURA.
 */
export function lerPlanilhaAnuncios(texto: string): { anuncios: Array<{ itemId: string; skuNoAnuncio: string | null; produto: { id: null; sku: string | null; descricao: null } | null }>; erro: string | null } {
  const linhas = texto.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  if (linhas.length < 2) return { anuncios: [], erro: 'A planilha está vazia.' };
  const sep = [';', '\t', ','].map((c) => ({ c, n: linhas[0].split(c).length })).sort((a, b) => b.n - a.n)[0].c;
  const cel = (l: string): string[] => {
    const out: string[] = []; let atual = ''; let aspas = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (ch === '"') { if (aspas && l[i + 1] === '"') { atual += '"'; i++; } else aspas = !aspas; }
      else if (ch === sep && !aspas) { out.push(atual); atual = ''; }
      else atual += ch;
    }
    out.push(atual);
    return out.map((c) => c.trim());
  };
  const norm = (h: string) => h.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
  const cab = cel(linhas[0]).map(norm);
  const iId = cab.findIndex((h) => h === 'identificador' || h === 'idanuncio' || h === 'codigoanuncio' || h === 'anuncio');
  const iProd = cab.findIndex((h) => h === 'skuproduto' || h === 'codigoproduto' || h === 'produtorelacionado' || h === 'skudoproduto');
  const iSku = cab.findIndex((h) => h === 'sku' || h === 'skuanuncio');
  if (iId < 0 || iProd < 0) return { anuncios: [], erro: 'Não achei as colunas "Identificador" e "SKU (produto)" na primeira linha.' };
  const anuncios = [];
  for (const l of linhas.slice(1)) {
    const c = cel(l);
    const itemId = (c[iId] ?? '').toUpperCase();
    if (!/^[A-Z]{3}\d+$/.test(itemId)) continue;
    const prod = (c[iProd] ?? '').trim();
    // "Produto relacionado sem SKU": tem vinculo, mas a planilha nao diz qual produto; nao entra (a API ou o pedido resolvem).
    if (/sem sku/i.test(prod)) continue;
    const semVinculo = !prod || /^n[aã]o relacionado$/i.test(prod);
    anuncios.push({ itemId, skuNoAnuncio: iSku >= 0 ? c[iSku] || null : null, produto: semVinculo ? null : { id: null, sku: prod, descricao: null } });
  }
  if (!anuncios.length) return { anuncios: [], erro: 'Nenhuma linha com código de anúncio (MLB...).' };
  return { anuncios, erro: null };
}

/** v90: grava os vinculos lidos da planilha. */
export function importarPlanilhaAnuncios(texto: string): { vinculados: number; naoRelacionados: number } {
  const { anuncios, erro } = lerPlanilhaAnuncios(texto);
  if (erro) throw new Error(erro);
  const r = aplicarAnuncios(carregar(), anuncios, 'planilha');
  cache = r.arquivo;
  salvar(r.arquivo);
  logger.info(`[VINCULOS] planilha: ${r.vinculados} vinculado(s), ${r.naoRelacionados} nao relacionado(s).`);
  return { vinculados: r.vinculados, naoRelacionados: r.naoRelacionados };
}

/** So para testes. */
export function _definirVinculos(d: ArquivoVinculos | null): void {
  cache = d;
}
