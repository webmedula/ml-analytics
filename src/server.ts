import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { config } from './config';
import { logger } from './logger';
import { healthRoutes } from './routes/health';
import { mlOauthRoutes } from './routes/mlOauth';
import { catalogRoutes } from './routes/catalog';
import { tinyOauthRoutes } from './routes/tinyOauth';
import { telegramRoutes } from './routes/telegram';
import { dadosRoutes } from './routes/dados';
import { assistenteRoutes } from './routes/assistente';
import { promocoesRoutes } from './routes/promocoes';
import { mercadoRoutes } from './routes/mercado';
import { operacaoRoutes } from './routes/operacao';
import { videosRoutes } from './routes/videos';
import { vitrineB2bRoutes } from './routes/vitrineB2b';
import { radarProdutosRoutes } from './routes/radarProdutos';

export function buildServer() {
  const app = Fastify({ logger: false });

  // Trata corpo JSON vazio como ausente (POST sem body pra disparar acao) em vez de erro.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = (body as string).trim();
    if (!text) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(text));
    } catch (err) {
      (err as any).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  app.register(fastifyStatic, {
    root: path.join(__dirname, '..', 'public'),
    prefix: '/',
    // v65: o painel (HTML) nunca fica em cache. Depois de um deploy o navegador continuava mostrando
    // a pagina antiga (com a versao nova no topo, que vem do /health), sem o bloco novo (2026-12-04).
    setHeaders: (res, caminho) => {
      if (caminho.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    },
  });

  /**
   * Protege /api/* E /debug/* (rotas de /oauth/* e /health ficam livres, porque o ML e o Tiny
   * precisam alcancar o callback).
   *
   * O /debug/ ficou de fora ate agora e isso era um furo de verdade: o dominio e publico, e essas
   * rotas devolvem pedidos, comissao, custo e margem. Quem soubesse o endereco lia o resultado
   * financeiro da operacao sem nenhuma credencial.
   *
   * Como /debug/ existe pra ser aberto no navegador, aceita a chave tambem por `?key=` — cabecalho
   * nao da pra digitar na barra de endereco. Query string vaza mais facil (historico, log de
   * proxy), entao vale so pras rotas de diagnostico; /api/ continua exigindo o cabecalho.
   */
  app.addHook('onRequest', async (req, reply) => {
    // O webhook do Telegram nao passa por aqui: quem chama e o Telegram, que nao manda
    // cabecalho nosso. A trava dele e o segredo no proprio caminho da rota.
    if (req.url.startsWith('/telegram/webhook/')) return;
    const ehApi = req.url.startsWith('/api/');
    const ehDebug = req.url.startsWith('/debug/');
    if (!ehApi && !ehDebug) return;
    if (!config.serviceApiKey) return;

    const doCabecalho = req.headers['x-api-key'];
    if (doCabecalho === config.serviceApiKey) return;

    if (ehDebug) {
      const daQuery = (req.query as { key?: string } | undefined)?.key;
      if (daQuery === config.serviceApiKey) return;
      reply.code(401).send({ mensagem: 'Rota de diagnostico protegida. Acrescente ?key=SUA_SERVICE_API_KEY na URL.' });
      return;
    }

    reply.code(401).send({ mensagem: 'x-api-key invalida ou ausente' });
  });

  app.register(healthRoutes);
  app.register(mlOauthRoutes);
  app.register(catalogRoutes);
  app.register(tinyOauthRoutes);
  app.register(telegramRoutes);
  app.register(dadosRoutes);
  // v34: ferramentas do assistente expostas pro mcs-gerente (bot do Telegram em servico proprio).
  app.register(assistenteRoutes);
  // v35: propostas de promocao do ML (leitura).
  app.register(promocoesRoutes);
  app.register(mercadoRoutes);
  // v58: metricas dos anuncios por dia (aba Operacao).
  app.register(operacaoRoutes);
  app.register(videosRoutes);
  // v67: radar de produtos (Shopee + AliExpress + ML).
  app.register(radarProdutosRoutes);
  // v68: fotos, categoria e descricao dos anuncios para o portal de atacado
  app.register(vitrineB2bRoutes);

  app.setErrorHandler((err, _req, reply) => {
    logger.error('Erro nao tratado:', err.message, err.stack);
    const status = (err as any).status || 500;
    reply.code(status).send({ mensagem: err.message || 'Erro interno' });
  });

  return app;
}
