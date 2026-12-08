import fs from 'node:fs';
import { FastifyInstance } from 'fastify';
import path from 'node:path';
import { caminhoDaImagemIa, TRILHAS, lerRoteiroGuardado, guardarRoteiro, lerAnuncioCompleto, caminhoDoVideo, lerEstado, lerFicha, listarParaVideos, marcarSituacao, pedirVideo } from '../core/videos';
import { vozPadrao, escreverRoteiro, iaConfigurada, listarVozes, provedorDeVoz, sintetizar, duracaoDoAudio } from '../core/vozVideos';
import { estilosDisponiveis, MAX_IMAGENS_POR_ANUNCIO, apagarImagem, custoPorImagem, gerarImagem, imagemIaConfigurada, listarImagens, modeloDeImagem, EstiloDeImagem } from '../core/imagensVideos';
import os from 'node:os';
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
    const b = (req.body || {}) as { titulo?: string; beneficios?: string[]; comPreco?: boolean; fotos?: string[]; trilha?: string; falas?: string[]; voz?: string };
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      return pedirVideo(itemId, { titulo: String(b.titulo || ''), beneficios: Array.isArray(b.beneficios) ? b.beneficios.map(String) : [], comPreco: !!b.comPreco, fotos: Array.isArray(b.fotos) ? b.fotos.map(String) : undefined, trilha: b.trilha, falas: Array.isArray(b.falas) ? b.falas.map((f) => String(f ?? '')) : undefined, voz: b.voz ? String(b.voz) : undefined });
    } catch (err: any) {
      reply.code(400);
      return { mensagem: err?.message || 'Pedido invalido' };
    }
  });

  // v97: imagens por IA a partir das fotos do anuncio (cena de uso, ambiente, fundo de estudio).
  const infoImagens = () => { const estilos = estilosDisponiveis(); return { ligada: estilos.length > 0, estilos, custo: custoPorImagem(), maximo: MAX_IMAGENS_POR_ANUNCIO, pagoLigado: imagemIaConfigurada(), modelo: modeloDeImagem() }; };
  app.get('/api/videos/:itemId/imagens', async (req) => ({ ...infoImagens(), imagens: listarImagens((req.params as { itemId: string }).itemId) }));
  app.get('/debug/videos/imagens/:itemId', async (req) => ({ ...infoImagens(), imagens: listarImagens((req.params as { itemId: string }).itemId) }));
  app.post('/api/videos/:itemId/imagens', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    const b = (req.body || {}) as { foto?: string; estilo?: string; pedido?: string };
    if (!getMlAuthStatus().authenticated) { reply.code(409); return { mensagem: 'Mercado Livre nao autorizado.' }; }
    try {
      const ficha = await lerFicha(itemId);
      return await gerarImagem(ficha, String(b.foto || ''), String(b.estilo || 'escuro') as EstiloDeImagem, String(b.pedido || ''));
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Nao consegui criar a imagem.' };
    }
  });
  app.get('/api/videos/:itemId/imagens/:id', async (req, reply) => {
    const { itemId, id } = req.params as { itemId: string; id: string };
    const arq = caminhoDaImagemIa(itemId, id);
    if (!listarImagens(itemId).some((x) => x.id === id) || !fs.existsSync(arq)) { reply.code(404); return { mensagem: 'Imagem nao encontrada.' }; }
    reply.header('Content-Type', 'image/png');
    reply.header('Cache-Control', 'private, max-age=86400');
    return reply.send(fs.createReadStream(arq));
  });
  app.delete('/api/videos/:itemId/imagens/:id', async (req) => {
    const { itemId, id } = req.params as { itemId: string; id: string };
    apagarImagem(itemId, id);
    return { ok: true };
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

  // v79: narracao. O que esta disponivel (IA do roteiro, servico de voz e as vozes dele).
  app.get('/api/videos-voz', async () => {
    const provedor = provedorDeVoz();
    let vozes: Awaited<ReturnType<typeof listarVozes>> = [];
    let erro: string | undefined;
    try { vozes = await listarVozes(); } catch (err: any) { erro = err?.message || String(err); }
    return { ia: iaConfigurada(), provedor, vozes, padrao: vozPadrao(), erro };
  });

  // v79: amostra da voz escolhida (uma frase curta), para ouvir na aba antes de gerar.
  app.get('/api/videos-voz/amostra', async (req, reply) => {
    const { voz } = (req.query || {}) as { voz?: string };
    const arq = path.join(os.tmpdir(), `amostra-voz-${Date.now()}.wav`);
    try {
      await sintetizar('Olá! Esta é a voz que vai narrar os vídeos da MCS Brasil.', voz, arq);
      const buf = fs.readFileSync(arq);
      reply.header('Content-Type', buf.subarray(0, 4).toString('latin1') === 'RIFF' ? 'audio/wav' : 'audio/mpeg');
      reply.header('Cache-Control', 'no-store');
      return reply.send(buf);
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Nao consegui gerar a amostra.' };
    } finally {
      fs.rmSync(arq, { force: true });
    }
  });

  // v79: a IA escreve titulo, textos de tela e falas a partir do anuncio. Nada e gerado: so preenche a aba.
  app.post('/api/videos/:itemId/roteiro', async (req, reply) => {
    if (!getMlAuthStatus().authenticated) {
      reply.code(409);
      return { mensagem: 'Mercado Livre nao autorizado.' };
    }
    try {
      const itemId = (req.params as { itemId: string }).itemId;
      // v81: a aba pede o roteiro sozinha ao abrir o anuncio; guardado, so reescreve com { novo: true }
      const novo = !!((req.body || {}) as { novo?: boolean }).novo;
      const guardado = novo ? null : lerRoteiroGuardado(itemId);
      if (guardado) return guardado;
      const a = await lerAnuncioCompleto(itemId);
      const roteiro = await escreverRoteiro(a.ficha, a.descricao, a.atributos);
      guardarRoteiro(itemId, roteiro);
      return roteiro;
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Nao consegui escrever o roteiro.' };
    }
  });

  // v81: teste do roteiro pela IA, sem guardar. /debug/videos/roteiro/:itemId?key=
  app.get('/debug/videos/roteiro/:itemId', async (req) => {
    const out: any = { ia: iaConfigurada() };
    try {
      const a = await lerAnuncioCompleto((req.params as { itemId: string }).itemId);
      out.sugestaoSimples = { titulo: a.ficha.tituloSugerido, beneficios: a.ficha.beneficiosSugeridos };
      out.roteiro = await escreverRoteiro(a.ficha, a.descricao, a.atributos);
    } catch (err: any) { out.erro = err?.message || String(err); }
    return out;
  });

  // v79: teste do servico de voz (gera uma frase e mede). /debug/videos/voz?key=&voz=&texto=
  app.get('/debug/videos/voz', async (req) => {
    const q = (req.query || {}) as { voz?: string; texto?: string };
    const out: any = { provedor: provedorDeVoz(), ia: iaConfigurada() };
    try { out.vozes = await listarVozes(); } catch (err: any) { out.erroVozes = err?.message || String(err); }
    if (!out.provedor) return out;
    const arq = path.join(os.tmpdir(), `teste-voz-${Date.now()}.wav`);
    try {
      await sintetizar(String(q.texto || 'Teste de voz da MCS Brasil. Esta é a narração dos vídeos.').slice(0, 200), q.voz, arq);
      out.bytes = fs.statSync(arq).size;
      out.duracao = await duracaoDoAudio(arq);
    } catch (err: any) {
      out.erro = err?.message || String(err);
    } finally {
      fs.rmSync(arq, { force: true });
    }
    return out;
  });
}
