import { FastifyInstance } from 'fastify';
import { consultarOperacao, estadoDaFoto, evolucaoDoAnuncio, sondarAnuncio, tirarFotoDaOperacao } from '../core/operacao';
import { getMlAuthStatus } from '../ml/mlOauthClient';

/**
 * v58: aba Operacao.
 * - GET /api/operacao?dias=7|30: painel geral (periodo contra o anterior) + lista do que precisa de atencao.
 * - GET /api/operacao/anuncio/:itemId?dias=60: evolucao de um anuncio (funil por dia + fotos diarias).
 * - /debug/operacao/foto?key=: tira a foto de hoje agora (normalmente sai sozinha uma vez por dia).
 * - /debug/operacao/ml/:itemId?key=: resposta crua do ML de qualidade e experiencia (conferir o formato).
 */
export async function operacaoRoutes(app: FastifyInstance): Promise<void> {
  const consulta = async (req: any, reply: any) => {
    const n = Number((req.query as { dias?: string })?.dias);
    try {
      return consultarOperacao(Number.isFinite(n) && n > 0 ? n : 7);
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro ao montar a operacao' };
    }
  };
  app.get('/api/operacao', consulta);
  app.get('/debug/operacao', consulta);

  app.get('/api/operacao/anuncio/:itemId', async (req) => {
    const { itemId } = req.params as { itemId: string };
    const n = Number((req.query as { dias?: string })?.dias);
    return evolucaoDoAnuncio(itemId, Number.isFinite(n) && n > 0 ? n : 60);
  });

  // v62: botao "Tirar foto agora" do painel. Comeca em segundo plano (leva alguns minutos) e devolve o andamento.
  app.post('/api/operacao/foto', async (_req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    tirarFotoDaOperacao().catch(() => undefined); // o erro fica em estadoDaFoto().ultimaFalha
    return estadoDaFoto();
  });
  app.get('/api/operacao/foto', async () => estadoDaFoto());

  app.get('/debug/operacao/foto', async (_req, reply) => {
    try {
      return await tirarFotoDaOperacao();
    } catch (err: any) {
      reply.code(500);
      return { mensagem: err?.message || 'Erro na foto' };
    }
  });

  app.get('/debug/operacao/ml/:itemId', async (req) => sondarAnuncio((req.params as { itemId: string }).itemId));
}
