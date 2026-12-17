import { FastifyInstance } from 'fastify';
import { getMlAuthStatus } from '../ml/mlOauthClient';
import { getItemPromotionsRaw, getSalePriceRaw, getSellerPromotionsRaw, sondarCustosDaVenda, sondarDetalheDaOferta } from '../ml/mlClient';
import { getPromocoes, refreshPromocoes } from '../core/promocoes';
import { comLucro, getFichas } from '../core/lucro';
import { logger } from '../logger';
import { bancoDisponivel, ultimasFotosDoAnuncio } from '../db/banco';
import { obterAcompanhamento } from '../core/promocoesAcompanhamentoConsulta';
import { config } from '../config';
import { montarHistoricoPrecos } from '../core/historicoPrecos';
import { buscarHistoricoDeVendas, estadoDaBuscaHistorico } from '../db/ingestao';
import { primeiraVenda, vendasPorMesEPreco } from '../db/banco';
import { diaBrasilia } from '../core/promocoesAcompanhamento';
import { obterAuto, previaAuto, rodarAutoEmSegundoPlano, salvarRegras, zerarSimulacao } from '../core/promocoesAuto';
import { AdesaoBloqueada, aderir, historicoParaPainel, lerHistoricoAdesoes, listarPromocoes, simularAdesao } from '../core/promocoesAdesao';

/**
 * v35: propostas de promocao do ML. v39: adesao pelo painel (simular / aderir).
 * O Gerente so consegue chamar /api/assistente/ferramenta/* (trava em mcs-gerente/src/sistemas.ts),
 * entao estas rotas de escrita ficam fora do alcance dele.
 * /api/* exige x-api-key; /debug/* aceita ?key= (hook em server.ts).
 */
export async function promocoesRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/promocoes', async (req, reply) => {
    const refresh = (req.query as { refresh?: string } | undefined)?.refresh === '1';
    const atual = getPromocoes();
    // v51: cada linha leva o lucro por venda (custo + imposto da ficha do produto).
    const comFicha = (r: NonNullable<ReturnType<typeof getPromocoes>>) => {
      const { vistas: _v, ...resto } = r;
      const fichas = getFichas();
      return { ...resto, itens: comLucro(resto.itens, fichas), lucro: { disponivel: !!fichas, atualizadoEm: fichas?.atualizadoEm ?? null, imposto: fichas?.imposto ?? null } };
    };
    if (atual && !refresh) return comFicha(atual);
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    return comFicha(await refreshPromocoes());
  });

  app.post('/api/promocoes/refresh', async (_req, reply) => {
    refreshPromocoes().catch((err) => logger.warn('[PROMOCOES] Falha no refresh manual:', err?.message || err));
    reply.code(202);
    return { mensagem: 'Varredura de promocoes iniciada.' };
  });

  /** v46: vencendo / ficou sem promocao / sem data de fim (le o historico de fotos; nao chama o ML). */
  app.get('/api/promocoes/acompanhamento', async (req) => {
    const dias = Number((req.query as { dias?: string } | undefined)?.dias);
    return obterAcompanhamento({ dias: Number.isFinite(dias) && dias > 0 ? dias : undefined });
  });

  /** v46: ultimas fotos de um anuncio, pra conferir com a tela do ML. ?n=20 (1 a 100). */
  app.get('/debug/promocoes/fotos/:itemId', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    const n = Math.min(100, Math.max(1, Math.trunc(Number((req.query as { n?: string } | undefined)?.n)) || 20));
    if (!bancoDisponivel()) {
      reply.code(503);
      return { mensagem: 'Banco local indisponivel.' };
    }
    const fotos = ultimasFotosDoAnuncio(itemId.toUpperCase(), n);
    return { itemId: itemId.toUpperCase(), total: fotos.length, fotos };
  });

  /** JSON cru do ML — pra conferir nomes de campo contra a tela do vendedor. */
  app.get('/debug/promocoes/:itemId', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    const { itemId } = req.params as { itemId: string };
    const [item, vendedor, preco] = await Promise.allSettled([getItemPromotionsRaw(itemId), getSellerPromotionsRaw(), getSalePriceRaw(itemId)]);
    const lado = (r: PromiseSettledResult<any>) =>
      r.status === 'fulfilled' ? r.value : { erro: r.reason?.message || String(r.reason), status: r.reason?.status ?? null };
    // v39: tarifa e frete gratis no preco de hoje e no cheio, pra conferir o "voce recebe" com a tela do ML.
    const hoje = preco.status === 'fulfilled' ? Number(preco.value?.amount) : NaN;
    // v45: tarifa tambem em cada preco proposto (precos baixos tem custo fixo por faixa que nao batia).
    const propostos = item.status === 'fulfilled'
      ? item.value.flatMap((p: any) => [Number(p?.price), Math.min(Number(p?.max_discounted_price), Number.isFinite(hoje) ? hoje : Infinity)])
      : [];
    const precos = [hoje, preco.status === 'fulfilled' ? Number(preco.value?.regular_amount) : NaN, ...propostos].filter((n) => Number.isFinite(n) && n > 0).slice(0, 8);
    const custos = await sondarCustosDaVenda(itemId, [...new Set(precos)]).catch((e: any) => ({ erro: e?.message || String(e) }));
    // v42: detalhe de cada oferta/candidata, pra procurar a parte do ML em reais (meli_percentage vem
    // arredondado em 1 casa e a tela mostra centavos diferentes).
    const detalheDasOfertas: Record<string, any> = {};
    if (item.status === 'fulfilled') {
      for (const p of item.value.slice(0, 8)) {
        const ref = p?.ref_id ?? p?.offer_id;
        if (!ref) continue;
        const rota = String(ref).startsWith('CANDIDATE-') ? 'candidates' : 'offers';
        detalheDasOfertas[ref] = await sondarDetalheDaOferta(rota, ref);
      }
    }
    return { itemId, precoDeVenda: lado(preco), custosDaVenda: custos, detalheDasOfertas, promocoesDoAnuncio: lado(item), campanhasDoVendedor: lado(vendedor) };
  });

  // ---------------------------------------------------------------- adesao (v39)
  const semMl = (reply: any): boolean => {
    if (getMlAuthStatus().authenticated) return false;
    reply.code(409).send({ mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' });
    return true;
  };

  /** Promocoes do anuncio relidas agora no ML, com o que pode ser aderido. */
  app.get('/api/promocoes/anuncio/:itemId', async (req, reply) => {
    if (semMl(reply)) return;
    const { itemId } = req.params as { itemId: string };
    try {
      return { itemId: itemId.toUpperCase(), escritaHabilitada: config.promocoesEnabled, promocoes: await listarPromocoes(itemId.toUpperCase()) };
    } catch (err: any) {
      reply.code(err?.status === 404 ? 404 : 500);
      return { mensagem: err?.message || 'Erro ao ler as promocoes do anuncio' };
    }
  });

  /** Simula: rele no ML, monta o pedido e devolve a conta + token. Nao escreve nada. */
  app.post('/api/promocoes/simular', async (req, reply) => {
    if (semMl(reply)) return;
    const b = (req.body as any) || {};
    try {
      return await simularAdesao(b.itemId, { promocaoId: b.promocaoId, tipo: b.tipo, preco: b.preco, estoque: b.estoque });
    } catch (err: any) {
      reply.code(err instanceof AdesaoBloqueada ? 400 : err?.status === 404 ? 404 : 500);
      return { mensagem: err?.message || 'Erro ao simular a adesao' };
    }
  });

  /** Adere de verdade: token da simulacao + confirmacao "ADERIR" + PROMOCOES_ENABLED=true. */
  app.post('/api/promocoes/aderir', async (req, reply) => {
    if (semMl(reply)) return;
    const { token, confirmacao } = (req.body as { token?: string; confirmacao?: string }) || {};
    if (!token) {
      reply.code(400);
      return { mensagem: 'Informe o token da simulacao.' };
    }
    if (confirmacao !== 'ADERIR') {
      reply.code(400);
      return { mensagem: 'Confirmacao ausente. Envie confirmacao: "ADERIR".' };
    }
    try {
      // Recusa do ML volta com 200 + ok:false. Com 502, o proxy na frente do servico trocava o corpo
      // por uma pagina propria e o painel so mostrava "HTTP 502", sem o motivo do ML (2026-11-04).
      const r = await aderir(token);
      return { ok: r.status === 'sucesso', ...r, mensagem: r.status === 'sucesso' ? null : r.erro };
    } catch (err: any) {
      reply.code(err instanceof AdesaoBloqueada ? 409 : 500);
      return { mensagem: err?.message || 'Erro ao aderir' };
    }
  });

  /** Historico com a resposta crua do ML (aceite ou recusa). /debug aceita ?key= no navegador. */
  app.get('/debug/promocoes-adesoes', async () => ({ escritaHabilitada: config.promocoesEnabled, items: lerHistoricoAdesoes().slice(0, 20) }));

  app.get('/api/promocoes/adesoes', async () => ({ escritaHabilitada: config.promocoesEnabled, items: lerHistoricoAdesoes() }));

  /** v85: historico de adesoes para a aba (painel e automatica, aceitas e recusadas, vendas desde entao). */
  app.get('/api/promocoes/historico', async () => historicoParaPainel());

  /** v64: adesao automatica. Regras, ultimas rodadas e a conta de "quanto teria ganhado" no modo simular. */
  app.get('/api/promocoes/auto', async () => obterAuto());

  /** v115: previa da proxima rodada, anuncio por anuncio (o que entra e por que o resto fica de fora). Nao toca no ML. */
  app.get('/api/promocoes/auto/previa', async () => previaAuto());

  /** v64: liga/desliga e regras. Corpo: { simular: bool, ligado: bool, ganhoMinimo, aceitarComDesconto, margemMinimaPct, relampago, maxPorRodada } */
  app.post('/api/promocoes/auto', async (req) => {
    const regras = salvarRegras((req.body as any) || {});
    return { ...obterAuto(), regras };
  });

  /**
   * v64: roda agora com o cache atual (sem esperar a proxima varredura).
   * v87: responde na hora e a rodada segue em segundo plano. Com "Aderir sozinho" ligado, cada adesao
   * rele a oferta no ML; esperar tudo estourava o tempo do proxy e o botao parecia nao fazer nada.
   * O painel acompanha por GET /api/promocoes/auto (rodando, naoRodou, falhou, rodadas[0]).
   */
  app.post('/api/promocoes/auto/rodar', async (_req, reply) => {
    if (semMl(reply)) return;
    rodarAutoEmSegundoPlano();
    reply.code(202);
    return obterAuto();
  });

  /**
   * v89: historico de vendas com e sem promocao por anuncio (ultimos ?meses=, padrao 12), do banco local.
   * Traz tambem o estado da busca de meses antigos no ML.
   */
  app.get('/api/promocoes/historico-precos', async (req, reply) => {
    if (!bancoDisponivel()) {
      reply.code(503);
      return { mensagem: 'Banco local indisponivel.' };
    }
    const meses = Math.min(12, Math.max(1, Math.trunc(Number((req.query as { meses?: string } | undefined)?.meses)) || 12));
    const hoje = diaBrasilia(Date.now());
    const corte = new Date(Date.now() - meses * 30.5 * 86400000).toISOString().slice(0, 7) + '-01';
    const primeira = primeiraVenda();
    const desde = primeira && primeira > corte ? primeira : corte;
    return { ...montarHistoricoPrecos(vendasPorMesEPreco(desde), desde, hoje), meses, busca: estadoDaBuscaHistorico() };
  });

  /** v89: busca no ML os pedidos dos ultimos 12 meses (segundo plano). */
  app.post('/api/promocoes/historico-precos/buscar', async (req, reply) => {
    if (semMl(reply)) return;
    if (!bancoDisponivel()) {
      reply.code(503);
      return { mensagem: 'Banco local indisponivel.' };
    }
    reply.code(202);
    return { busca: buscarHistoricoDeVendas(Number((req.query as { meses?: string } | undefined)?.meses) || 12) };
  });

  app.post('/api/promocoes/auto/zerar-simulacao', async () => {
    zerarSimulacao();
    return obterAuto();
  });
}
