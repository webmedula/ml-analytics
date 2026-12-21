import fs from 'node:fs';
import { config } from '../config';
import { logger } from '../logger';
import { listarCustosDoProduto, ultimoPrecoDeCusto, type ProdutoNormalizado } from '../tiny/tinyClient';

/**
 * ULTIMO PRECO DE CUSTO DO HISTORICO DO TINY (v122).
 *
 * Pedido do dono (2026-12-21): o custo e sempre o da linha mais recente da aba "custos" do cadastro do produto no
 * Tiny (ex.: Ar Climatizador 24V, 18/12/2026 = R$ 1.865,32), nunca o custo medio. A lista de produtos do Tiny traz
 * so o campo do cadastro, que pode ficar para tras; aqui lemos o historico de cada produto (uma chamada por produto),
 * em segundo plano e no maximo uma vez por dia por produto, e esse valor passa na frente do cadastro.
 */
interface Arquivo {
  porSku: Record<string, { custo: number; data: string | null; produtoId: string; conferidoEm: string }>;
  /** produtos cujo historico veio vazio ou falhou: so tenta de novo depois de 1 dia */
  semHistorico: Record<string, string>;
  /** quando a API respondeu que o recurso nao existe (404): para de tentar por 1 dia */
  indisponivelEm?: string | null;
  ultimoErro?: string | null;
}

const UM_DIA = 86400000;
let dados: Arquivo | null = null;
let rodando = false;

function carregar(): Arquivo {
  if (dados) return dados;
  try {
    if (fs.existsSync(config.ultimosCustosPath)) dados = JSON.parse(fs.readFileSync(config.ultimosCustosPath, 'utf-8'));
  } catch { /* recomeca */ }
  dados = dados ?? { porSku: {}, semHistorico: {} };
  dados.semHistorico = dados.semHistorico ?? {};
  return dados;
}

function salvar(d: Arquivo): void {
  try {
    if (!fs.existsSync(config.dataDir)) fs.mkdirSync(config.dataDir, { recursive: true });
    const tmp = config.ultimosCustosPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(d), 'utf-8');
    fs.renameSync(tmp, config.ultimosCustosPath);
  } catch (err: any) {
    logger.warn('[CUSTOS] Falha ao gravar o ultimo custo:', err?.message || err);
  }
}

/** Troca o custo do cadastro pelo ultimo do historico, quando ha. PURA sobre os dados passados. */
export function aplicarUltimos(
  custos: Record<string, number>, semCusto: string[],
  ultimos: Record<string, { custo: number }> = carregar().porSku,
): { custos: Record<string, number>; semCusto: string[] } {
  const c = { ...custos };
  for (const [k, u] of Object.entries(ultimos)) if (u.custo > 0) c[k] = u.custo;
  return { custos: c, semCusto: semCusto.filter((k) => !(c[k] > 0)) };
}

export function obterUltimos(): Arquivo['porSku'] {
  return carregar().porSku;
}

export function statusUltimos() {
  const d = carregar();
  return { produtosComHistorico: Object.keys(d.porSku).length, semHistorico: Object.keys(d.semHistorico).length, rodando, indisponivelEm: d.indisponivelEm ?? null, ultimoErro: d.ultimoErro ?? null };
}

/** Le em segundo plano o historico dos produtos que ainda nao foram conferidos hoje. `aoTerminar(true)` quando algo mudou. */
export function agendarUltimosCustos(produtos: ProdutoNormalizado[], chave: (sku: string | null) => string | null, aoTerminar?: (mudou: boolean) => void, max = 1500): void {
  if (rodando) return;
  const d = carregar();
  if (d.indisponivelEm && Date.now() - Date.parse(d.indisponivelEm) < UM_DIA) return;
  rodando = true;
  (async () => {
    let feitos = 0, mudou = false, erros404 = 0, ok = 0;
    for (const p of produtos) {
      if (feitos >= max) break;
      const k = chave(p.sku);
      if (!k || !p.id || p.tipo === 'K') continue;
      const u = d.porSku[k];
      if (u && Date.now() - Date.parse(u.conferidoEm) < UM_DIA) continue;
      const s = d.semHistorico[k];
      if (s && Date.now() - Date.parse(s) < UM_DIA) continue;
      feitos++;
      try {
        const r = ultimoPrecoDeCusto(await listarCustosDoProduto(p.id));
        ok++;
        if (r) {
          if (!u || u.custo !== r.custo) mudou = true;
          d.porSku[k] = { custo: r.custo, data: r.data, produtoId: p.id, conferidoEm: new Date().toISOString() };
          delete d.semHistorico[k];
        } else d.semHistorico[k] = new Date().toISOString();
      } catch (err: any) {
        if (err?.status === 429) { await new Promise((res) => setTimeout(res, 5000)); continue; }
        if (err?.status === 404 && ok === 0 && ++erros404 >= 3) {
          d.indisponivelEm = new Date().toISOString();
          d.ultimoErro = 'o Tiny respondeu 404 em /produtos/{id}/custos';
          break;
        }
        d.semHistorico[k] = new Date().toISOString();
        d.ultimoErro = `${err?.status ?? ''} ${err?.message || err}`.trim();
      }
      if (feitos % 50 === 0) salvar(d);
      await new Promise((res) => setTimeout(res, 300));
    }
    salvar(d);
    logger.info(`[CUSTOS] ultimo custo do historico: ${feitos} produto(s) lidos, ${Object.keys(d.porSku).length} com historico.`);
    aoTerminar?.(mudou);
  })()
    .catch((err) => logger.warn('[CUSTOS] Falha no ultimo custo do historico:', err?.message || err))
    .finally(() => { rodando = false; });
}
