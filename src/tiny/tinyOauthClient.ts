import crypto from 'node:crypto';
import { config } from '../config';
import { logger } from '../logger';
import { clearTinyToken, loadTinyToken, saveTinyToken, StoredTinyToken } from './tinyTokenStore';

/**
 * OAuth2 do Tiny (API v3, baseada em Keycloak).
 *
 * Mesmo desenho do cliente do Mercado Livre, com uma diferenca importante de politica: este
 * servico usa um APLICATIVO PROPRIO do Tiny, separado do que o tiny-pedidos-nf usa. Se os dois
 * compartilhassem o app e o Tiny invalidasse o refresh token anterior a cada renovacao, o servico
 * que emite nota fiscal poderia parar — nao e um risco que valha economizar alguns cliques.
 *
 * As URLs sao configuraveis porque nao consegui confirma-las na documentacao (o Tiny bloqueia
 * leitura automatizada). Os padroes sao os valores conhecidos; se o portal mostrar outros, e so
 * ajustar as variaveis de ambiente sem mexer no codigo.
 */

export class TinyNotAuthenticatedError extends Error {
  constructor() {
    super('Tiny ainda nao autorizado. Acesse /oauth/tiny/login para conectar.');
    this.name = 'TinyNotAuthenticatedError';
  }
}

const pendingStates = new Set<string>();

export function tinyConfigurado(): boolean {
  return !!(config.tinyClientId && config.tinyClientSecret);
}

export function buildTinyAuthorizationUrl(): string {
  const state = crypto.randomBytes(16).toString('hex');
  pendingStates.add(state);
  setTimeout(() => pendingStates.delete(state), 10 * 60 * 1000).unref();

  const url = new URL(config.tinyAuthUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.tinyClientId);
  url.searchParams.set('redirect_uri', config.tinyRedirectUri);
  url.searchParams.set('scope', 'openid');
  url.searchParams.set('state', state);
  return url.toString();
}

export function isValidTinyState(state: string | undefined): boolean {
  if (!state) return false;
  const ok = pendingStates.has(state);
  if (ok) pendingStates.delete(state);
  return ok;
}

function persistir(data: any): StoredTinyToken {
  const now = Date.now();
  const token: StoredTinyToken = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessExpiresAt: now + Number(data.expires_in ?? 3600) * 1000,
    obtainedAt: now,
  };
  saveTinyToken(token);
  return token;
}

async function pedirToken(body: URLSearchParams): Promise<any> {
  const res = await fetch(config.tinyTokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const texto = await res.text();
  let dados: any;
  try {
    dados = texto ? JSON.parse(texto) : {};
  } catch {
    dados = { raw: texto };
  }
  if (!res.ok) {
    const detalhe = dados?.error_description || dados?.error || texto || `HTTP ${res.status}`;
    const e = new Error(`Tiny recusou o token (${res.status}): ${detalhe}`);
    (e as any).codigo = dados?.error ?? null;
    throw e;
  }
  return dados;
}

export async function exchangeTinyCodeForToken(code: string): Promise<StoredTinyToken> {
  return persistir(
    await pedirToken(
      new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: config.tinyClientId,
        client_secret: config.tinyClientSecret,
        redirect_uri: config.tinyRedirectUri,
        code,
      }),
    ),
  );
}

/**
 * Devolve um access token valido, renovando so quando falta pouco pra expirar.
 *
 * A margem e curta (2 min) de proposito: quanto menos renovacoes, menor a chance de conflito com
 * qualquer outro cliente do mesmo usuario no Tiny.
 */
/**
 * v64: o login do Tiny morreu? O Keycloak do Tiny responde 400 invalid_grant com "Token is not active" quando o
 * refresh token expirou (validade curta, ~1 dia sem uso; o tiny-pedidos-nf ja renova a cada 3h por isso). PURA.
 */
export function loginDoTinyMorreu(err: any): boolean {
  return err?.codigo === 'invalid_grant' || /invalid_grant|not active|expired|session not active/i.test(String(err?.message || ''));
}

async function renovar(refreshToken: string): Promise<StoredTinyToken> {
  try {
    return persistir(
      await pedirToken(
        new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: config.tinyClientId,
          client_secret: config.tinyClientSecret,
          refresh_token: refreshToken,
        }),
      ),
    );
  } catch (err: any) {
    logger.warn('[TINY] Falha ao renovar o token:', err?.message || err);
    // Login expirado: limpa e pede reconexao explicita (o painel mostra "Reconectar o Tiny"), em vez de
    // repetir a mesma falha a cada consulta. Antes so "invalid_grant" no texto limpava, e o Tiny manda
    // "Token is not active" na descricao — o login morto ficava parecendo conectado.
    if (loginDoTinyMorreu(err)) {
      clearTinyToken();
      throw new Error('A conexao com o Tiny expirou. Use o botao "Reconectar o Tiny" no painel (ou abra /oauth/tiny/login).');
    }
    throw err;
  }
}

/**
 * Devolve um access token valido, renovando so quando falta pouco pra expirar.
 */
export async function ensureValidTinyToken(): Promise<string> {
  const atual = loadTinyToken();
  if (!atual) throw new TinyNotAuthenticatedError();
  if (Date.now() < atual.accessExpiresAt - 2 * 60 * 1000) return atual.accessToken;
  return (await renovar(atual.refreshToken)).accessToken;
}

/**
 * v64: renova o token a cada 3h mesmo sem uso. Os custos sao lidos uma vez por dia, e nesse intervalo o refresh
 * token do Tiny (~1 dia) expirava — por isso a conexao "caia sozinha". Mesmo desenho do tiny-pedidos-nf.
 */
export function startTinyKeepAlive(intervaloMs = 3 * 60 * 60 * 1000): void {
  const rodar = async () => {
    const atual = loadTinyToken();
    if (!atual || !tinyConfigurado()) return;
    try {
      await renovar(atual.refreshToken);
      logger.info('[TINY] Token renovado (manter a conexao viva).');
    } catch (err: any) {
      logger.warn('[TINY] Nao foi possivel manter a conexao viva:', err?.message || err);
    }
  };
  setInterval(() => rodar().catch(() => undefined), intervaloMs).unref();
  logger.info(`[TINY] Renovacao automatica do token a cada ${Math.round(intervaloMs / 3600000)}h.`);
}

export function getTinyAuthStatus(): { configurado: boolean; authenticated: boolean; expiraEm: string | null } {
  const t = loadTinyToken();
  return {
    configurado: tinyConfigurado(),
    authenticated: !!t,
    expiraEm: t ? new Date(t.accessExpiresAt).toISOString() : null,
  };
}
