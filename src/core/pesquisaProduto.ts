import { logger } from '../logger';
import { fontesLigadas, fotografarTema, ideiasDoTema, TemaNaFoto } from './radarProdutos';
import { lerYoutube, ProcuraNoYoutube, VideoDoYoutube, youtubeCru } from './radarYoutube';

/**
 * PESQUISA DE PRODUTO NA HORA (v107).
 *
 * O radar de produtos so olha os temas fixos, uma vez por semana. O Gerente dizia "so consigo pesquisar no
 * Mercado Livre" porque, para qualquer outro termo, so tinha a busca do ML. Aqui qualquer termo ("tapete
 * higienico", "garrafa termica 1 litro") passa pelas MESMAS fontes oficiais do radar, na hora:
 * Shopee (mais vendidos do termo), Mercado Livre (mais vendidos e buscas da categoria prevista), AliExpress
 * (se ligada) e YouTube (videos do ultimo mes sobre o termo e sobre os produtos mais vendidos).
 *
 * Nao grava nada na foto do radar. O resultado do mesmo termo fica guardado por algumas horas na memoria,
 * para a cota do YouTube (10 mil unidades/dia, 100 por busca) nao acabar com perguntas repetidas.
 */

export interface PesquisaDeProduto {
  termo: string;
  feitaEm: string;
  fontes: ReturnType<typeof fontesLigadas>;
  /** Produtos cruzados entre as fontes, com pontos (0-100), como no radar. */
  ideias: ReturnType<typeof ideiasDoTema>;
  shopee: Array<{ titulo: string; preco: number | null; vendidos: number | null; nota: number | null; loja: string | null; link: string | null }>;
  mercadoLivre: {
    categoria: string | null;
    maisVendidos: Array<{ posicao: number; titulo: string | null; preco: number | null; nosso: boolean; link: string | null }>;
    buscasEmAlta: Array<{ termo: string; grupo: string }>;
  };
  aliexpress: Array<{ titulo: string; preco: number | null; pedidos: number | null; link: string | null }>;
  youtube: { consulta: string; visualizacoesDosMaisVistos: number; videos: VideoDoYoutube[] } | null;
  erros: string[];
  doCache: boolean;
}

const HORAS_DE_CACHE = 6;
const cache = new Map<string, { quando: number; r: PesquisaDeProduto }>();
/** YouTube feito pelas pesquisas: reaproveitado entre termos do mesmo dia (mesma regra do radar). */
const youtubeDoDia = new Map<string, ProcuraNoYoutube>();
let diaDoYoutube = '';

export function normalizarTermo(t: unknown): string {
  return String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 80);
}

/** Recorta a foto do termo no formato da resposta. Pura. */
export function montarPesquisa(
  termo: string, t: TemaNaFoto, videos: VideoDoYoutube[] | null, erroYoutube: string | null, limite: number,
  fontes: ReturnType<typeof fontesLigadas>, agora = new Date(),
): PesquisaDeProduto {
  const n = Math.max(1, Math.min(20, limite));
  return {
    termo,
    feitaEm: agora.toISOString(),
    fontes,
    ideias: ideiasDoTema(t, undefined).slice(0, n).map((i) => ({ ...i, imagem: null })),
    shopee: t.shopee.slice(0, n).map((s) => ({ titulo: s.titulo, preco: s.preco, vendidos: s.vendas, nota: s.nota, loja: s.loja, link: s.link })),
    mercadoLivre: {
      categoria: t.categoriaMl?.nome ?? null,
      maisVendidos: t.mlMaisVendidos.slice(0, n).map((m) => ({ posicao: m.posicao, titulo: m.titulo, preco: m.preco, nosso: m.nosso, link: m.link })),
      buscasEmAlta: t.mlBuscas.slice(0, 10).map((b) => ({ termo: b.termo, grupo: b.grupo })),
    },
    aliexpress: t.aliexpress.slice(0, n).map((a) => ({ titulo: a.titulo, preco: a.preco, pedidos: a.pedidos, link: a.link })),
    youtube: videos ? { consulta: termo, visualizacoesDosMaisVistos: videos.reduce((s, v) => s + v.visualizacoes, 0), videos: videos.slice(0, 5) } : null,
    erros: [...t.erros, ...(erroYoutube ? [`YouTube (termo): ${erroYoutube}`] : [])],
    doCache: false,
  };
}

export async function pesquisarProduto(termoBruto: unknown, limite = 10): Promise<PesquisaDeProduto | { erro: string }> {
  const termo = normalizarTermo(termoBruto);
  if (termo.length < 2) return { erro: 'Diga o que pesquisar (ex.: "tapete higienico").' };
  const fontes = fontesLigadas();
  if (!fontes.shopee && !fontes.mercadoLivre && !fontes.aliexpress && !fontes.youtube) {
    return { erro: 'Nenhuma fonte do radar esta ligada (Shopee, Mercado Livre, AliExpress, YouTube).' };
  }
  const guardado = cache.get(termo);
  if (guardado && Date.now() - guardado.quando < HORAS_DE_CACHE * 3600_000) {
    return { ...montarDeNovo(guardado.r, limite), doCache: true };
  }

  const hoje = new Date().toISOString().slice(0, 10);
  if (hoje !== diaDoYoutube) {
    youtubeDoDia.clear();
    diaDoYoutube = hoje;
  }
  const t = await fotografarTema(termo, youtubeDoDia);
  for (const y of t.youtube || []) youtubeDoDia.set(y.consulta, y);

  let videos: VideoDoYoutube[] | null = null;
  let erroYoutube: string | null = null;
  if (fontes.youtube) {
    try {
      const r = await youtubeCru(termo);
      videos = lerYoutube(r.busca, r.estatisticas);
    } catch (err: any) {
      erroYoutube = err?.message || String(err);
    }
  }
  const r = montarPesquisa(termo, t, videos, erroYoutube, 20, fontes);
  cache.set(termo, { quando: Date.now(), r });
  if (cache.size > 200) cache.delete(cache.keys().next().value as string);
  logger.info({ termo, ideias: r.ideias.length, erros: r.erros.length }, 'pesquisa de produto na hora');
  return montarDeNovo(r, limite);
}

/** Corta as listas guardadas (com 20) no limite pedido agora. */
function montarDeNovo(r: PesquisaDeProduto, limite: number): PesquisaDeProduto {
  const n = Math.max(1, Math.min(20, limite));
  return {
    ...r,
    ideias: r.ideias.slice(0, n),
    shopee: r.shopee.slice(0, n),
    mercadoLivre: { ...r.mercadoLivre, maisVendidos: r.mercadoLivre.maisVendidos.slice(0, n) },
    aliexpress: r.aliexpress.slice(0, n),
  };
}

/** So para os testes. */
export function limparCacheDaPesquisa(): void {
  cache.clear();
  youtubeDoDia.clear();
}
