import { FastifyInstance } from 'fastify';
import { config } from '../config';
import { getCatalogCompetition, refreshCatalogCompetition } from '../core/catalogCompetition';
import { getConversion, refreshConversion } from '../core/conversion';
import { getListingRatings, refreshListingRatings } from '../core/listingRatings';
import { datasDisponiveis, serieDoAnuncio, variacao, vendasPorDia } from '../core/history';
import { calcularReposicao } from '../core/replenishmentScan';
import { chaveSku, emparelhar, obterCustos } from '../core/custos';
import { lacunasParaCsv, margemDaVenda } from '../core/margem';
import { montarFila, resumirFila } from '../core/filaRecriacao';
import { getMargem, obterSkusDosAnuncios, reaplicarVinculos, refreshMargem } from '../core/margemScan';
import { importarPlanilhaAnuncios, obterMotivos, obterVinculos, statusVinculos } from '../core/vinculosTiny';
import { amostraAnunciosTiny } from '../tiny/tinyClient';
import { freteNoEnvioDoComprador } from '../core/freteVendedor';
import { obterUltimos, statusUltimos } from '../core/ultimoCusto';
import { listarCustosDoProduto, ultimoPrecoDeCusto } from '../tiny/tinyClient';
import { enviosDoAnuncio, vendasPorPrecoPago } from '../db/banco';
import { getItemsAttributes, getShipmentCost, getShipmentCostsRaw } from '../ml/mlClient';
import { obterDiagnostico, remontarComCustosManuais } from '../core/diagnosticoCustos';
import { lerReais, listarManuais, removerManual, salvarManual } from '../core/custosManuais';
import { lucroDaVenda, obterFichas, refreshFichas } from '../core/lucro';
import { chaveSku as chaveDoSku } from '../core/custos';
import { obterPlano, parametrosDaQuery } from '../core/compras';
import { montarIndice, sugerirCorrespondencia } from '../core/skuMatch';
import { lerPaginacao, procurarSkuNoTiny } from '../tiny/tinyClient';
import { getMlAuthStatus } from '../ml/mlOauthClient';
import {
  debugItemRaw,
  diagnosticarSaleFee,
  getItemsSkus,
  getSellerItemIds,
  getUltimoPedidoBruto,
  getUnansweredQuestions,
  MlQuestion,
  sondarPublicidade,
} from '../ml/mlClient';

// Cache leve das perguntas (mudam com frequencia, mas nao a cada request): 5 min.
let perguntasCache: { total: number; questions: MlQuestion[] } | null = null;
let perguntasCacheAt = 0;
const PERGUNTAS_TTL_MS = 5 * 60 * 1000;

export async function catalogRoutes(app: FastifyInstance): Promise<void> {
  // Responde na hora com o ultimo resultado da varredura de Buy Box. ?refresh=1 forca uma nova
  // varredura e espera por ela (pode demorar: 1 chamada ao ML por anuncio de catalogo).
  app.get('/api/catalog/competition', async (req, reply) => {
    const { refresh } = req.query as { refresh?: string };

    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }

    try {
      if (refresh === '1') return await refreshCatalogCompetition();
      const cached = getCatalogCompetition();
      if (cached) return cached;
      return await refreshCatalogCompetition();
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao analisar concorrencia de catalogo' };
    }
  });

  app.post('/api/catalog/refresh', async (_req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    refreshCatalogCompetition().catch(() => undefined);
    reply.code(202);
    return { ok: true, mensagem: 'Varredura de catalogo iniciada' };
  });

  // Conversao (visitas x vendas), janelas de 30 e 7 dias. Serve o cache; ?refresh=1 força a varredura.
  app.get('/api/conversion', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    const { refresh } = req.query as { refresh?: string };
    try {
      if (refresh === '1') return await refreshConversion();
      const cached = getConversion();
      if (cached) return cached;
      return await refreshConversion();
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao analisar conversao' };
    }
  });

  // Perguntas SEM resposta (exige permissao de Perguntas no app do ML). Cache de 5 min; ?refresh=1 força.
  app.get('/api/questions/pending', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    const { refresh } = req.query as { refresh?: string };
    try {
      const agora = Date.now();
      if (refresh === '1' || !perguntasCache || agora - perguntasCacheAt > PERGUNTAS_TTL_MS) {
        const questions = await getUnansweredQuestions();
        perguntasCache = { total: questions.length, questions };
        perguntasCacheAt = agora;
      }
      return { ...perguntasCache, atualizadoEm: new Date(perguntasCacheAt).toISOString() };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao buscar perguntas' };
    }
  });

  // Diagnostico de NOTAS: para cada anuncio ativo, nota + total de opinioes e a classificacao de
  // "recriar zera ou nao". Somente leitura. Serve o cache; ?refresh=1 força a varredura.
  app.get('/api/ratings', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    const { refresh } = req.query as { refresh?: string };
    try {
      if (refresh === '1') return await refreshListingRatings();
      const cached = getListingRatings();
      if (cached) return cached;
      return await refreshListingRatings();
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao diagnosticar notas dos anuncios' };
    }
  });

  app.post('/api/ratings/refresh', async (_req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    refreshListingRatings().catch(() => undefined);
    reply.code(202);
    return { ok: true, mensagem: 'Varredura de notas iniciada' };
  });

  /** Lista de compra: o que repor, quanto e por que. Le do cache + serie diaria; nao chama o ML. */
  app.get('/api/replenishment', async (_req, reply) => {
    const r = calcularReposicao();
    if (!r) {
      reply.code(409);
      return { mensagem: 'Sem dados de conversao ainda. A varredura roda em background apos conectar.' };
    }
    return r;
  });

  /** Serie diaria de um anuncio: e o que alimenta o mini-grafico e a comparacao de periodos. */
  app.get('/api/history/:itemId', async (req) => {
    const { itemId } = req.params as { itemId: string };
    const { dias } = req.query as { dias?: string };
    const janela = Math.min(400, Math.max(2, Number(dias) || 30));
    const serie = serieDoAnuncio(itemId, janela);
    const porDia = vendasPorDia(serie);

    // Compara a metade recente contra a anterior: e a leitura de "esta subindo ou caindo".
    const meio = Math.floor(porDia.length / 2);
    const antiga = porDia.slice(0, meio);
    const recente = porDia.slice(meio);
    const soma = (l: typeof porDia, campo: 'unidades' | 'liquido') => l.reduce((t, d) => t + d[campo], 0);

    return {
      itemId,
      diasComRegistro: serie.length,
      serie,
      porDia,
      tendencia: porDia.length >= 4
        ? {
            unidades: variacao(soma(recente, 'unidades'), soma(antiga, 'unidades')),
            liquido: variacao(soma(recente, 'liquido'), soma(antiga, 'liquido')),
            comparando: `${recente.length} dia(s) recentes contra ${antiga.length} anteriores`,
          }
        : null,
    };
  });

  /** Quantos dias de serie ja foram acumulados — o painel usa pra explicar o que ainda nao da. */
  app.get('/api/history', async () => {
    const datas = datasDisponiveis();
    return { dias: datas.length, maisRecente: datas[0] ?? null, maisAntigo: datas[datas.length - 1] ?? null };
  });

  /** Pedido mais recente, cru. Serve pra conferir o significado de sale_fee contra um dado real
   * antes de confiar no calculo de liquido. Fora de /api pra abrir direto no navegador. */
  app.get('/debug/order', async (_req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      const pedido = await getUltimoPedidoBruto();
      if (!pedido) return { mensagem: 'Nenhum pedido encontrado.' };
      return {
        dica: 'Confira order_items[].sale_fee: some com unit_price e quantity e compare com o valor real recebido.',
        id: pedido.id,
        date_created: pedido.date_created,
        status: pedido.status,
        total_amount: pedido.total_amount,
        order_items: pedido.order_items,
        payments: pedido.payments,
        shipping: pedido.shipping,
      };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao ler o pedido' };
    }
  });

  /**
   * FILA DE RECRIACAO: os anuncios de nota baixa, com o veredicto tecnico E o dinheiro lado a lado,
   * na ordem em que vale trabalhar. Junta a varredura de notas com a de margem — as duas ja existem;
   * o que faltava era cruzar, porque "recriar zera?" e "compensa recriar?" sao perguntas diferentes.
   */
  app.get('/api/fila', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }

    const notas = getListingRatings();
    if (!notas) {
      reply.code(409);
      return { mensagem: 'A varredura de notas ainda nao rodou. Ela roda em background apos conectar.' };
    }

    try {
      const m = getMargem() ?? (await refreshMargem());
      const dinheiro = new Map(
        m.anuncios.map((a) => [
          a.itemId,
          {
            liquido: a.liquido,
            unidades: a.unidades,
            margem: margemDaVenda(a.liquido, a.custo, a.unidades).margem,
          },
        ]),
      );

      // Todos abaixo do limite entram, INCLUSIVE os de 1 ou 2 opinioes. Antes eles eram cortados
      // por um minimo de opinioes — e sumiam da tela justamente os casos em que recuperar a nota e
      // trivial. Quem tem pouca opiniao aparece com a acao "recuperar por avaliacao", que e a
      // verdade do caso, em vez de nao aparecer.
      const abaixo = notas.items.filter((i) => i.nota != null && i.nota < config.ratingsMinScore);

      const fila = montarFila(abaixo as any, dinheiro, config.ratingsMinScore);
      return {
        criterio: `nota abaixo de ${config.ratingsMinScore}, qualquer numero de opinioes`,
        atualizadoEm: notas.updatedAt ?? null,
        resumo: resumirFila(fila),
        itens: fila,
        nota: 'liquidoEmRisco e o faturamento liquido de 30 dias do anuncio — o que a recriacao poe em risco, nao um prejuizo.',
      };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao montar a fila' };
    }
  });

  /**
   * v50: diagnostico de custos (etapa 1 da analise de custos). Cobertura de custo por faturamento,
   * divergencias no Tiny, kits sem custo, imposto real das notas (via backup), conferencia com a nota
   * de importacao e os 30 produtos que mais faturam. So leitura. ?refresh=1 refaz tudo.
   */
  app.get('/api/custos/diagnostico', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    const { refresh } = req.query as { refresh?: string };
    try {
      return await obterDiagnostico(refresh === '1');
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao montar o diagnostico de custos' };
    }
  });

  /** v54: custos digitados no painel (valem mais que o Tiny; o Tiny nao e alterado). */
  app.get('/api/custos/manuais', async () => ({ manuais: Object.values(listarManuais()) }));

  /** v54: grava um custo manual. Corpo: { tipo: 'sku' | 'anuncio', chave, custo, obs? }. */
  app.post('/api/custos/manual', async (req, reply) => {
    const b = (req.body ?? {}) as { tipo?: string; chave?: string; custo?: unknown; obs?: string };
    const tipo = b.tipo === 'anuncio' ? 'anuncio' : 'sku';
    const custo = lerReais(b.custo);
    try {
      const salvo = salvarManual(tipo, String(b.chave ?? ''), custo, b.obs ?? null);
      return { salvo, diagnostico: await depoisDeMudarCusto() };
    } catch (err: any) {
      reply.code(400);
      return { mensagem: err?.message || 'Nao foi possivel gravar o custo.' };
    }
  });

  /** v54: apaga um custo manual (volta a valer o do Tiny). Corpo: { tipo, chave }. */
  app.post('/api/custos/manual/remover', async (req, reply) => {
    const b = (req.body ?? {}) as { tipo?: string; chave?: string };
    const ok = removerManual(b.tipo === 'anuncio' ? 'anuncio' : 'sku', String(b.chave ?? ''));
    if (!ok) { reply.code(404); return { mensagem: 'Esse custo manual nao existe.' }; }
    return { removido: true, diagnostico: await depoisDeMudarCusto() };
  });

  /**
   * v51: fichas de lucro (custo unitario + % de imposto) — a fonte unica que a Central de Ocorrencias,
   * a aba Promocoes e o Gerente leem. ?skus=A,B filtra; ?refresh=1 refaz.
   */
  app.get('/api/custos/fichas', async (req, reply) => {
    const { skus, refresh } = req.query as { skus?: string; refresh?: string };
    try {
      const f = await obterFichas(refresh === '1');
      const pedidos = skus ? skus.split(',').map((s) => chaveDoSku(s)).filter((s): s is string => !!s) : null;
      const porSku = pedidos ? Object.fromEntries(pedidos.map((k) => [k, f.porSku[k] ?? { sku: k, custoUnitario: null, impostoPct: f.imposto.percentualGeral, impostoOrigem: f.imposto.percentualGeral != null ? 'geral' : null }])) : f.porSku;
      return { atualizadoEm: f.atualizadoEm, imposto: f.imposto, porSku, ...(pedidos ? {} : { porItem: f.porItem }) };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao montar as fichas de lucro' };
    }
  });

  /**
   * v51: lucro de uma venda pelo mesmo calculo das promocoes. ?sku= (ou ?itemId=) &preco= &recebe= (o que o ML
   * deposita: preco + parte do ML − tarifa − frete) &unidades=1.
   */
  app.get('/api/custos/lucro', async (req, reply) => {
    const q = req.query as { sku?: string; itemId?: string; preco?: string; recebe?: string; unidades?: string };
    const f = await obterFichas().catch(() => null);
    if (!f) { reply.code(503); return { mensagem: 'Fichas de lucro ainda nao montadas.' }; }
    const k = chaveDoSku(q.sku) ?? (q.itemId ? f.porItem[q.itemId] : undefined) ?? null;
    const ficha = k ? f.porSku[k] ?? null : null;
    const num = (v?: string) => (v == null || v === '' ? null : Number(String(v).replace(',', '.')));
    const preco = num(q.preco), recebe = num(q.recebe), unidades = Math.max(1, Math.trunc(Number(q.unidades) || 1));
    return { sku: k, ficha, ...lucroDaVenda(recebe, preco, ficha, unidades) };
  });

  /**
   * v51: planejamento de compras por produto (todos os canais): estoque do Tiny, vendas das notas do
   * backup, prazo de importacao. ?prazo=&cobertura=&seguranca=&excesso= em dias; ?refresh=1 recoleta.
   * So leitura. Nao depende do login do ML.
   */
  app.get('/api/compras', async (req) => {
    const q = req.query as Record<string, unknown>;
    return obterPlano(parametrosDaQuery(q), q.refresh === '1');
  });

  /** v53: SKU e titulo de cada anuncio ativo (sem custo, sem vendas). Leve; cache de 6h; ?refresh=1 recoleta. */
  app.get('/api/skus', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    const { refresh } = req.query as { refresh?: string };
    try {
      return await obterSkusDosAnuncios(refresh === '1');
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao ler o SKU dos anuncios' };
    }
  });

  /** Margem + lacunas de cadastro, por anuncio. Serve o cache; ?refresh=1 força a varredura. */
  app.get('/api/margem', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado. Acesse /oauth/ml/login para conectar.' };
    }
    const { refresh } = req.query as { refresh?: string };
    try {
      if (refresh === '1') return await refreshMargem();
      return getMargem() ?? (await refreshMargem());
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao calcular margem' };
    }
  });

  /**
   * SUGESTOES de correspondencia pros SKUs que nao existem no Tiny. Nao altera nada em lugar
   * nenhum: devolve o par proposto, o motivo e a confianca, pra pessoa confirmar. Aplicar sozinho
   * um custo de outro produto seria erro invisivel — nao da erro, so estraga a margem.
   */
  app.get('/debug/sugestoes-sku', async (_req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      const r = getMargem() ?? (await refreshMargem());
      const custos = await obterCustos();
      const indice = montarIndice([...Object.keys(custos.custos), ...custos.semCusto], custos.custos);

      const divergentes = r.anuncios.filter((a) => a.estado === 'fora_do_tiny' && a.sku);
      const sugestoes = divergentes.map((a) => {
        const s = sugerirCorrespondencia(a.sku!, indice);
        return {
          itemId: a.itemId,
          titulo: a.titulo.slice(0, 60),
          liquido: a.liquido,
          ...(s ?? {
            skuDoMl: a.sku!,
            skuSugerido: null,
            custo: null,
            confianca: null,
            motivo: 'Nenhuma correspondencia plausivel no Tiny.',
          }),
        };
      });

      const porConfianca = (c: string) => sugestoes.filter((s) => s.confianca === c).length;
      const dinheiro = (c: string) =>
        Math.round(sugestoes.filter((s) => s.confianca === c).reduce((t, s) => t + s.liquido, 0) * 100) / 100;

      return {
        veredicto:
          `${porConfianca('alta')} correspondencia(s) de confianca alta, ${porConfianca('media')} media, ` +
          `${porConfianca('baixa')} baixa, ${sugestoes.filter((s) => !s.skuSugerido).length} sem sugestao. ` +
          'Nada foi alterado — confira antes de aplicar.',
        liquidoDestravavel: { alta: dinheiro('alta'), media: dinheiro('media'), baixa: dinheiro('baixa') },
        sugestoes: sugestoes.sort((a, b) => b.liquido - a.liquido),
      };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao sugerir correspondencias' };
    }
  });

  /**
   * A lista de lacunas em CSV. Cadastro se corrige em planilha, com filtro e varias abas abertas —
   * nao rolando um dashboard. Protegida como as demais rotas de diagnostico (use ?key=).
   */
  /**
   * v66: produto do Tiny vinculado a cada anuncio (descoberto pelos pedidos). ?itemId=MLB... mostra um so;
   * ?refazer=1 manda procurar de novo agora (em segundo plano).
   */
  /**
   * v95: busca qualquer anuncio ativo na lista de custos (MLB, SKU ou parte do titulo) e mostra de onde veio o custo.
   * Sem ?q= devolve os 100 primeiros por faturamento.
   */
  app.get('/api/custos/anuncios', async (req, reply) => {
    const q = String((req.query as { q?: string }).q ?? '').trim().toUpperCase();
    try {
      const m = getMargem() ?? (await refreshMargem());
      const vinculos = obterVinculos();
      const motivos = obterMotivos();
      const lista = m.anuncios.filter((a) => !q || a.itemId.includes(q) || String(a.skuDoMl ?? '').toUpperCase().includes(q) || String(a.sku ?? '').toUpperCase().includes(q) || a.titulo.toUpperCase().includes(q));
      return {
        total: lista.length,
        anuncios: lista.slice(0, 100).map((a) => {
          const v = vinculos[a.itemId];
          const variacoes = Object.values(vinculos).filter((x) => x.itemId.startsWith(a.itemId + '#'));
          return {
            itemId: a.itemId, titulo: a.titulo, skuNoAnuncio: a.skuDoMl ?? a.sku, produtoTiny: v ? (v.sku ?? v.descricao) : variacoes.length ? variacoes.map((x) => x.sku ?? x.descricao).join(' / ') : null,
            vinculadoNoTiny: !!a.vinculadoNoTiny, custo: a.custo, custoOrigem: a.custoOrigem ?? null, estado: a.estado, unidades: a.unidades,
            motivoSemVinculo: v || variacoes.length ? null : motivos[a.itemId] ?? null,
          };
        }),
      };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || String(err) };
    }
  });

  /** v90: primeira pagina crua de /anuncios no Tiny (para conferir o formato da API em producao). */
  app.get('/debug/tiny-anuncios', async () => ({ status: statusVinculos(), amostra: await amostraAnunciosTiny() }));

  /**
   * v90: importa a planilha exportada da tela Cadastros > Anuncios do Tiny (CSV). Corpo: { texto }.
   * Serve quando a API de anuncios do Tiny nao responde.
   */
  app.post('/api/custos/vinculos/planilha', async (req, reply) => {
    const b = (req.body ?? {}) as { texto?: string };
    try {
      const r = importarPlanilhaAnuncios(String(b.texto ?? ''));
      await reaplicarVinculos();
      return { ...r, diagnostico: await obterDiagnostico().catch(() => null) };
    } catch (err: any) {
      reply.code(400);
      return { mensagem: err?.message || 'Nao foi possivel ler a planilha.' };
    }
  });

  // v122: ultimo preco de custo do historico do Tiny para um SKU (conferir contra a aba "custos" do cadastro)
  app.get('/debug/tiny-custos', async (req, reply) => {
    const { sku } = req.query as { sku?: string };
    const k = chaveDoSku(sku);
    if (!k) { reply.code(400); return { mensagem: 'Informe ?sku=...' }; }
    const achado = await procurarSkuNoTiny(k).catch((e: any) => ({ erro: e?.message || String(e) }));
    const id = (achado as any)?.id ?? obterUltimos()[k]?.produtoId ?? null;
    const historico = id ? await listarCustosDoProduto(id).catch((e: any) => ({ erro: e?.message || String(e), status: e?.status ?? null })) : null;
    return { sku: k, produtoId: id, noCadastro: achado, historicoDoTiny: historico, ultimoLido: historico ? ultimoPrecoDeCusto(historico) : null, guardado: obterUltimos()[k] ?? null, status: statusUltimos() };
  });

  // v103: vendas do anuncio por preco pago (30 dias), para conferir a coluna Promocoes 30d
  app.get('/debug/promocoes-anuncio', async (req) => {
    const { itemId } = req.query as { itemId?: string };
    const id = (itemId || '').trim().toUpperCase();
    try {
      const vendas = vendasPorPrecoPago(30, id || undefined);
      return id ? { itemId: id, vendas } : { linhas: vendas.length, comPrecoCheio: vendas.filter((v) => v.precoCheio != null).length, amostra: vendas.slice(0, 30) };
    } catch (err: any) {
      return { erro: err?.message || String(err) };
    }
  });

  // v100: frete que o ML cobra do vendedor num anuncio (inclusive com envio por conta do comprador).
  app.get('/debug/frete-anuncio', async (req, reply) => {
    const { itemId } = req.query as { itemId?: string };
    const id = (itemId || '').trim().toUpperCase();
    if (!id) { reply.code(400); return { mensagem: 'Informe ?itemId=MLB...' }; }
    if (!getMlAuthStatus().authenticated) { reply.code(409); return { mensagem: 'Mercado Livre nao autorizado.' }; }
    const [item] = await getItemsAttributes([id]).catch(() => [] as any[]);
    const conv = getConversion()?.items.find((x) => x.itemId === id) ?? null;
    let envios: ReturnType<typeof enviosDoAnuncio> = [];
    try { envios = enviosDoAnuncio(id, 5); } catch { /* sem banco */ }
    const custos = [];
    for (const e of envios) custos.push({ ...e, fretePorUnidadeGravado: e.frete != null ? Math.round((e.frete / e.quantidade) * 100) / 100 : null, lidoAgora: await getShipmentCost(e.shipmentId), respostaDoMl: await getShipmentCostsRaw(e.shipmentId) });
    return {
      itemId: id,
      envio: item?.shipping ?? null,
      preco: item?.price ?? null,
      freteUsado: freteNoEnvioDoComprador(id),
      vendas30: conv ? { unidades: conv.vendas30, frete: conv.frete30 } : null,
      ultimosEnvios: custos,
    };
  });

  app.get('/debug/vinculos-tiny', async (req, reply) => {
    const { itemId, refazer } = req.query as { itemId?: string; refazer?: string };
    if (refazer === '1') {
      if (!getMlAuthStatus().authenticated) {
        reply.code(409);
        return { mensagem: 'Mercado Livre nao autorizado.' };
      }
      void refreshMargem(500, 30, true).catch(() => null);
    }
    const vinculos = obterVinculos();
    const m = getMargem();
    const linha = (id: string) => {
      const a = m?.anuncios.find((x) => x.itemId === id);
      return { itemId: id, skuNoAnuncio: a?.skuDoMl ?? null, vinculo: vinculos[id] ?? null, variacoes: Object.values(vinculos).filter((v) => v.itemId.startsWith(id + '#')), motivoSemVinculo: obterMotivos()[id] ?? null, skuUsado: a?.sku ?? null, estado: a?.estado ?? null, custo: a?.custo ?? null };
    };
    if (itemId) return linha(itemId.trim().toUpperCase());
    return {
      status: statusVinculos(),
      usadosNaMargem: m ? m.anuncios.filter((a) => a.vinculadoNoTiny).length : null,
      diferentes: Object.values(vinculos)
        .filter((v) => { const a = m?.anuncios.find((x) => x.itemId === v.itemId); return !a || (a.skuDoMl ?? '').trim().toUpperCase() !== (v.sku ?? '').trim().toUpperCase(); })
        .map((v) => linha(v.itemId)),
    };
  });

  app.get('/debug/lacunas.csv', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    const { estado } = req.query as { estado?: string };
    try {
      const r = getMargem() ?? (await refreshMargem());
      const lista = estado ? r.anuncios.filter((a) => a.estado === estado) : r.anuncios;
      reply.header('content-type', 'text/csv; charset=utf-8');
      reply.header('content-disposition', 'attachment; filename="lacunas-cadastro.csv"');
      return lacunasParaCsv(lista);
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao gerar o CSV' };
    }
  });

  /**
   * SONDA DE MARGEM: cruza os anuncios ativos do ML com o custo do Tiny e diz, em numero, quantos
   * anuncios teriam margem calculavel. E o que decide se vale construir a coluna de margem — e, se
   * nao valer, aponta exatamente onde esta o buraco: SKU faltando no anuncio, SKU divergente entre
   * os sistemas, ou custo nao cadastrado. Somente leitura nos dois lados.
   */
  app.get('/debug/margem', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    const { itens } = req.query as { itens?: string };
    const max = Math.min(500, Math.max(5, Number(itens) || 60));

    try {
      const ids = await getSellerItemIds(max, false);
      const skus = await getItemsSkus(ids);
      const custos = await obterCustos();

      const lista = [...skus.entries()].map(([itemId, s]) => ({ itemId, ...s }));
      const resumo = emparelhar(lista.map((l) => l.sku), custos.custos, custos.semCusto);

      const estado = (sku: string | null): string => {
        const chave = chaveSku(sku);
        if (!chave) return 'sem SKU no anuncio';
        if (custos.custos[chave] != null) return 'com custo';
        if (custos.semCusto.includes(chave)) return 'sem custo no Tiny';
        return 'SKU nao existe no Tiny';
      };

      // Antes de acusar divergencia de cadastro, confirmar que a varredura leu o catalogo inteiro
      // e perguntar ao Tiny pelos codigos que "nao existem". Errar isso manda o usuario procurar
      // problema no lugar errado.
      const paginacao = await lerPaginacao().catch(() => null);
      const ausentes = lista
        .filter((l) => {
          const chave = chaveSku(l.sku);
          return chave && custos.custos[chave] == null && !custos.semCusto.includes(chave);
        })
        .slice(0, 3);
      const conferencia = [];
      for (const a of ausentes) conferencia.push(await procurarSkuNoTiny(a.sku!));

      const total = lista.length || 1;
      const pct = Math.round((resumo.comCusto / total) * 100);
      let veredicto: string;
      if (resumo.comCusto === 0) {
        veredicto =
          'Nenhum anuncio da amostra fecha custo. Antes de construir margem, resolver o elo que estiver zerado ' +
          'abaixo: sem SKU = preencher no anuncio; SKU nao existe = os codigos divergem entre ML e Tiny; sem custo = cadastro.';
      } else if (pct < 50) {
        veredicto = `${resumo.comCusto} de ${lista.length} anuncios (${pct}%) tem custo. Da pra construir a margem, mas ela vai aparecer em menos da metade dos anuncios — o painel precisa dizer quando o numero nao existe, em vez de mostrar margem cheia.`;
      } else {
        veredicto = `${resumo.comCusto} de ${lista.length} anuncios (${pct}%) tem custo. Cobertura boa pra usar margem como metrica principal.`;
      }

      const totalNoTiny = Number(paginacao?.total ?? paginacao?.totalRegistros ?? NaN);
      const varreduraCompleta = Number.isFinite(totalNoTiny) ? custos.produtosLidos >= totalNoTiny : null;
      const achadosNaConferencia = conferencia.filter((c) => c.encontrado).length;

      let alerta: string | null = null;
      if (varreduraCompleta === false) {
        alerta =
          `A varredura leu ${custos.produtosLidos} de ${totalNoTiny} produtos do Tiny. Os "SKU nao existe" ` +
          'provavelmente sao produtos que eu nao alcancei, nao divergencia de cadastro. Corrigir a leitura antes de mexer em cadastro.';
      } else if (achadosNaConferencia > 0) {
        alerta =
          `${achadosNaConferencia} dos SKUs marcados como ausentes FORAM encontrados perguntando direto ao Tiny. ` +
          'A varredura esta deixando produto pra tras (filtro ou paginacao) — o problema e meu, nao do seu cadastro.';
      }

      return {
        veredicto,
        alerta,
        anunciosNaAmostra: lista.length,
        ...resumo,
        custoDoTiny: {
          produtosLidos: custos.produtosLidos,
          totalNoTiny: Number.isFinite(totalNoTiny) ? totalNoTiny : null,
          varreduraCompleta,
          paginacao,
          skusComCusto: Object.keys(custos.custos).length,
          skusSemCusto: custos.semCusto.length,
          atualizadoEm: custos.atualizadoEm,
        },
        conferenciaDeAusentes: conferencia,
        exemplos: lista.slice(0, 15).map((l) => ({
          itemId: l.itemId,
          titulo: (l.title || '').slice(0, 60),
          sku: l.sku,
          origemDoSku: l.origem,
          estado: estado(l.sku),
          custo: chaveSku(l.sku) ? custos.custos[chaveSku(l.sku)!] ?? null : null,
        })),
      };
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro na sonda de margem' };
    }
  });

  /** Descobre quais rotas de publicidade respondem NESTA conta, antes de construir em cima delas. */
  app.get('/debug/ads', async (_req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      return await sondarPublicidade();
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro na sonda de publicidade' };
    }
  });

  /** Decide, com os pedidos reais da conta, se sale_fee e por unidade ou pela linha inteira. */
  app.get('/debug/sale-fee', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    const { dias } = req.query as { dias?: string };
    try {
      return await diagnosticarSaleFee(Math.min(365, Math.max(1, Number(dias) || 90)));
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro no diagnostico de comissao' };
    }
  });

  // DIAGNOSTICO TEMPORARIO (fora de /api, abre direto no navegador): mostra o JSON cru do ML pra
  // um anuncio, pra descobrir onde mora a identidade do vendedor vencedor. Remover depois de ajustar.
  app.get('/debug/catalog/:itemId', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      return await debugItemRaw((req.params as { itemId: string }).itemId);
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro no diagnostico' };
    }
  });
}

/** v54: custo manual mudou: remonta o diagnostico e as fichas de lucro (promocoes, Gerente, Central). */
async function depoisDeMudarCusto(): Promise<unknown> {
  const d = await remontarComCustosManuais().catch(() => null);
  refreshFichas().catch(() => undefined);
  return d;
}
