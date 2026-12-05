import { config } from '../config';

/**
 * YOUTUBE NO RADAR DE PRODUTOS (v75): quanta atencao o produto esta tendo em video.
 *
 * Para os produtos mais vendidos de cada tema, procura os videos publicados nos ultimos 30 dias no Brasil
 * (YouTube Data API v3, oficial, chave gratis do Google Cloud) e soma as visualizacoes dos 10 mais vistos.
 *
 * Cota: cada busca custa 100 unidades e a chave tem 10.000 por dia. Com 12 temas x 5 produtos sao 60 buscas
 * (6.000 unidades) por foto. Por isso o resultado da MESMA consulta feito no mesmo dia e reaproveitado
 * (ver radarProdutos.ts), e "Buscar agora" repetido nao estoura a cota.
 */

export interface VideoDoYoutube {
  titulo: string;
  canal: string | null;
  link: string;
  visualizacoes: number;
}

export interface ProcuraNoYoutube {
  /** Chave do produto na foto: "S:<id da Shopee>" ou "M:<id do ML>". */
  produto: string;
  consulta: string;
  /** Quantos videos entraram na soma (ate 10). */
  videos: number;
  visualizacoes: number;
  maisVisto: VideoDoYoutube | null;
}

const API = 'https://www.googleapis.com/youtube/v3';

export const youtubeLigado = () => !!config.youtubeApiKey;

/** Consulta de busca a partir das palavras do titulo (ja limpas): as 4 primeiras. Pura. */
export function consultaDoProduto(palavras: string[]): string {
  return palavras.slice(0, 4).join(' ');
}

/** Junta a busca (ids e titulos) com as estatisticas (visualizacoes). Pura. */
export function lerYoutube(busca: any, estatisticas: any): VideoDoYoutube[] {
  const views = new Map<string, number>();
  for (const v of estatisticas?.items || []) views.set(String(v?.id), Number(v?.statistics?.viewCount) || 0);
  return (busca?.items || [])
    .map((i: any) => {
      const id = String(i?.id?.videoId || '');
      return {
        titulo: String(i?.snippet?.title || '').trim(),
        canal: i?.snippet?.channelTitle ? String(i.snippet.channelTitle) : null,
        link: `https://www.youtube.com/watch?v=${id}`,
        visualizacoes: views.get(id) ?? 0,
        id,
      };
    })
    .filter((v: any) => v.id)
    .sort((a: any, b: any) => b.visualizacoes - a.visualizacoes)
    .map(({ id: _id, ...v }: any) => v as VideoDoYoutube);
}

export function resumirYoutube(produto: string, consulta: string, videos: VideoDoYoutube[]): ProcuraNoYoutube {
  return {
    produto,
    consulta,
    videos: videos.length,
    visualizacoes: videos.reduce((s, v) => s + v.visualizacoes, 0),
    maisVisto: videos[0] ?? null,
  };
}

/** 10 mil visualizacoes = 12 pontos, 100 mil = 15 (teto). Abaixo de mil nao conta. Pura. */
export function pontosPorVisualizacoes(visualizacoes: number): number {
  return visualizacoes < 1000 ? 0 : Math.min(15, 3 * Math.log10(visualizacoes + 1));
}

async function pedir(caminho: string, params: Record<string, string>): Promise<any> {
  const url = `${API}/${caminho}?${new URLSearchParams({ ...params, key: config.youtubeApiKey }).toString()}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const j: any = await res.json().catch(() => null);
  if (!res.ok) {
    const motivo = j?.error?.errors?.[0]?.reason;
    if (motivo === 'quotaExceeded' || motivo === 'dailyLimitExceeded') throw new Error('cota diária do YouTube esgotada (volta amanhã)');
    throw new Error(j?.error?.message ? `${res.status}: ${String(j.error.message).slice(0, 160)}` : `respondeu ${res.status}`);
  }
  return j;
}

/** Videos dos ultimos `dias` no Brasil para a consulta, os 10 mais vistos. Devolve tambem as respostas cruas (sonda). */
export async function youtubeCru(consulta: string, dias = 30): Promise<{ busca: any; estatisticas: any }> {
  const busca = await pedir('search', {
    part: 'snippet', type: 'video', q: consulta, regionCode: 'BR', relevanceLanguage: 'pt', order: 'viewCount', maxResults: '10',
    publishedAfter: new Date(Date.now() - dias * 24 * 3600 * 1000).toISOString(),
  });
  const ids = (busca?.items || []).map((i: any) => i?.id?.videoId).filter(Boolean);
  const estatisticas = ids.length ? await pedir('videos', { part: 'statistics', id: ids.join(',') }) : { items: [] };
  return { busca, estatisticas };
}

export async function procurarNoYoutube(produto: string, consulta: string): Promise<ProcuraNoYoutube> {
  const { busca, estatisticas } = await youtubeCru(consulta);
  return resumirYoutube(produto, consulta, lerYoutube(busca, estatisticas));
}
