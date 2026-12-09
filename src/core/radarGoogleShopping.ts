import crypto from 'node:crypto';
import { config } from '../config';

/**
 * GOOGLE SHOPPING NO RADAR DE PRODUTOS (v106): o ranking oficial de mais vendidos do Google.
 *
 * Merchant API, relatorio `best_sellers_product_cluster_view` (o mesmo "Mais vendidos" do Google Merchant Center):
 * para cada categoria do Google, os produtos mais populares do pais na semana, a posicao da semana anterior e se a
 * procura subiu ou caiu. Sem filtro de categoria o Google devolve o ranking de todas as categorias principais; uma
 * consulta por foto, ordenada por posicao, traz os primeiros de cada uma.
 *
 * Acesso: conta de servico do Google Cloud (chave JSON em GOOGLE_MERCHANT_CREDENCIAL) adicionada como usuario do
 * Merchant Center (GOOGLE_MERCHANT_ID) com o acesso "Desempenho e insights". Somente leitura.
 *
 * Nomes dos campos conferidos no documento de descoberta da API (reports_v1, 2026-12-09). O que NAO foi conferido
 * com conta real: se o Brasil tem ranking e os "requisitos minimos" que o Google exige da conta. Se a conta nao
 * tiver acesso, o erro do Google aparece nos detalhes tecnicos e o radar segue com as outras fontes.
 */

export type ProcuraNoGoogle = 'muito_baixa' | 'baixa' | 'media' | 'alta' | 'muito_alta';
export type MudancaNoGoogle = 'subindo' | 'igual' | 'caindo';

export interface ProdutoGoogle {
  titulo: string;
  marca: string | null;
  /** Categoria do ranking (a principal do Google em que a posicao foi calculada). */
  categoria: string | null;
  /** Caminho mais fino do produto, ex.: "Casa e jardim > Cozinha > Utensílios". */
  caminho: string | null;
  categoriaId: string | null;
  posicao: number;
  /** Posicao na semana anterior; null = nao estava no ranking. */
  antes: number | null;
  procura: ProcuraNoGoogle | null;
  mudanca: MudancaNoGoogle | null;
  /** Segunda-feira da semana do ranking (AAAA-MM-DD). */
  semana: string | null;
}

export interface CredencialDoGoogle {
  client_email: string;
  private_key: string;
}

const API = 'https://merchantapi.googleapis.com';
const ESCOPO = 'https://www.googleapis.com/auth/content';
const URL_DO_TOKEN = 'https://oauth2.googleapis.com/token';

/** Aceita o JSON da conta de servico colado direto ou em base64. Pura. */
export function credencialDoGoogle(texto: string): CredencialDoGoogle | null {
  const t = String(texto || '').trim();
  if (!t) return null;
  for (const candidato of [t, (() => { try { return Buffer.from(t, 'base64').toString('utf-8'); } catch { return ''; } })()]) {
    try {
      const j = JSON.parse(candidato);
      if (j?.client_email && j?.private_key) {
        // Em alguns paineis de deploy a quebra de linha da chave chega como "\n" escrito.
        return { client_email: String(j.client_email), private_key: String(j.private_key).replace(/\\n/g, '\n') };
      }
    } catch {
      /* tenta o proximo formato */
    }
  }
  return null;
}

export const googleShoppingLigado = () => !!(config.googleMerchantId && credencialDoGoogle(config.googleMerchantCredencial));

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** JWT (RS256) que a conta de servico troca por um token de acesso. */
export function jwtDaContaDeServico(cred: CredencialDoGoogle, agoraEmSegundos: number): string {
  const cabecalho = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const corpo = b64url(JSON.stringify({ iss: cred.client_email, scope: ESCOPO, aud: URL_DO_TOKEN, iat: agoraEmSegundos, exp: agoraEmSegundos + 3600 }));
  const assinatura = crypto.createSign('RSA-SHA256').update(`${cabecalho}.${corpo}`).sign(cred.private_key);
  return `${cabecalho}.${corpo}.${b64url(assinatura)}`;
}

/** Consulta do ranking semanal do pais, todas as categorias principais (ou uma so), por posicao. Pura. */
export function consultaDosMaisVendidos(pais: string, categoriaId?: string): string {
  const p = String(pais || 'BR').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 2) || 'BR';
  const cat = String(categoriaId || '').replace(/\D/g, '');
  return 'SELECT report_date, report_granularity, report_country_code, report_category_id, rank, previous_rank, ' +
    'relative_demand, previous_relative_demand, relative_demand_change, title, brand, category_l1, category_l2, category_l3 ' +
    `FROM best_sellers_product_cluster_view WHERE report_granularity = 'WEEKLY' AND report_country_code = '${p}'` +
    (cat ? ` AND report_category_id = ${cat}` : '') + ' ORDER BY rank';
}

const PROCURA: Record<string, ProcuraNoGoogle> = { VERY_LOW: 'muito_baixa', LOW: 'baixa', MEDIUM: 'media', HIGH: 'alta', VERY_HIGH: 'muito_alta' };
const MUDANCA: Record<string, MudancaNoGoogle> = { RISER: 'subindo', FLAT: 'igual', SINKER: 'caindo' };

const numero = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
};

/** Resposta do reports:search -> produtos, sem repetido, por posicao. Pura. */
export function lerGoogleShopping(resposta: any): ProdutoGoogle[] {
  const vistos = new Set<string>();
  const out: ProdutoGoogle[] = [];
  for (const linha of resposta?.results || []) {
    const v = linha?.bestSellersProductClusterView;
    const titulo = String(v?.title || '').trim();
    const posicao = numero(v?.rank);
    if (!titulo || !posicao) continue;
    const categoriaId = v?.reportCategoryId != null ? String(v.reportCategoryId) : null;
    const chave = `${categoriaId}|${titulo.toLowerCase()}`;
    if (vistos.has(chave)) continue;
    vistos.add(chave);
    const niveis = [v?.categoryL1, v?.categoryL2, v?.categoryL3].map((x) => String(x || '').trim()).filter(Boolean);
    const d = v?.reportDate;
    out.push({
      titulo,
      marca: v?.brand ? String(v.brand).trim() : null,
      categoria: niveis[0] ?? null,
      caminho: niveis.length ? niveis.join(' > ') : null,
      categoriaId,
      posicao,
      antes: numero(v?.previousRank),
      procura: PROCURA[String(v?.relativeDemand)] ?? null,
      mudanca: MUDANCA[String(v?.relativeDemandChange)] ?? null,
      semana: d?.year && d?.month && d?.day ? `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null,
    });
  }
  return out.sort((a, b) => a.posicao - b.posicao);
}

/** Entrou no ranking nesta semana, ou a procura subiu, ou ganhou 3+ posicoes. Pura. */
export function emAltaNoGoogle(p: Pick<ProdutoGoogle, 'posicao' | 'antes' | 'mudanca'>): boolean {
  return p.antes == null || p.mudanca === 'subindo' || p.antes - p.posicao >= 3;
}

/** Entre os 10 = 12 pontos, entre os 50 = 9, depois 6; mais 5 se esta em alta. Teto 17. Pura. */
export function pontosDoGoogle(p: Pick<ProdutoGoogle, 'posicao' | 'antes' | 'mudanca'>): number {
  return (p.posicao <= 10 ? 12 : p.posicao <= 50 ? 9 : 6) + (emAltaNoGoogle(p) ? 5 : 0);
}

const NOME_DA_PROCURA: Record<ProcuraNoGoogle, string> = { muito_baixa: 'muito baixa', baixa: 'baixa', media: 'média', alta: 'alta', muito_alta: 'muito alta' };

/** Frase do sinal na lista de ideias. Pura. */
export function sinalDoGoogle(p: ProdutoGoogle): string {
  const partes = [`${p.posicao}º mais vendido no Google Shopping${p.categoria ? ` em ${p.categoria}` : ''}`];
  if (p.antes == null) partes.push('entrou no ranking esta semana');
  else if (p.antes !== p.posicao) partes.push(`era ${p.antes}º`);
  if (p.mudanca === 'subindo') partes.push('procura subindo');
  else if (p.mudanca === 'caindo') partes.push('procura caindo');
  else if (p.procura) partes.push(`procura ${NOME_DA_PROCURA[p.procura]}`);
  return partes.join(', ');
}

// ---------------------------------------------------------------- chamadas

let token: { valor: string; ate: number } | null = null;

async function tokenDeAcesso(): Promise<string> {
  if (token && token.ate > Date.now() + 60_000) return token.valor;
  const cred = credencialDoGoogle(config.googleMerchantCredencial);
  if (!cred) throw new Error('credencial do Google (conta de serviço) ausente ou em formato inválido');
  let jwt: string;
  try {
    jwt = jwtDaContaDeServico(cred, Math.floor(Date.now() / 1000));
  } catch {
    throw new Error('a chave privada da conta de serviço do Google não pôde ser lida (confira se o JSON foi colado inteiro)');
  }
  const res = await fetch(URL_DO_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const j: any = await res.json().catch(() => null);
  if (!res.ok || !j?.access_token) throw new Error(`o Google recusou a conta de serviço (${res.status}): ${String(j?.error_description || j?.error || '').slice(0, 160)}`);
  token = { valor: String(j.access_token), ate: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return token.valor;
}

class ErroDoGoogle extends Error {
  constructor(public status: number, mensagem: string) {
    super(mensagem);
  }
}

async function pedir(caminho: string, corpo: unknown): Promise<any> {
  const res = await fetch(`${API}/${caminho}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await tokenDeAcesso()}`, 'content-type': 'application/json' },
    body: JSON.stringify(corpo),
    signal: AbortSignal.timeout(40_000),
  });
  const j: any = await res.json().catch(() => null);
  if (!res.ok) throw new ErroDoGoogle(res.status, `${res.status}: ${String(j?.error?.message || 'sem mensagem').slice(0, 300)}`);
  return j;
}

const conta = () => `accounts/${String(config.googleMerchantId).replace(/\D/g, '')}`;

/** A Merchant API so atende projeto do Google Cloud registrado na conta do Merchant Center. Uma vez basta. */
export async function registrarProjetoNoMerchant(): Promise<unknown> {
  return pedir(`accounts/v1/${conta()}/developerRegistration:registerGcp`, config.googleMerchantEmail ? { developerEmail: config.googleMerchantEmail } : {});
}

/**
 * Ranking semanal mais recente. Se o Google recusar por falta de registro do projeto, registra e tenta de novo
 * (o registro exige que a conta de servico seja administradora no Merchant Center).
 */
export async function googleShoppingCru(quantos: number, categoriaId?: string): Promise<any> {
  const corpo = { query: consultaDosMaisVendidos(config.googleMerchantPais, categoriaId), pageSize: Math.max(1, Math.min(5000, quantos)) };
  try {
    return await pedir(`reports/v1/${conta()}/reports:search`, corpo);
  } catch (err) {
    if (!(err instanceof ErroDoGoogle) || ![401, 403].includes(err.status) || !/regist/i.test(err.message)) throw err;
    try {
      await registrarProjetoNoMerchant();
    } catch (e2) {
      throw new Error(`${err.message} | o registro automático do projeto também falhou: ${e2 instanceof Error ? e2.message : String(e2)}`);
    }
    return pedir(`reports/v1/${conta()}/reports:search`, corpo);
  }
}

export async function maisVendidosDoGoogle(): Promise<ProdutoGoogle[]> {
  const todos = lerGoogleShopping(await googleShoppingCru(config.radarGoogleProdutos));
  const extras: ProdutoGoogle[] = [];
  // Categorias mais finas pedidas a parte (GOOGLE_MERCHANT_CATEGORIAS): uma consulta cada.
  for (const id of config.googleMerchantCategorias) {
    try {
      extras.push(...lerGoogleShopping(await googleShoppingCru(200, id)));
    } catch {
      /* categoria sem ranking: segue com as outras */
    }
  }
  return [...todos, ...extras];
}
