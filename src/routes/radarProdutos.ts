import { FastifyInstance } from 'fastify';
import { pesquisarProduto } from '../core/pesquisaProduto';
import { consultarRadarDeProdutos, salvarTemas, sondarRadarDeProdutos, tirarFotoDoRadar } from '../core/radarProdutos';

/**
 * v67: aba "Radar de produtos" (ideias de produto fora do catalogo da MCS).
 * - GET  /api/radar-produtos?tema=&todos=1: ideias da ultima foto, ja cruzadas e pontuadas.
 * - POST /api/radar-produtos/foto: busca agora, em segundo plano (alguns minutos); o andamento vem no GET.
 * - PUT  /api/radar-produtos/temas { temas: [...] }: troca a lista de temas pesquisados.
 * - /debug/pesquisa-produto?key=&termo=: v107, a pesquisa na hora que o Gerente usa (pesquisar_produto).
 * - /debug/radar-produtos?key=&tema=: resposta crua da Shopee e da AliExpress (conferir formato e credenciais).
 */
export async function radarProdutosRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/radar-produtos', async (req) => {
    const q = (req.query || {}) as { tema?: string; todos?: string; limite?: string };
    return consultarRadarDeProdutos({ tema: q.tema, limite: Number(q.limite), incluirOQueJaVendemos: q.todos === '1' });
  });

  app.post('/api/radar-produtos/foto', async () => {
    tirarFotoDoRadar().catch(() => undefined); // o erro fica em andamento.ultimaFalha
    return consultarRadarDeProdutos({ limite: 1 }).andamento;
  });

  app.put('/api/radar-produtos/temas', async (req, reply) => {
    try {
      return { temas: salvarTemas((req.body as { temas?: unknown } | undefined)?.temas) };
    } catch (err: any) {
      reply.code(400);
      return { mensagem: err?.message || 'Temas inválidos' };
    }
  });

  app.get('/debug/pesquisa-produto', async (req) => pesquisarProduto((req.query as { termo?: string } | undefined)?.termo || 'tapete higienico', 8));

  app.get('/debug/radar-produtos', async (req) => sondarRadarDeProdutos((req.query as { tema?: string } | undefined)?.tema || undefined));
}
