import fs from 'node:fs';
import { FastifyInstance } from 'fastify';
import path from 'node:path';
import { TRILHAS, caminhoDoVideo, lerEstado, lerFicha, listarParaVideos, marcarSituacao, pedirVideo } from '../core/videos';
import { getMlAuthStatus } from '../ml/mlOauthClient';

/**
 * v69: aba Vídeos.
 * - GET  /api/videos?limite=20: os que mais vendem (30 dias) + o video de cada um + antes/depois.
 * - GET  /api/videos/:itemId/ficha: titulo, fotos e beneficios sugeridos (do ML) para editar antes de gerar.
 * - POST /api/videos/:itemId/gerar {titulo, beneficios[], comPreco}: entra na fila; a aba acompanha.
 * - GET  /api/videos/:itemId/arquivo: o MP4 (o painel baixa com a chave no cabecalho).
 * - POST /api/videos/:itemId/situacao {situacao: aprovado|publicado|pronto, onde?}
 * - /debug/videos/ficha/:itemId?key=: a ficha como o gerador le.
 */
export async function videosRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/videos', async (req) => {
    const n = Number((req.query as { limite?: string })?.limite);
    return listarParaVideos(Number.isFinite(n) && n > 0 ? Math.min(n, 60) : 20);
  });

  const ficha = async (req: any, reply: any) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      return await lerFicha((req.params as { itemId: string }).itemId);
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Erro ao ler o anuncio' };
    }
  };
  app.get('/api/videos/:itemId/ficha', ficha);
  app.get('/debug/videos/ficha/:itemId', ficha);

  app.post('/api/videos/:itemId/gerar', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    const b = (req.body || {}) as { titulo?: string; beneficios?: string[]; comPreco?: boolean; fotos?: string[]; trilha?: string };
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      return pedirVideo(itemId, { titulo: String(b.titulo || ''), beneficios: Array.isArray(b.beneficios) ? b.beneficios.map(String) : [], comPreco: !!b.comPreco, fotos: Array.isArray(b.fotos) ? b.fotos.map(String) : undefined, trilha: b.trilha });
    } catch (err: any) {
      reply.code(400);
      return { mensagem: err?.message || 'Pedido invalido' };
    }
  });

  app.get('/api/videos/:itemId', async (req) => lerEstado()[(req.params as { itemId: string }).itemId] ?? null);

  app.get('/api/videos/:itemId/arquivo', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    const arq = caminhoDoVideo(itemId);
    if (!fs.existsSync(arq)) {
      reply.code(404);
      return { mensagem: 'Video ainda nao gerado.' };
    }
    reply.header('Content-Type', 'video/mp4');
    reply.header('Content-Disposition', `attachment; filename="video-${itemId}.mp4"`);
    reply.header('Cache-Control', 'no-store');
    return reply.send(fs.createReadStream(arq));
  });

  app.post('/api/videos/:itemId/situacao', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    const b = (req.body || {}) as { situacao?: string; onde?: string };
    if (b.situacao !== 'aprovado' && b.situacao !== 'publicado' && b.situacao !== 'pronto') {
      reply.code(400);
      return { mensagem: 'situacao deve ser aprovado, publicado ou pronto' };
    }
    try {
      return marcarSituacao(itemId, b.situacao, b.onde ? String(b.onde).slice(0, 40) : undefined);
    } catch (err: any) {
      reply.code(400);
      return { mensagem: err?.message || 'Erro' };
    }
  });

  // v78: ouvir a trilha antes de gerar (arquivos proprios em assets/trilhas).
  app.get('/api/videos-trilha/:nome', async (req, reply) => {
    const { nome } = req.params as { nome: string };
    if (!(TRILHAS as readonly string[]).includes(nome)) {
      reply.code(404);
      return { mensagem: 'Trilha desconhecida.' };
    }
    reply.header('Content-Type', 'audio/mp4');
    return reply.send(fs.createReadStream(path.join(__dirname, '..', '..', 'assets', 'trilhas', `${nome}.m4a`)));
  });
}
