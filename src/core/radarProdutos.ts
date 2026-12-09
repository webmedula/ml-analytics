import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { logger } from '../logger';
import { getMlAuthStatus } from '../ml/mlOauthClient';
import { consultaDoProduto, pontosPorVisualizacoes, procurarNoYoutube, ProcuraNoYoutube, youtubeCru, lerYoutube, youtubeLigado } from './radarYoutube';
import { emAltaNoGoogle, googleShoppingCru, googleShoppingLigado, lerGoogleShopping, maisVendidosDoGoogle, pontosDoGoogle, ProdutoGoogle, sinalDoGoogle } from './radarGoogleShopping';
import { agoraEmBrasilia, categoriasAcima, categoriasPorTexto, deveTirarFoto, ItemMaisVendido, maisVendidosDaCategoria, Tendencia, tendencias } from './mercado';

/**
 * RADAR DE PRODUTOS (v67): ideias de produto para vender, olhando FORA do catalogo da MCS.
 *
 * Uma vez por semana (segunda, junto da foto do mercado) guarda, para cada tema da lista:
 * - Shopee: os mais vendidos do tema (API oficial de afiliados, GraphQL productOfferV2 por vendas).
 * - AliExpress: os mais pedidos do tema (API oficial de afiliados), que da o preco na origem.
 * - Mercado Livre: os 20 mais vendidos e as buscas em alta da categoria que o proprio ML preve para o tema.
 *
 * Depois cruza: produto que aparece em mais de uma fonte e sinal forte. Com a foto da semana anterior
 * da para ver quanto vendeu na semana (Shopee) e quem entrou/subiu na lista do ML.
 *
 * So APIs oficiais, somente leitura. Fonte sem credencial fica desligada e o radar segue com as outras.
 * TikTok e Amazon ficaram de fora de proposito (nao tem API; so por raspagem). Google Trends: a API
 * oficial esta em teste fechado (2026-12); quando liberar, entra como mais uma fonte.
 */

// ---------------------------------------------------------------- tipos

export interface ProdutoShopee {
  id: string;
  titulo: string;
  preco: number | null;
  /** Unidades vendidas que a Shopee informa (acumulado). */
  vendas: number | null;
  nota: number | null;
  loja: string | null;
  link: string | null;
  imagem: string | null;
}

export interface ProdutoAli {
  id: string;
  titulo: string;
  /** Preco em reais (target_currency=BRL). */
  preco: number | null;
  pedidos: number | null;
  link: string | null;
  imagem: string | null;
}

export interface TemaNaFoto {
  tema: string;
  shopee: ProdutoShopee[];
  aliexpress: ProdutoAli[];
  categoriaMl: { id: string; nome: string } | null;
  mlMaisVendidos: ItemMaisVendido[];
  mlBuscas: Tendencia[];
  /** v75: procura no YouTube dos produtos mais vendidos do tema (fotos antigas nao tem). */
  youtube?: ProcuraNoYoutube[];
  erros: string[];
}

export interface FotoDoRadar {
  data: string; // ISO
  temas: TemaNaFoto[];
  /** v108: ranking de mais vendidos do Google Shopping no Brasil (vale para a foto toda, nao por tema). */
  googleShopping?: ProdutoGoogle[];
  erroGoogle?: string;
}

export interface Ideia {
  titulo: string;
  tema: string;
  pontos: number;
  /** Em quantas fontes apareceu (Shopee, mais vendidos do ML, buscas do ML, AliExpress). */
  fontes: number;
  sinais: string[];
  shopee: {
    preco: number | null; vendas: number | null; vendidosNaSemana: number | null; link: string | null; loja: string | null;
    /** v74: nota do produto na Shopee (0 a 5). */
    nota: number | null;
    /** v74: preco x vendidos (acumulado). So ordem de grandeza: o preco mudou ao longo do tempo. */
    faturamentoEstimado: number | null;
    /** v74: quantos outros anuncios parecidos estao entre os mais vendidos do tema (varias lojas vendendo a mesma coisa). */
    parecidos: number;
  } | null;
  ml: { posicao: number; antes: number | null; preco: number | null; link: string | null; categoria: string | null } | null;
  buscaMl: { termo: string; grupo: Tendencia['grupo'] } | null;
  aliexpress: { preco: number | null; pedidos: number | null; link: string | null; titulo: string } | null;
  /** v75: videos dos ultimos 30 dias no YouTube Brasil sobre o produto (so os mais vendidos de cada tema sao consultados). */
  youtube: { visualizacoes: number; videos: number; consulta: string; maisVisto: { titulo: string; link: string; visualizacoes: number; canal: string | null } | null } | null;
  /** v108: o produto parecido no ranking de mais vendidos do Google Shopping. */
  google: { titulo: string; posicao: number; antes: number | null; categoria: string | null; procura: ProdutoGoogle['procura']; mudanca: ProdutoGoogle['mudanca'] } | null;
  /** Preco de venda no Brasil (Shopee, senao ML) dividido pelo preco na AliExpress. */
  vezesOPrecoDaOrigem: number | null;
  imagem: string | null;
  novoNoRadar: boolean;
  /** O produto do ML ja e nosso (anuncio da MCS ou catalogo em que a MCS vende). */
  jaVendemos: boolean;
}

export const TEMAS_PADRAO = [
  'pet', 'organizador casa', 'utilidades cozinha', 'acessorios carro', 'luminaria led', 'ferramentas',
  'beleza', 'academia em casa', 'bebe', 'gadgets', 'camping', 'jardim',
];

// ---------------------------------------------------------------- partes puras (testadas)

/** Shopee afiliados: SHA256(appId + timestamp + corpo + segredo), em hex. */
export function assinaturaShopee(appId: string, timestamp: number, corpo: string, segredo: string): string {
  return crypto.createHash('sha256').update(`${appId}${timestamp}${corpo}${segredo}`).digest('hex');
}

/** AliExpress Open Platform (/sync): HMAC-SHA256 das chaves em ordem, chave+valor colados, em hex maiusculo. */
export function assinaturaAliexpress(params: Record<string, string>, segredo: string): string {
  const base = Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== '' && params[k] != null)
    .sort()
    .map((k) => `${k}${params[k]}`)
    .join('');
  return crypto.createHmac('sha256', segredo).update(base, 'utf8').digest('hex').toUpperCase();
}

const SEM_SIGNIFICADO = new Set([
  'para', 'com', 'sem', 'por', 'dos', 'das', 'uma', 'uns', 'kit', 'und', 'unidades', 'unidade', 'pecas', 'peca', 'pcs', 'novo', 'nova',
  'original', 'promocao', 'oferta', 'frete', 'gratis', 'envio', 'imediato', 'pronta', 'entrega', 'the', 'and', 'for', 'with', 'new',
  'cor', 'cores', 'tamanho', 'modelo', 'preto', 'branco', 'azul', 'rosa', 'vermelho', 'verde', 'cinza',
]);

/** Palavras que identificam o produto: sem acento, sem numero/medida, sem palavra de enfeite, no singular simples. */
export function palavrasDoTitulo(titulo: string): string[] {
  const limpo = String(titulo || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ');
  const vistas = new Set<string>();
  for (const p of limpo.split(/\s+/)) {
    if (p.length < 3 || /\d/.test(p) || SEM_SIGNIFICADO.has(p)) continue;
    vistas.add(p.length > 4 && p.endsWith('s') ? p.slice(0, -1) : p);
  }
  return [...vistas];
}

/** 0 a 1: quanto das palavras do titulo mais curto aparece no outro. Menos de 2 palavras em comum = 0. */
export function semelhanca(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  const comuns = a.filter((p) => sb.has(p)).length;
  if (comuns < 2) return 0;
  return comuns / Math.min(a.length, b.length);
}

/** A busca em alta casa com o titulo quando TODAS as palavras dela estao nele (e ela tem 2 ou mais palavras). */
export function buscaCasaComTitulo(termo: string, palavras: string[]): boolean {
  const t = palavrasDoTitulo(termo);
  // v72: busca de uma palavra so ("cachorro") casava com quase tudo do tema; so vale com 2 ou mais.
  if (t.length < 2) return false;
  const s = new Set(palavras);
  return t.every((p) => s.has(p));
}

const numero = (v: unknown): number | null => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d.,-]/g, '').replace(/,(\d{1,2})$/, '.$1').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

/** Resposta da Shopee (productOfferV2.nodes) -> lista limpa. */
export function lerShopee(resposta: any): ProdutoShopee[] {
  const nodes: any[] = resposta?.data?.productOfferV2?.nodes ?? resposta?.productOfferV2?.nodes ?? [];
  return (Array.isArray(nodes) ? nodes : [])
    .map((n) => ({
      id: `${n?.shopId ?? ''}.${n?.itemId ?? ''}`,
      titulo: String(n?.productName || '').trim(),
      preco: numero(n?.priceMin ?? n?.price),
      vendas: numero(n?.sales),
      nota: numero(n?.ratingStar),
      loja: n?.shopName ? String(n.shopName) : null,
      link: n?.productLink || n?.offerLink || null,
      imagem: n?.imageUrl || null,
    }))
    .filter((p) => p.titulo);
}

/** Resposta da AliExpress: a lista fica em ..._response.resp_result.result.products.product. */
export function lerAliexpress(resposta: any): ProdutoAli[] {
  const raiz = Object.values(resposta || {}).find((v: any) => v && typeof v === 'object' && v.resp_result) as any;
  const produtos = raiz?.resp_result?.result?.products;
  const lista: any[] = Array.isArray(produtos) ? produtos : Array.isArray(produtos?.product) ? produtos.product : [];
  return lista
    .map((p) => ({
      id: String(p?.product_id ?? ''),
      titulo: String(p?.product_title || '').trim(),
      preco: numero(p?.target_sale_price ?? p?.target_app_sale_price ?? p?.sale_price),
      pedidos: numero(p?.lastest_volume),
      link: p?.promotion_link || p?.product_detail_url || null,
      imagem: p?.product_main_image_url || null,
    }))
    .filter((p) => p.titulo);
}

/** 1 mil vendidos = 21, 10 mil = 28, 100 mil = 35, 1 milhao ou mais = 40. Pura. */
export function pontosPorVendas(vendas: number): number {
  return Math.min(40, 7 * Math.log10(Math.max(0, vendas) + 1));
}

const arred = (n: number, casas = 1) => Math.round(n * 10 ** casas) / 10 ** casas;

/**
 * Cruza as fontes de um tema e pontua (0 a 100).
 * Base: cada produto da Shopee e cada mais vendido do ML; os dois viram uma ideia so quando os titulos batem.
 */
export function ideiasDoTema(atual: TemaNaFoto, anterior: TemaNaFoto | undefined, google: ProdutoGoogle[] = []): Ideia[] {
  const palavrasGoogle = google.map((g) => ({ g, p: palavrasDoTitulo(g.titulo) }));
  const vendasAntes = new Map((anterior?.shopee || []).map((p) => [p.id, p.vendas]));
  const posAntes = new Map((anterior?.mlMaisVendidos || []).map((m) => [m.id, m.posicao]));
  const haAnterior = !!anterior && (anterior.shopee.length > 0 || anterior.mlMaisVendidos.length > 0);
  const palavrasAli = atual.aliexpress.map((a) => ({ a, p: palavrasDoTitulo(a.titulo) }));
  const porProduto = new Map((atual.youtube || []).map((y) => [y.produto, y]));
  const palavrasShopee = atual.shopee.map((x) => ({ s: x, p: palavrasDoTitulo(x.titulo) }));

  type Base = { titulo: string; palavras: string[]; shopee: ProdutoShopee | null; ml: ItemMaisVendido | null };
  const bases: Base[] = atual.shopee.map((s) => ({ titulo: s.titulo, palavras: palavrasDoTitulo(s.titulo), shopee: s, ml: null }));
  for (const m of atual.mlMaisVendidos) {
    if (!m.titulo) continue;
    const pm = palavrasDoTitulo(m.titulo);
    let melhor: Base | null = null;
    let nota = 0;
    for (const b of bases) {
      if (b.ml || !b.shopee) continue;
      const s = semelhanca(pm, b.palavras);
      if (s > nota) [melhor, nota] = [b, s];
    }
    if (melhor && nota >= 0.6) melhor.ml = m;
    else bases.push({ titulo: m.titulo, palavras: pm, shopee: null, ml: m });
  }

  const ideias: Ideia[] = [];
  for (const b of bases) {
    const sinais: string[] = [];
    const sinaisDepois: string[] = [];
    let pontos = 0;
    let fontes = 0;

    let shopee: Ideia['shopee'] = null;
    if (b.shopee) {
      fontes++;
      const antes = vendasAntes.get(b.shopee.id);
      const naSemana = b.shopee.vendas != null && antes != null && b.shopee.vendas >= antes ? b.shopee.vendas - antes : null;
      const parecidos = palavrasShopee.filter((x) => x.s.id !== b.shopee!.id && semelhanca(b.palavras, x.p) >= 0.6).length;
      shopee = {
        preco: b.shopee.preco, vendas: b.shopee.vendas, vendidosNaSemana: naSemana, link: b.shopee.link, loja: b.shopee.loja,
        nota: b.shopee.nota,
        faturamentoEstimado: b.shopee.preco != null && b.shopee.vendas != null ? Math.round(b.shopee.preco * b.shopee.vendas) : null,
        parecidos,
      };
      if (parecidos) {
        pontos += Math.min(12, 4 * parecidos);
        sinaisDepois.push(`${parecidos} anúncio${parecidos === 1 ? '' : 's'} parecido${parecidos === 1 ? '' : 's'} entre os mais vendidos da Shopee`);
      }
      if (b.shopee.vendas) {
        // v73: era min(35, 9*log10), que batia no teto com 7,7 mil vendidos e deixava tudo com a mesma nota.
        pontos += pontosPorVendas(b.shopee.vendas);
        sinais.push(`${b.shopee.vendas.toLocaleString('pt-BR')} vendidos na Shopee`);
      }
      if (naSemana) {
        pontos += Math.min(20, 7 * Math.log10(naSemana + 1));
        sinais.push(`${naSemana.toLocaleString('pt-BR')} vendidos na semana (Shopee)`);
      }
    }

    let ml: Ideia['ml'] = null;
    if (b.ml) {
      fontes++;
      const antes = posAntes.get(b.ml.id) ?? null;
      ml = { posicao: b.ml.posicao, antes, preco: b.ml.preco, link: b.ml.link, categoria: atual.categoriaMl?.nome ?? null };
      pontos += Math.max(5, 25 - b.ml.posicao);
      sinais.push(`${b.ml.posicao}º mais vendido do ML ${atual.categoriaMl?.nome ? `em ${atual.categoriaMl.nome}` : 'na categoria'}`);
      if (haAnterior && anterior!.mlMaisVendidos.length) {
        if (antes == null) {
          pontos += 10;
          sinais.push('entrou na lista do ML esta semana');
        } else if (antes - b.ml.posicao >= 3) {
          pontos += 10;
          sinais.push(`subiu no ML (${antes}º → ${b.ml.posicao}º)`);
        }
      }
    }

    const busca = atual.mlBuscas.find((t) => t.grupo === 'crescendo' && buscaCasaComTitulo(t.termo, b.palavras))
      ?? atual.mlBuscas.find((t) => t.grupo === 'mais_buscado' && buscaCasaComTitulo(t.termo, b.palavras));
    if (busca) {
      fontes++;
      pontos += busca.grupo === 'crescendo' ? 15 : 8;
      sinais.push(busca.grupo === 'crescendo' ? `busca crescendo no ML: "${busca.termo}"` : `entre as mais buscadas do ML: "${busca.termo}"`);
    }

    let ali: ProdutoAli | null = null;
    let notaAli = 0;
    for (const x of palavrasAli) {
      const s = semelhanca(b.palavras, x.p);
      if (s > notaAli) [ali, notaAli] = [x.a, s];
    }
    if (notaAli < 0.6) ali = null;
    const precoBr = shopee?.preco ?? ml?.preco ?? null;
    let vezes: number | null = null;
    if (ali) {
      fontes++;
      pontos += 10;
      if (ali.preco && precoBr) vezes = arred(precoBr / ali.preco);
      sinais.push(`em alta na AliExpress${ali.preco ? ` por R$ ${ali.preco.toFixed(2).replace('.', ',')}` : ''}`);
    }

    const yt = porProduto.get(b.shopee ? `S:${b.shopee.id}` : `M:${b.ml?.id}`) ?? (b.shopee && b.ml ? porProduto.get(`M:${b.ml.id}`) : undefined) ?? null;
    if (yt && yt.visualizacoes >= 1000) {
      fontes++;
      pontos += pontosPorVisualizacoes(yt.visualizacoes);
      sinais.push(`${yt.visualizacoes.toLocaleString('pt-BR')} visualizações em vídeos do último mês no YouTube`);
    }

    // v108: o titulo do Google e curto (nome do produto); vale o parecido mais bem colocado.
    let gg: ProdutoGoogle | null = null;
    let notaG = 0;
    for (const x of palavrasGoogle) {
      const s = semelhanca(b.palavras, x.p);
      if (s >= 0.6 && (s > notaG || (s === notaG && gg && x.g.posicao < gg.posicao))) [gg, notaG] = [x.g, s];
    }
    if (gg) {
      fontes++;
      pontos += pontosDoGoogle(gg);
      sinais.push(sinalDoGoogle(gg));
    }

    const novo = haAnterior && ((b.shopee ? !vendasAntes.has(b.shopee.id) : true) && (b.ml ? !posAntes.has(b.ml.id) : true));
    if (novo && !sinais.includes('entrou na lista do ML esta semana')) sinais.push('novo no radar');

    sinais.push(...sinaisDepois);
    ideias.push({
      titulo: b.titulo,
      tema: atual.tema,
      pontos: Math.min(100, Math.round(pontos)),
      fontes,
      sinais,
      shopee,
      ml,
      buscaMl: busca ? { termo: busca.termo, grupo: busca.grupo } : null,
      aliexpress: ali ? { preco: ali.preco, pedidos: ali.pedidos, link: ali.link, titulo: ali.titulo } : null,
      youtube: yt ? { visualizacoes: yt.visualizacoes, videos: yt.videos, consulta: yt.consulta, maisVisto: yt.maisVisto } : null,
      google: gg ? { titulo: gg.titulo, posicao: gg.posicao, antes: gg.antes, categoria: gg.categoria, procura: gg.procura, mudanca: gg.mudanca } : null,
      vezesOPrecoDaOrigem: vezes,
      imagem: b.shopee?.imagem ?? ali?.imagem ?? null,
      novoNoRadar: novo,
      jaVendemos: !!b.ml?.nosso,
    });
  }
  return ideias.sort((x, y) => y.pontos - x.pontos || y.fontes - x.fontes);
}

export function ideiasDaFoto(atual: FotoDoRadar, anterior: FotoDoRadar | null): Ideia[] {
  return atual.temas
    .flatMap((t) => ideiasDoTema(t, anterior?.temas.find((x) => x.tema === t.tema), atual.googleShopping || []))
    .sort((x, y) => y.pontos - x.pontos || y.fontes - x.fontes);
}

const curto = (t: string, n = 55) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
const reais = (n: number | null) => (n == null ? '' : `R$ ${n.toFixed(2).replace('.', ',')}`);
const dataBr = (iso: string) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/** Texto pronto para o Telegram (sem IA): as melhores ideias que a MCS ainda nao vende. */
export function textoDoRadarDeProdutos(atual: FotoDoRadar, anterior: FotoDoRadar | null, ideias: Ideia[], quantas = 8): string {
  const linhas: string[] = [];
  linhas.push(anterior ? `Semana de ${dataBr(anterior.data)} a ${dataBr(atual.data)}.` : `Primeira foto (${dataBr(atual.data)}); "vendidos na semana" e "novo" começam na próxima.`);
  const boas = ideias.filter((i) => !i.jaVendemos).slice(0, quantas);
  if (!boas.length) linhas.push('', 'Nenhuma ideia nesta foto (confira as fontes no painel).');
  boas.forEach((i, n) => {
    const preco = i.shopee?.preco ?? i.ml?.preco ?? null;
    linhas.push('');
    linhas.push(`${n + 1}. ${curto(i.titulo)} (${i.tema})`);
    linhas.push(`   ${[preco != null ? `vende por ${reais(preco)}` : '', i.aliexpress?.preco ? `origem ${reais(i.aliexpress.preco)}${i.vezesOPrecoDaOrigem ? ` (${String(i.vezesOPrecoDaOrigem).replace('.', ',')}x)` : ''}` : '', `${i.fontes} fonte(s)`].filter(Boolean).join(' · ')}`);
    linhas.push(`   ${i.sinais.slice(0, 3).join('; ')}`);
    const link = i.shopee?.link || i.ml?.link;
    if (link) linhas.push(`   ${link}`);
  });
  const comErro = atual.temas.filter((t) => t.erros.length).length;
  if (comErro) linhas.push('', `⚠️ ${comErro} tema(s) com fonte fora do ar; veja no painel.`);
  return linhas.join('\n');
}

// ---------------------------------------------------------------- leitura nas fontes

const SHOPEE_URL = 'https://open-api.affiliate.shopee.com.br/graphql';
const ALI_URL = 'https://api-sg.aliexpress.com/sync';

export const fontesLigadas = () => ({
  shopee: !!(config.shopeeAfiliadoAppId && config.shopeeAfiliadoSecret),
  aliexpress: !!(config.aliexpressAppKey && config.aliexpressAppSecret),
  mercadoLivre: getMlAuthStatus().authenticated,
  youtube: youtubeLigado(),
  googleShopping: googleShoppingLigado(),
});

async function pedir(url: string, init: RequestInit): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(25_000) });
  const texto = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(texto);
  } catch {
    /* fica null */
  }
  if (!res.ok) throw new Error(`respondeu ${res.status}: ${texto.slice(0, 200)}`);
  if (j == null) throw new Error(`resposta que não é JSON: ${texto.slice(0, 200)}`);
  return j;
}

/** sortType 2 = mais vendidos. Tema vazio = geral. */
export async function shopeeCru(tema: string, limite: number): Promise<any> {
  const query = `query($keyword: String, $limit: Int) { productOfferV2(keyword: $keyword, sortType: 2, page: 1, limit: $limit) { nodes { itemId shopId productName priceMin sales ratingStar shopName productLink imageUrl } } }`;
  const corpo = JSON.stringify({ query, variables: { keyword: tema, limit: limite } });
  const ts = Math.floor(Date.now() / 1000);
  const assinatura = assinaturaShopee(config.shopeeAfiliadoAppId, ts, corpo, config.shopeeAfiliadoSecret);
  const j = await pedir(SHOPEE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `SHA256 Credential=${config.shopeeAfiliadoAppId}, Timestamp=${ts}, Signature=${assinatura}` },
    body: corpo,
  });
  if (Array.isArray(j?.errors) && j.errors.length) throw new Error(j.errors.map((e: any) => e?.message).filter(Boolean).join('; ') || 'erro da Shopee');
  return j;
}

/** Com tema: busca ordenada por pedidos recentes. Sem tema: a lista de produtos quentes. */
export async function aliexpressCru(tema: string, limite: number): Promise<any> {
  const params: Record<string, string> = {
    method: tema ? 'aliexpress.affiliate.product.query' : 'aliexpress.affiliate.hotproduct.query',
    app_key: config.aliexpressAppKey,
    timestamp: String(Date.now()),
    sign_method: 'sha256',
    format: 'json',
    v: '2.0',
    target_currency: 'BRL',
    target_language: 'PT',
    ship_to_country: 'BR',
    sort: 'LAST_VOLUME_DESC',
    page_no: '1',
    page_size: String(Math.min(50, limite)),
  };
  if (tema) params.keywords = tema;
  if (config.aliexpressTrackingId) params.tracking_id = config.aliexpressTrackingId;
  params.sign = assinaturaAliexpress(params, config.aliexpressAppSecret);
  const j = await pedir(ALI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
  });
  if (j?.error_response) throw new Error(j.error_response.msg || j.error_response.sub_msg || 'erro da AliExpress');
  const raiz = Object.values(j).find((v: any) => v?.resp_result) as any;
  const codigo = raiz?.resp_result?.resp_code;
  if (codigo != null && Number(codigo) !== 200) throw new Error(raiz.resp_result.resp_msg || `código ${codigo}`);
  return j;
}

const msg = (err: any) => err?.message || String(err);
const esperar = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Ordem de tentativa: 1a categoria prevista, as acima dela, 2a prevista, as acima dela... sem repetir. Pura. */
export function ordemDeTentativa<T extends { id: string }>(previstas: T[], acima: T[][], max = 8): T[] {
  const vistos = new Set<string>();
  const out: T[] = [];
  previstas.forEach((p, i) => {
    for (const c of [p, ...(acima[i] || [])]) {
      if (vistos.has(c.id)) continue;
      vistos.add(c.id);
      out.push(c);
    }
  });
  return out.slice(0, max);
}

/**
 * v74: a categoria do ML saia so do TEXTO do tema, e o ML erra feio com temas vagos ("academia em casa" virava
 * livros). Agora os mais vendidos da Shopee do tema votam: o ML preve a categoria de cada titulo e ganha a mais
 * votada. O texto do tema fica como reserva (e e o unico caminho quando a Shopee falha). Subimos no maximo 2
 * niveis acima de cada categoria, para nao cair numa categoria larga demais.
 */
async function categoriasParaTentar(tema: string, titulosShopee: string[]): Promise<Array<{ id: string; nome: string }>> {
  const votos: Array<{ id: string; nome: string }> = [];
  for (const titulo of titulosShopee.slice(0, 6)) {
    try {
      const c = (await categoriasPorTexto(titulo.slice(0, 80)))[0];
      if (c) votos.push(c);
    } catch {
      /* um titulo sem previsao nao atrapalha */
    }
  }
  const doTema = await categoriasPorTexto(tema).catch((err) => {
    if (!votos.length) throw err;
    return [];
  });
  const previstas = ordenarPorVotos(votos, doTema);
  const acima = [];
  for (const p of previstas) acima.push((await categoriasAcima(p.id)).slice(0, 2));
  return ordemDeTentativa(previstas, acima);
}

/** Categorias mais votadas primeiro (empate: a que apareceu antes); depois as de reserva, sem repetir. Pura. */
export function ordenarPorVotos<T extends { id: string }>(votos: T[], reserva: T[], max = 3): T[] {
  const conta = new Map<string, { c: T; n: number; ordem: number }>();
  votos.forEach((c, i) => {
    const x = conta.get(c.id);
    if (x) x.n++;
    else conta.set(c.id, { c, n: 1, ordem: i });
  });
  const votadas = [...conta.values()].sort((a, b) => b.n - a.n || a.ordem - b.ordem).map((x) => x.c);
  const out = [...votadas];
  for (const r of reserva) if (!conta.has(r.id)) out.push(r);
  return out.slice(0, max);
}

/** Primeira candidata em que `f` responde com lista nao vazia. Se nenhuma, devolve o erro da primeira. */
export async function primeiraQueResponde<C, V extends unknown[]>(candidatas: C[], f: (c: C) => Promise<V>): Promise<{ categoria: C; valor: V }> {
  let primeiroErro: unknown = null;
  for (const c of candidatas) {
    try {
      const valor = await f(c);
      if (valor.length) return { categoria: c, valor };
    } catch (err) {
      primeiroErro ??= err;
    }
  }
  throw primeiroErro ?? new Error('nenhuma categoria do tema tem lista');
}

/** Produtos do tema que vao ao YouTube: os mais vendidos da Shopee; sem Shopee, os primeiros do ML. Pura. */
export function produtosParaOYoutube(t: Pick<TemaNaFoto, 'shopee' | 'mlMaisVendidos'>, quantos: number): Array<{ produto: string; consulta: string }> {
  const base = t.shopee.length
    ? t.shopee.map((s) => ({ produto: `S:${s.id}`, titulo: s.titulo }))
    : t.mlMaisVendidos.filter((m) => m.titulo && !m.nosso).map((m) => ({ produto: `M:${m.id}`, titulo: m.titulo as string }));
  const vistas = new Set<string>();
  const out: Array<{ produto: string; consulta: string }> = [];
  for (const b of base) {
    const consulta = consultaDoProduto(palavrasDoTitulo(b.titulo));
    if (consulta.split(' ').length < 2 || vistas.has(consulta)) continue; // 1 palavra e generico demais; consulta repetida gasta cota
    vistas.add(consulta);
    out.push({ produto: b.produto, consulta });
    if (out.length >= quantos) break;
  }
  return out;
}

/** Consulta ja feita hoje (mesma consulta, outra foto do dia) e reaproveitada para poupar a cota. */
async function fotografarYoutube(t: TemaNaFoto, doMesmoDia: Map<string, ProcuraNoYoutube>): Promise<void> {
  t.youtube = [];
  for (const p of produtosParaOYoutube(t, config.radarYoutubePorTema)) {
    const pronto = doMesmoDia.get(p.consulta);
    if (pronto) {
      t.youtube.push({ ...pronto, produto: p.produto });
      continue;
    }
    try {
      t.youtube.push(await procurarNoYoutube(p.produto, p.consulta));
    } catch (err) {
      t.erros.push(`YouTube: ${msg(err)}`);
      break; // cota ou chave: nao adianta insistir nos proximos
    }
  }
}

export async function fotografarTema(tema: string, doMesmoDia: Map<string, ProcuraNoYoutube> = new Map()): Promise<TemaNaFoto> {
  const t: TemaNaFoto = { tema, shopee: [], aliexpress: [], categoriaMl: null, mlMaisVendidos: [], mlBuscas: [], erros: [] };
  const ligadas = fontesLigadas();
  const n = config.radarProdutosPorTermo;
  // v70: cada chamada tem o proprio erro (antes uma falha escondia qual pedaco quebrou) e as de fora
  // ganham uma segunda tentativa depois de uma pausa, porque as duas APIs limitam chamadas seguidas.
  const tentar = async (nome: string, f: () => Promise<void>, repetir: boolean) => {
    const pausas = repetir ? [3000, 8000] : [];
    for (let i = 0; ; i++) {
      try {
        return await f();
      } catch (err) {
        if (i >= pausas.length) return void t.erros.push(`${nome}: ${msg(err)}`);
        await esperar(pausas[i]);
      }
    }
  };
  if (ligadas.shopee) await tentar('Shopee', async () => void (t.shopee = lerShopee(await shopeeCru(tema, n))), true);
  if (ligadas.aliexpress) await tentar('AliExpress', async () => void (t.aliexpress = lerAliexpress(await aliexpressCru(tema, n))), true);
  if (ligadas.mercadoLivre) {
    // v71: o ML nao tem lista de mais vendidos/buscas para toda categoria ("Dimension CATEGORY ... not found").
    // Tenta as categorias que ele preve para o tema e, para cada uma, as que ficam acima dela.
    let candidatas: Array<{ id: string; nome: string }> = [];
    await tentar('Mercado Livre (categoria do tema)', async () => void (candidatas = await categoriasParaTentar(tema, t.shopee.map((x) => x.titulo))), false);
    if (candidatas.length) {
      await tentar('Mercado Livre (mais vendidos)', async () => {
        const r = await primeiraQueResponde(candidatas, (c) => maisVendidosDaCategoria(c.id));
        t.categoriaMl = r.categoria;
        t.mlMaisVendidos = r.valor;
      }, false);
      // As buscas em alta comecam pela categoria que deu certo nos mais vendidos.
      const ordem = t.categoriaMl ? [t.categoriaMl, ...candidatas.filter((c) => c.id !== t.categoriaMl!.id)] : candidatas;
      await tentar('Mercado Livre (buscas em alta)', async () => {
        const r = await primeiraQueResponde(ordem, (c) => tendencias(c.id));
        t.mlBuscas = r.valor;
        t.categoriaMl ??= r.categoria;
      }, false);
    }
  }
  if (ligadas.youtube) await fotografarYoutube(t, doMesmoDia);
  await esperar(700);
  return t;
}

// ---------------------------------------------------------------- arquivo (temas + fotos)

interface Arquivo {
  temas: string[];
  fotos: FotoDoRadar[];
}

function ler(): Arquivo {
  try {
    const j = JSON.parse(fs.readFileSync(config.radarProdutosPath, 'utf-8'));
    return {
      temas: Array.isArray(j?.temas) && j.temas.length ? j.temas.map(String) : [...TEMAS_PADRAO],
      fotos: Array.isArray(j?.fotos) ? j.fotos : [],
    };
  } catch {
    return { temas: [...TEMAS_PADRAO], fotos: [] };
  }
}

function salvar(a: Arquivo): void {
  fs.mkdirSync(path.dirname(config.radarProdutosPath), { recursive: true });
  const tmp = `${config.radarProdutosPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ temas: a.temas, fotos: umaPorDia(a.fotos).slice(-config.radarProdutosFotosRetencao) }), 'utf-8');
  fs.renameSync(tmp, config.radarProdutosPath);
}

/** v72: guarda so a ultima foto de cada dia (Brasilia), para "Buscar agora" repetido nao expulsar a semana anterior. */
export function umaPorDia<T extends { data: string }>(fotos: T[]): T[] {
  const porDia = new Map<string, T>();
  for (const f of fotos) porDia.set(agoraEmBrasilia(new Date(f.data)).dia, f);
  return [...porDia.values()];
}

/** Lista de temas vinda do painel: sem repetido, sem vazio, no maximo 25 de ate 60 letras. */
export function limparTemas(entrada: unknown): string[] {
  const lista = Array.isArray(entrada) ? entrada : String(entrada ?? '').split(/[,\n;]+/);
  const vistos = new Set<string>();
  const out: string[] = [];
  for (const x of lista) {
    const t = String(x ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
    if (!t || vistos.has(t.toLowerCase())) continue;
    vistos.add(t.toLowerCase());
    out.push(t);
  }
  return out.slice(0, 25);
}

export function salvarTemas(entrada: unknown): string[] {
  const temas = limparTemas(entrada);
  if (!temas.length) throw new Error('Informe pelo menos um tema.');
  salvar({ ...ler(), temas });
  return temas;
}

const estado = { rodando: false, tema: null as string | null, feitos: 0, total: 0, ultimaFalha: null as string | null };
let tirando: Promise<FotoDoRadar> | null = null;

export function tirarFotoDoRadar(): Promise<FotoDoRadar> {
  if (tirando) return tirando;
  tirando = (async () => {
    const ligadas = fontesLigadas();
    if (!ligadas.shopee && !ligadas.aliexpress && !ligadas.mercadoLivre) throw new Error('Nenhuma fonte ligada (Mercado Livre desconectado e sem credenciais da Shopee/AliExpress).');
    const { temas } = ler();
    Object.assign(estado, { rodando: true, feitos: 0, total: temas.length, ultimaFalha: null });
    const foto: FotoDoRadar = { data: new Date().toISOString(), temas: [] };
    // v75: o que o YouTube ja respondeu hoje (em outra busca do dia) nao e pedido de novo.
    const hoje = agoraEmBrasilia(new Date()).dia;
    const doMesmoDia = new Map<string, ProcuraNoYoutube>();
    for (const f of ler().fotos) {
      if (agoraEmBrasilia(new Date(f.data)).dia !== hoje) continue;
      for (const tm of f.temas) for (const y of tm.youtube || []) doMesmoDia.set(y.consulta, y);
    }
    for (const tema of temas) {
      estado.tema = tema;
      foto.temas.push(await fotografarTema(tema, doMesmoDia));
      estado.feitos++;
    }
    // v73: a Shopee responde "System Error" em alguns temas, cada vez em temas diferentes. Uma segunda
    // passada no fim, depois de uma pausa, so nos temas que ficaram sem ela.
    const semShopee = foto.temas.filter((t) => t.shopee.length === 0 && t.erros.some((e) => e.startsWith('Shopee:')));
    if (semShopee.length) await esperar(15_000);
    for (const t of semShopee) {
      estado.tema = `${t.tema} (Shopee de novo)`;
      try {
        t.shopee = lerShopee(await shopeeCru(t.tema, config.radarProdutosPorTermo));
        t.erros = t.erros.filter((e) => !e.startsWith('Shopee:'));
      } catch {
        /* fica o erro da primeira passada */
      }
      await esperar(2000);
    }
    // v108: o ranking do Google e um so para a foto (nao depende do tema).
    if (ligadas.googleShopping) {
      estado.tema = 'Google Shopping';
      try {
        foto.googleShopping = await maisVendidosDoGoogle();
      } catch (err) {
        foto.erroGoogle = msg(err);
      }
    }
    const a = ler();
    salvar({ ...a, fotos: [...a.fotos, foto] });
    logger.info(`[RADAR-PRODUTOS] Foto guardada (${foto.temas.length} tema(s)).`);
    return foto;
  })()
    .catch((err) => {
      estado.ultimaFalha = msg(err);
      throw err;
    })
    .finally(() => {
      estado.rodando = false;
      estado.tema = null;
      tirando = null;
    });
  return tirando;
}

export function startRadarProdutosLoop(): void {
  const run = async () => {
    const l = fontesLigadas();
    if (!l.shopee && !l.aliexpress && !l.mercadoLivre) return;
    if (!deveTirarFoto(new Date(), ler().fotos.at(-1)?.data ?? null)) return;
    try {
      await tirarFotoDoRadar();
    } catch (err) {
      logger.warn('[RADAR-PRODUTOS] Falha na foto semanal:', msg(err));
    }
  };
  setTimeout(() => void run(), 150_000).unref();
  setInterval(() => void run(), 60 * 60 * 1000).unref();
  logger.info('[RADAR-PRODUTOS] Radar de produtos ligado (foto na segunda a partir das 6h, horário de Brasília).');
}

// ---------------------------------------------------------------- consultas

/**
 * v72: a comparacao e com a foto mais recente que tenha pelo menos 5 dias a menos que a atual. Antes era a
 * penultima, e duas buscas no mesmo dia davam "+0 na semana" em tudo e apagavam o "novo no radar".
 */
export function fotoParaComparar<T extends { data: string }>(fotos: T[], diasMinimos = 5): T | null {
  const atual = fotos.at(-1);
  if (!atual) return null;
  const limite = new Date(atual.data).getTime() - diasMinimos * 24 * 3600 * 1000;
  for (let i = fotos.length - 2; i >= 0; i--) if (new Date(fotos[i].data).getTime() <= limite) return fotos[i];
  return null;
}

export interface ConsultaDoRadar {
  disponivel: boolean;
  mensagem?: string;
  fontes: ReturnType<typeof fontesLigadas>;
  temas: string[];
  andamento: typeof estado;
  fotoAtual: string | null;
  fotoAnterior: string | null;
  errosPorTema: Array<{ tema: string; erros: string[] }>;
  /** v108: produtos em alta no ranking do Google Shopping (entraram, subiram ou com procura crescendo). */
  googleShopping: { semana: string | null; total: number; emAlta: ProdutoGoogle[] } | null;
  ideias: Ideia[];
  resumoEmTexto: string | null;
}

export function consultarRadarDeProdutos(entrada: { tema?: string; limite?: number; incluirOQueJaVendemos?: boolean } = {}): ConsultaDoRadar {
  const a = ler();
  const atual = a.fotos.at(-1) ?? null;
  const anterior = fotoParaComparar(a.fotos);
  const base = { fontes: fontesLigadas(), temas: a.temas, andamento: { ...estado } };
  if (!atual) {
    return {
      ...base, disponivel: false, fotoAtual: null, fotoAnterior: null, errosPorTema: [], googleShopping: null, ideias: [], resumoEmTexto: null,
      mensagem: 'Ainda não há foto do radar de produtos. Ela sai sozinha na segunda de manhã, ou pelo botão "Buscar agora" do painel.',
    };
  }
  let ideias = ideiasDaFoto(atual, anterior);
  const resumoEmTexto = textoDoRadarDeProdutos(atual, anterior, ideias);
  if (entrada.tema) {
    const alvo = entrada.tema.trim().toLowerCase();
    ideias = ideias.filter((i) => i.tema.toLowerCase().includes(alvo));
  }
  if (!entrada.incluirOQueJaVendemos) ideias = ideias.filter((i) => !i.jaVendemos);
  const n = Number(entrada.limite);
  return {
    ...base,
    disponivel: true,
    fotoAtual: atual.data,
    fotoAnterior: anterior?.data ?? null,
    errosPorTema: [
      ...atual.temas.filter((t) => t.erros.length).map((t) => ({ tema: t.tema, erros: t.erros })),
      ...(atual.erroGoogle ? [{ tema: 'Google Shopping', erros: [atual.erroGoogle] }] : []),
    ],
    googleShopping: atual.googleShopping?.length
      ? {
        semana: atual.googleShopping[0].semana,
        total: atual.googleShopping.length,
        emAlta: atual.googleShopping.filter(emAltaNoGoogle).slice(0, 400),
      }
      : null,
    ideias: ideias.slice(0, Number.isFinite(n) && n > 0 ? Math.min(1000, Math.trunc(n)) : 1000),
    resumoEmTexto,
  };
}

/** /debug/radar-produtos: resposta crua da Shopee e da AliExpress para um tema (conferir formato no primeiro teste). */
export async function sondarRadarDeProdutos(tema = 'pet'): Promise<unknown> {
  const tentar = async (nome: string, ligada: boolean, f: () => Promise<any>, interpretar: (r: any) => unknown[]) => {
    if (!ligada) return { fonte: nome, ok: false, erro: 'sem credenciais configuradas' };
    try {
      const r = await f();
      return { fonte: nome, ok: true, produtosLidos: interpretar(r).length, amostra: JSON.stringify(r).slice(0, 1500) };
    } catch (err) {
      return { fonte: nome, ok: false, erro: msg(err) };
    }
  };
  const l = fontesLigadas();
  return {
    tema,
    fontes: l,
    agoraEmBrasilia: agoraEmBrasilia(new Date()),
    respostas: await Promise.all([
      tentar('Shopee', l.shopee, () => shopeeCru(tema, 3), lerShopee),
      tentar('AliExpress', l.aliexpress, () => aliexpressCru(tema, 3), lerAliexpress),
      tentar('YouTube', l.youtube, () => youtubeCru(tema), (r) => lerYoutube(r.busca, r.estatisticas)),
      tentar('Google Shopping', l.googleShopping, () => googleShoppingCru(5), lerGoogleShopping),
    ]),
  };
}
