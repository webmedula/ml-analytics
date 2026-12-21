import { config } from '../config';
import { logger } from '../logger';
import { ensureValidTinyToken } from './tinyOauthClient';

/**
 * Leitura de produtos no Tiny (API v3). SOMENTE LEITURA — este servico nao escreve no seu ERP.
 *
 * O que interessa daqui e o custo por SKU: e ele que transforma "liquido" em MARGEM, e margem e o
 * unico numero que responde se um patrocinio compensa.
 */

export class TinyApiError extends Error {
  status: number;
  corpo: unknown;
  constructor(status: number, message: string, corpo?: unknown) {
    super(message);
    this.name = 'TinyApiError';
    this.status = status;
    this.corpo = corpo;
  }
}

async function tinyRequest<T>(caminho: string): Promise<T> {
  const token = await ensureValidTinyToken();
  const res = await fetch(`${config.tinyApiBaseUrl}${caminho}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });

  const texto = await res.text();
  let dados: any;
  try {
    dados = texto ? JSON.parse(texto) : undefined;
  } catch {
    dados = { raw: texto.slice(0, 500) };
  }

  if (!res.ok) {
    throw new TinyApiError(res.status, dados?.mensagem || dados?.message || `Erro HTTP ${res.status}`, dados);
  }
  return dados as T;
}

export interface ProdutoTiny {
  id?: number | string;
  sku?: string | null;
  descricao?: string | null;
  precoCusto?: number | null;
  precoCustoMedio?: number | null;
  situacao?: string | null;
}

/** O Tiny ja mudou o formato da lista mais de uma vez: aceita as formas conhecidas. */
export function extrairProdutos(resposta: any): any[] {
  if (Array.isArray(resposta)) return resposta;
  for (const chave of ['itens', 'produtos', 'data', 'results', 'retorno']) {
    const v = resposta?.[chave];
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.itens)) return v.itens;
  }
  return [];
}

/**
 * Normaliza um produto do Tiny, tolerando variacao de nomes entre versoes.
 * `custo` fica null quando nao ha valor utilizavel — melhor ausente que zero fingindo ser custo.
 */
export interface ProdutoNormalizado {
  /** v51: id do produto no Tiny (para ler estoque e estrutura de kit). */
  id?: string | null;
  sku: string | null;
  descricao: string | null;
  /** Custo usado na margem: preco de custo; se vazio, custo medio. */
  custo: number | null;
  /** v50: os dois campos do Tiny separados, pro diagnostico comparar. */
  custoPreco?: number | null;
  custoMedio?: number | null;
  /** v50: tipo do produto no Tiny (S simples, K kit, V com variacoes, F fabricado, M materia-prima), quando vier. */
  tipo?: string | null;
  /** v51: situacao no Tiny (A ativo, I inativo, E excluido), quando vier. */
  situacao?: string | null;
}

/** Numero positivo ou null (aceita "15,90"). */
function positivo(c: unknown): number | null {
  const n = typeof c === 'string' ? Number(c.replace(',', '.')) : Number(c);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

export function normalizarProduto(bruto: any): ProdutoNormalizado {
  const p = bruto?.produto ?? bruto ?? {};
  const sku = p.sku ?? p.codigo ?? null;

  // O custo vem ANINHADO em `precos` na v3 (`precos.precoCusto`). Procurar so na raiz devolvia
  // undefined e virava "sem custo" — bug que sobreviveria calado ate alguem confiar na margem.
  const precos = p.precos ?? {};
  const candidatos = [
    // v120: so o PRECO DE CUSTO (o custo atualizado que ele digita no Tiny). O custo medio nao entra mais na margem
    // (decisao do dono, 2026-12-21, desfaz a v105); ele continua lido so para a lista de diferencas.
    p.precoCusto, p.preco_custo, p.custo, precos.precoCusto, precos.preco_custo, precos.custo,
  ];
  let custo: number | null = null;
  for (const c of candidatos) {
    const n = typeof c === 'string' ? Number(c.replace(',', '.')) : Number(c);
    if (Number.isFinite(n) && n > 0) {
      custo = Math.round(n * 100) / 100;
      break;
    }
  }

  const custoPreco = [p.precoCusto, p.preco_custo, precos.precoCusto, precos.preco_custo].map(positivo).find((v) => v != null) ?? null;
  const custoMedio = [p.precoCustoMedio, p.preco_custo_medio, precos.precoCustoMedio, precos.preco_custo_medio].map(positivo).find((v) => v != null) ?? null;
  const tipo = typeof p.tipo === 'string' && p.tipo.trim() ? p.tipo.trim().toUpperCase() : null;

  const id = p.id ?? p.idProduto ?? null;
  const situacao = typeof p.situacao === 'string' && p.situacao.trim() ? p.situacao.trim().toUpperCase() : null;

  return {
    id: id != null && String(id).trim() ? String(id).trim() : null,
    sku: sku ? String(sku).trim() : null,
    descricao: p.descricao ?? p.nome ?? null,
    custo,
    custoPreco,
    custoMedio,
    tipo,
    situacao,
  };
}

/** Lista produtos paginando. `limite` protege contra catalogo gigante numa primeira execucao. */
export async function listarProdutos(limite = 1000): Promise<ProdutoNormalizado[]> {
  const out: ProdutoNormalizado[] = [];
  const tamanhoPagina = 100;
  let offset = 0;

  for (;;) {
    const resposta = await tinyRequest<any>(`/produtos?limit=${tamanhoPagina}&offset=${offset}`);
    const itens = extrairProdutos(resposta);
    if (itens.length === 0) break;

    for (const item of itens) out.push(normalizarProduto(item));

    offset += tamanhoPagina;
    if (out.length >= limite || itens.length < tamanhoPagina) break;
    await new Promise((r) => setTimeout(r, 250)); // gentil com o ERP
  }

  logger.info(`[TINY] ${out.length} produto(s) lidos; ${out.filter((p) => p.custo != null).length} com custo preenchido.`);
  return out.slice(0, limite);
}

/**
 * Quantos produtos o Tiny DIZ que existem, contra quantos eu li.
 *
 * Se a varredura parou antes do total, "SKU nao existe no Tiny" nao significa divergencia de
 * cadastro — significa que eu nao cheguei nele. Sao conclusoes opostas e so este numero separa.
 */
export async function lerPaginacao(): Promise<any> {
  const r = await tinyRequest<any>('/produtos?limit=1&offset=0');
  return r?.paginacao ?? null;
}

/**
 * Procura UM sku direto no Tiny, tentando os nomes de parametro que a API pode aceitar.
 *
 * Existe porque a varredura pode nao ter alcancado o produto (paginacao, filtro implicito de
 * situacao). Perguntar pelo codigo exato responde a pergunta certa: o produto existe no ERP, sim
 * ou nao? Sem isso eu mandaria o usuario procurar divergencia de cadastro que talvez nem exista.
 */
export async function procurarSkuNoTiny(sku: string): Promise<{
  sku: string;
  encontrado: boolean;
  encontradoPor: string | null;
  custo: number | null;
  situacao?: string | null;
  descricao?: string | null;
  /** v122: id do produto no Tiny */
  id?: string | null;
  tentativas: Array<{ parametro: string; resultado: string }>;
}> {
  const alvo = sku.trim().toUpperCase();
  const tentativas: Array<{ parametro: string; resultado: string }> = [];

  for (const parametro of ['codigo', 'pesquisa', 'nome']) {
    try {
      const r = await tinyRequest<any>(`/produtos?${parametro}=${encodeURIComponent(sku)}&limit=10&offset=0`);
      const itens = extrairProdutos(r);
      const casou = itens.find((i) => {
        const p = i?.produto ?? i ?? {};
        return String(p.sku ?? p.codigo ?? '').trim().toUpperCase() === alvo;
      });

      if (casou) {
        const p = casou?.produto ?? casou ?? {};
        tentativas.push({ parametro, resultado: 'encontrou' });
        return {
          sku,
          encontrado: true,
          encontradoPor: parametro,
          custo: normalizarProduto(casou).custo,
          situacao: p.situacao ?? null,
          descricao: p.descricao ?? null,
          id: normalizarProduto(casou).id,
          tentativas,
        };
      }
      tentativas.push({ parametro, resultado: `${itens.length} resultado(s), nenhum com o codigo exato` });
    } catch (err: any) {
      // Parametro nao aceito devolve erro: e informacao, nao falha. Segue pro proximo.
      tentativas.push({ parametro, resultado: `erro: ${err?.message || err}` });
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  return { sku, encontrado: false, encontradoPor: null, custo: null, tentativas };
}

/** v51: estoque de um produto (todos os depositos somados). null quando o Tiny nao traz numero. */
export interface EstoqueTiny {
  saldo: number;
  reservado: number;
  disponivel: number;
}

/** Le o estoque do formato do Tiny v3 (`/estoque/{id}`), tolerando nomes alternativos. */
export function normalizarEstoque(bruto: any): EstoqueTiny | null {
  const e = bruto?.estoque ?? bruto?.produto ?? bruto ?? {};
  const n = (v: unknown): number | null => {
    const x = typeof v === 'string' ? Number(v.replace(',', '.')) : Number(v);
    return v != null && v !== '' && Number.isFinite(x) ? x : null;
  };
  let saldo = n(e.saldo) ?? n(e.saldoFisico) ?? n(e.quantidade);
  if (saldo == null && Array.isArray(e.depositos)) {
    const ds = e.depositos.filter((d: any) => d && d.desconsiderar !== true && d.desconsiderar !== 'S');
    if (ds.length) saldo = ds.reduce((a: number, d: any) => a + (n(d.saldo) ?? 0), 0);
  }
  if (saldo == null) return null;
  const reservado = n(e.reservado) ?? 0;
  const disponivel = n(e.disponivel) ?? saldo - reservado;
  return { saldo, reservado, disponivel };
}

export async function lerEstoque(id: string | number): Promise<EstoqueTiny | null> {
  return normalizarEstoque(await tinyRequest<any>(`/estoque/${encodeURIComponent(String(id))}`));
}

/** v51: componentes de um kit (sku + quantidade por kit), lidos do detalhe do produto. Vazio se nao achar. */
export function extrairComponentesDoKit(detalhe: any): Array<{ sku: string; quantidade: number }> {
  const p = detalhe?.produto ?? detalhe ?? {};
  const lista = [p.kit, p.itensKit, p.estrutura, p.composicao, p.componentes].find((v) => Array.isArray(v)) as any[] | undefined;
  if (!lista) return [];
  const out: Array<{ sku: string; quantidade: number }> = [];
  for (const it of lista) {
    const c = it?.produto ?? it?.item ?? it ?? {};
    const sku = String(c.sku ?? c.codigo ?? it?.sku ?? it?.codigo ?? '').trim();
    const q = Number(String(it?.quantidade ?? c.quantidade ?? 1).replace(',', '.'));
    if (sku && Number.isFinite(q) && q > 0) out.push({ sku, quantidade: q });
  }
  return out;
}

/** Detalhe de um produto. A LISTA do Tiny e resumida; o custo pode existir so aqui. */
export async function buscarProdutoDetalhe(id: string | number): Promise<any> {
  return tinyRequest<any>(`/produtos/${encodeURIComponent(String(id))}`);
}

/**
 * Varre um objeto inteiro atras de QUALQUER campo cujo nome fale em custo, e devolve onde achou.
 *
 * Feito assim de proposito: eu nao sei o nome exato que o Tiny usa no detalhe, e chutar nome de
 * campo foi justamente o que produziu o veredicto duvidoso da lista. Procurar por padrao no nome
 * mostra o que existe de verdade, inclusive campos aninhados que eu nao teria adivinhado.
 */
export function procurarCamposDeCusto(raiz: any, prefixo = '', achados: Array<{ campo: string; valor: unknown }> = []): Array<{ campo: string; valor: unknown }> {
  if (!raiz || typeof raiz !== 'object' || achados.length >= 40) return achados;

  for (const [chave, valor] of Object.entries(raiz)) {
    const caminho = prefixo ? `${prefixo}.${chave}` : chave;
    if (/cust/i.test(chave) && (typeof valor === 'number' || typeof valor === 'string')) {
      achados.push({ campo: caminho, valor });
    } else if (valor && typeof valor === 'object') {
      // Array grande (ex.: variacoes) so entra nos primeiros itens: o objetivo e amostrar, nao listar.
      const filhos = Array.isArray(valor) ? valor.slice(0, 3) : [valor];
      for (const filho of filhos) procurarCamposDeCusto(filho, caminho, achados);
    }
  }
  return achados;
}

/**
 * DIAGNOSTICO: antes de construir a margem, confirma que existe custo pra construir em cima.
 *
 * Olha a lista E o detalhe de alguns produtos. A distincao importa muito: se o custo so aparece no
 * detalhe, o problema e meu (endpoint errado) e a Fase 2 muda de desenho — uma chamada por SKU, com
 * cache. Se nem o detalhe tem custo, ai sim e cadastro, e nao ha o que programar.
 */
export async function diagnosticarTiny(): Promise<any> {
  const resposta = await tinyRequest<any>('/produtos?limit=20&offset=0');
  const itens = extrairProdutos(resposta);
  const normalizados = itens.map(normalizarProduto);

  const comSku = normalizados.filter((p) => p.sku).length;
  const comCustoNaLista = normalizados.filter((p) => p.custo != null).length;

  // Detalhe de ate 3 produtos da amostra.
  const detalhes: Array<{ id: unknown; sku: string | null; camposDeCusto: Array<{ campo: string; valor: unknown }>; erro?: string }> = [];
  let comCustoNoDetalhe = 0;
  let detalheCru: any = null;

  for (const item of itens.slice(0, 3)) {
    const p = item?.produto ?? item ?? {};
    const id = p.id ?? p.idProduto ?? null;
    if (id == null) continue;
    try {
      const detalhe = await buscarProdutoDetalhe(id);
      const corpo = detalhe?.produto ?? detalhe ?? {};
      if (detalheCru == null) detalheCru = corpo;
      const campos = procurarCamposDeCusto(corpo);
      const temValor = campos.some(({ valor }) => {
        const n = typeof valor === 'string' ? Number(valor.replace(',', '.')) : Number(valor);
        return Number.isFinite(n) && n > 0;
      });
      if (temValor) comCustoNoDetalhe++;
      detalhes.push({ id, sku: p.sku ?? null, camposDeCusto: campos });
    } catch (err: any) {
      detalhes.push({ id, sku: p.sku ?? null, camposDeCusto: [], erro: err?.message || String(err) });
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  let veredicto: string;
  if (itens.length === 0) {
    veredicto = 'A API respondeu, mas nao reconheci nenhum produto no formato da resposta. Veja `amostraCrua` pra ajustar a leitura.';
  } else if (comCustoNaLista > 0) {
    veredicto = `${comCustoNaLista} de ${itens.length} produtos ja trazem custo na propria lista. Da pra construir a margem lendo so a lista.`;
  } else if (comCustoNoDetalhe > 0) {
    veredicto =
      `A lista vem sem custo, mas ${comCustoNoDetalhe} de ${detalhes.length} produtos TEM custo no detalhe. ` +
      'O custo existe no cadastro; o que estava errado era eu ler so a lista. Veja `detalhes[].camposDeCusto` pro nome do campo.';
  } else if (detalhes.length === 0) {
    veredicto = 'Nao consegui identificar o id dos produtos pra consultar o detalhe. Veja `amostraCrua`.';
  } else {
    veredicto =
      'Nem a lista nem o detalhe trazem custo em nenhum campo. O custo nao esta cadastrado no Tiny — ' +
      'nao ha margem a calcular ate isso mudar.';
  }

  return {
    veredicto,
    chavesDoTopo: resposta && typeof resposta === 'object' ? Object.keys(resposta) : null,
    produtosNaAmostra: itens.length,
    comSku,
    comCustoNaLista,
    comCustoNoDetalhe,
    exemplos: normalizados.slice(0, 5),
    detalhes,
    amostraCrua: itens.slice(0, 1),
    detalheCru,
  };
}

// ---------- v66: pedidos (para descobrir o produto vinculado a cada anuncio) ----------

/** Pedido do Tiny na listagem: so o que serve para casar com o pedido do ML. */
export interface PedidoTinyResumo {
  id: string;
  /** numero do pedido no canal (ML: id do pedido ou do carrinho) */
  numerosNoCanal: string[];
  data: string | null;
}

/** Normaliza um pedido da listagem, tolerando os nomes que a v3 usa. PURA. */
export function normalizarPedidoResumo(bruto: any): PedidoTinyResumo | null {
  const p = bruto?.pedido ?? bruto ?? {};
  if (p.id == null) return null;
  const e = p.ecommerce ?? {};
  const numeros = [e.numeroPedidoEcommerce, e.numeroPedidoCanalVenda, p.numeroPedidoEcommerce, p.numeroPedidoCanalVenda]
    .map((v) => (v == null ? '' : String(v).trim()))
    .filter((v) => v.length > 0);
  return { id: String(p.id), numerosNoCanal: [...new Set(numeros)], data: p.dataCriacao ?? p.data ?? null };
}

/** v95: pedido do Tiny pelo numero do pedido no canal (ML). null quando nao existe. */
export async function acharPedidoTinyPorNumero(numero: string): Promise<string | null> {
  const r = await tinyRequest<any>(`/pedidos?numeroPedidoEcommerce=${encodeURIComponent(numero)}&limit=5&offset=0`);
  const itens: any[] = Array.isArray(r?.itens) ? r.itens : Array.isArray(r) ? r : [];
  for (const i of itens) {
    const n = normalizarPedidoResumo(i);
    if (n && n.numerosNoCanal.includes(numero)) return n.id;
  }
  // v99: o Tiny as vezes guarda o numero com prefixo/sufixo (ex.: carrinho, "-1"); com UM resultado so, ele e o pedido.
  if (itens.length === 1) {
    const n = normalizarPedidoResumo(itens[0]);
    if (n && n.numerosNoCanal.some((x) => x.includes(numero) || numero.includes(x))) return n.id;
  }
  ultimaBuscaPorNumero = { numero, resultados: itens.length, numeros: itens.map((i) => normalizarPedidoResumo(i)?.numerosNoCanal ?? []).flat().slice(0, 5) };
  return null;
}

/** v99: o que a ultima busca sem sucesso devolveu (para o motivo na aba Custos). */
export let ultimaBuscaPorNumero: { numero: string; resultados: number; numeros: string[] } | null = null;

/** Lista pedidos do Tiny entre duas datas (AAAA-MM-DD), paginando ate `limite`. */
export async function listarPedidosTiny(dataInicial: string, dataFinal: string, limite = 5000): Promise<PedidoTinyResumo[]> {
  const out: PedidoTinyResumo[] = [];
  const tamanho = 100;
  let offset = 0;
  for (;;) {
    const r = await tinyRequest<any>(`/pedidos?dataInicial=${dataInicial}&dataFinal=${dataFinal}&limit=${tamanho}&offset=${offset}`);
    const itens: any[] = Array.isArray(r?.itens) ? r.itens : Array.isArray(r) ? r : [];
    for (const i of itens) { const n = normalizarPedidoResumo(i); if (n) out.push(n); }
    offset += tamanho;
    const total = Number(r?.paginacao?.total);
    if (itens.length < tamanho || out.length >= limite || (Number.isFinite(total) && offset >= total)) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  return out.slice(0, limite);
}

/** Produto de um item do pedido no Tiny. */
export interface ProdutoDoPedidoTiny { id: string | null; sku: string | null; descricao: string | null; /** v91: soma das quantidades no pedido */ quantidade?: number }

/** Produtos distintos dos itens de um pedido do Tiny (detalhe). PURA. */
export function produtosDoPedido(detalhe: any): ProdutoDoPedidoTiny[] {
  const p = detalhe?.pedido ?? detalhe ?? {};
  const itens: any[] = Array.isArray(p.itens) ? p.itens : [];
  const vistos = new Map<string, ProdutoDoPedidoTiny>();
  for (const it of itens) {
    const prod = it?.produto ?? it?.item ?? it ?? {};
    const id = prod.id != null && String(prod.id).trim() ? String(prod.id).trim() : null;
    const skuBruto = prod.sku ?? prod.codigo ?? null;
    const sku = skuBruto != null && String(skuBruto).trim() ? String(skuBruto).trim() : null;
    const chave = id ?? (sku ? 'sku:' + sku.toUpperCase() : null);
    if (!chave) continue;
    const q = Number(String(it?.quantidade ?? 1).replace(',', '.'));
    const qtd = Number.isFinite(q) && q > 0 ? q : 1;
    const ja = vistos.get(chave);
    if (ja) { ja.quantidade = (ja.quantidade ?? 0) + qtd; continue; }
    vistos.set(chave, { id, sku, descricao: prod.descricao ?? null, quantidade: qtd });
  }
  return [...vistos.values()];
}

/** Detalhe de um pedido do Tiny (traz os itens com o produto do Tiny). */
export async function lerPedidoTiny(id: string | number): Promise<any> {
  return tinyRequest<any>(`/pedidos/${encodeURIComponent(String(id))}`);
}

// ---------- v90: anuncios do Tiny (tela Cadastros > Anuncios: anuncio do canal -> produto do Tiny) ----------

/** Um anuncio do Tiny: o codigo no canal (MLB...) e o produto do Tiny ligado a ele (null = "Nao relacionado"). */
export interface AnuncioTiny {
  itemId: string;
  idMapeamento: string | null;
  skuNoAnuncio: string | null;
  produto: { id: string | null; sku: string | null; descricao: string | null } | null;
}

const txt = (v: unknown): string | null => (v == null || String(v).trim() === '' ? null : String(v).trim());

/** Procura um codigo de anuncio do ML (MLB123...) nos campos do anuncio, fora do produto. PURA. */
function acharCodigoMl(a: any): string | null {
  for (const k of ['identificador', 'idAnuncio', 'idAnuncioEcommerce', 'codigoAnuncio', 'idExterno', 'idNoCanal', 'codigo', 'id_anuncio', 'anuncio', 'itemId']) {
    const v = txt(a?.[k]);
    if (v && /^[A-Z]{3}\d+$/i.test(v)) return v.toUpperCase();
  }
  for (const [k, v] of Object.entries(a ?? {})) {
    if (k === 'produto' || k === 'produtoRelacionado') continue;
    const s = txt(v);
    if (s && /^MLB\d{6,}$/i.test(s)) return s.toUpperCase();
  }
  return null;
}

/** Normaliza um anuncio do Tiny tolerando nomes de campo. null quando nao acha o codigo do anuncio. PURA. */
export function normalizarAnuncioTiny(bruto: any): AnuncioTiny | null {
  const a = bruto?.anuncio ?? bruto?.mapeamento ?? bruto ?? {};
  const itemId = acharCodigoMl(a);
  if (!itemId) return null;
  const p = a.produto ?? a.produtoRelacionado ?? a.produtoErp ?? null;
  const pid = txt(p?.id ?? a.idProduto ?? a.idProdutoErp);
  const psku = txt(p?.sku ?? p?.codigo ?? a.skuProduto ?? a.codigoProduto);
  const produto = pid || psku ? { id: pid, sku: psku, descricao: txt(p?.descricao ?? p?.nome ?? a.descricaoProduto) } : null;
  return {
    itemId,
    idMapeamento: txt(a.idMapeamento ?? a.id),
    skuNoAnuncio: txt(a.sku ?? a.skuAnuncio ?? a.codigoSku),
    produto,
  };
}

/**
 * Le os anuncios do Tiny (API publica, recurso /anuncios, que apareceu em set/2026). A documentacao publica
 * ainda nao descreve a listagem, entao tenta as formas mais provaveis e devolve qual funcionou.
 */
export async function listarAnunciosTiny(limite = 5000): Promise<{ anuncios: AnuncioTiny[]; caminho: string; brutos: number }> {
  // v91: /anuncios deu 404 em producao (2026-12-07); tenta os outros nomes provaveis do recurso.
  const bases = ['/anuncios', '/anuncios/mapeamentos', '/mapeamentos', '/mapeamentos/anuncios', '/produtos/anuncios', '/ecommerces/anuncios', '/integracoes/anuncios'];
  let ultimoErro: any = null;
  for (const base of bases) {
    try {
      const out: AnuncioTiny[] = [];
      let brutos = 0;
      let offset = 0;
      const tam = 100;
      for (;;) {
        const sep = base.includes('?') ? '&' : '?';
        const r = await tinyRequest<any>(`${base}${sep}limit=${tam}&offset=${offset}`);
        const itens = extrairProdutos(r).length ? extrairProdutos(r) : Array.isArray(r?.anuncios) ? r.anuncios : [];
        brutos += itens.length;
        for (const i of itens) { const n = normalizarAnuncioTiny(i); if (n) out.push(n); }
        offset += tam;
        const total = Number(r?.paginacao?.total);
        if (itens.length < tam || out.length >= limite || (Number.isFinite(total) && offset >= total)) break;
        await new Promise((res) => setTimeout(res, 250));
      }
      if (brutos > 0) return { anuncios: out.slice(0, limite), caminho: base, brutos };
    } catch (err: any) {
      ultimoErro = err;
    }
  }
  if (ultimoErro) throw ultimoErro;
  return { anuncios: [], caminho: bases[0], brutos: 0 };
}

/** Resposta crua da primeira pagina de /anuncios (para conferir o formato em producao). */
export async function amostraAnunciosTiny(): Promise<unknown> {
  const tentativas: Record<string, unknown> = {};
  for (const c of ['/anuncios', '/anuncios/mapeamentos', '/mapeamentos', '/mapeamentos/anuncios', '/produtos/anuncios', '/ecommerces/anuncios', '/integracoes/anuncios', '/ecommerces', '/canais-venda']) {
    try {
      const r = await tinyRequest<any>(`${c}?limit=3&offset=0`);
      tentativas[c] = { ok: true, resposta: r };
    } catch (err: any) {
      tentativas[c] = { ok: false, status: err?.status ?? null, erro: err?.message || String(err) };
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  return { ok: Object.values(tentativas).some((t: any) => t.ok), tentativas };
}

/** v122: historico de custos do produto (aba "custos" do cadastro no Tiny): GET /produtos/{id}/custos. */
export async function listarCustosDoProduto(id: string | number): Promise<any> {
  return tinyRequest<any>(`/produtos/${encodeURIComponent(String(id))}/custos?limit=100&offset=0`);
}

/**
 * v122: o preco de custo da linha MAIS RECENTE do historico de custos (a de data maior; empate = a ultima da lista),
 * ignorando linhas com preco zero. Tolerante ao formato. PURA.
 */
export function ultimoPrecoDeCusto(resposta: any): { custo: number; data: string | null } | null {
  const lista: any[] = Array.isArray(resposta?.itens) ? resposta.itens : Array.isArray(resposta?.custos) ? resposta.custos
    : Array.isArray(resposta?.registros) ? resposta.registros : Array.isArray(resposta) ? resposta : [];
  let melhor: { custo: number; data: string | null; t: number; i: number } | null = null;
  lista.forEach((r, i) => {
    const c = positivo(r?.precoCusto ?? r?.preco_custo ?? r?.custo ?? r?.precos?.precoCusto);
    if (c == null) return;
    const d = r?.data ?? r?.dataAlteracao ?? r?.data_alteracao ?? r?.aPartirDe ?? r?.dataInicio ?? r?.dataCriacao ?? null;
    const t = d ? Date.parse(String(d).length === 10 ? String(d) + 'T00:00:00Z' : String(d).replace(' ', 'T')) : NaN;
    const tt = Number.isFinite(t) ? t : -Infinity;
    if (!melhor || tt > melhor.t || (tt === melhor.t && i > melhor.i)) melhor = { custo: c, data: d ? String(d) : null, t: tt, i };
  });
  return melhor ? { custo: (melhor as any).custo, data: (melhor as any).data } : null;
}
