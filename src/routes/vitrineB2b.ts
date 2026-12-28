import { FastifyInstance } from 'fastify';
import { anunciosParaVitrine, descricaoDoAnuncio, raioXDoAnuncio } from '../core/vitrineB2b';

/**
 * v68: conteudo dos anuncios para o portal de atacado (mcs-b2b). Somente leitura no ML.
 * - GET /api/vitrine-b2b/anuncios[?fresco=1]: uma entrada por SKU com fotos e arvore de categoria.
 * - GET /api/vitrine-b2b/descricao/:itemId: descricao em texto puro do anuncio.
 * - /debug/vitrine-b2b?key=: resumo (totais e 5 exemplos) para conferir no navegador.
 * - v123: cada SKU traz `embalagem` (peso kg e medidas cm do anuncio) quando o anuncio informa.
 * - v119: /debug/vitrine-b2b/anuncio/:itemId?key=: onde o ML guarda (ou nao) o SKU de um anuncio.
 */
export async function vitrineB2bRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/vitrine-b2b/anuncios', async (req, reply) => {
    try {
      return await anunciosParaVitrine((req.query as { fresco?: string })?.fresco === '1');
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Erro ao ler os anuncios no Mercado Livre' };
    }
  });

  app.get('/api/vitrine-b2b/descricao/:itemId', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    if (!/^[A-Z]{3}\d+$/.test(itemId)) {
      reply.code(400);
      return { mensagem: 'Id de anuncio invalido' };
    }
    try {
      return { itemId, descricao: await descricaoDoAnuncio(itemId) };
    } catch (err: any) {
      if (err?.status === 404) return { itemId, descricao: null };
      reply.code(502);
      return { mensagem: err?.message || 'Erro ao ler a descricao no Mercado Livre' };
    }
  });

  app.get('/debug/vitrine-b2b/anuncio/:itemId', async (req, reply) => {
    const { itemId } = req.params as { itemId: string };
    if (!/^[A-Z]{3}\d+$/.test(itemId)) {
      reply.code(400);
      return { mensagem: 'Id de anuncio invalido (ex.: MLB7487971444)' };
    }
    try {
      return await raioXDoAnuncio(itemId);
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Erro ao ler o anuncio no Mercado Livre' };
    }
  });

  app.get('/debug/vitrine-b2b', async (_req, reply) => {
    try {
      const r = await anunciosParaVitrine();
      return {
        geradoEm: r.geradoEm,
        anuncios: r.anuncios,
        skus: r.itens.length,
        anunciosSemSku: r.semSku,
        skusPeloVinculoDoTiny: r.porVinculo,
        anunciosSemSkuNemLigacao: r.semSkuItens.length,
        exemplosSemSkuNemLigacao: r.semSkuItens.slice(0, 10),
        anunciosRepetidosDoMesmoProduto: r.repetidos,
        anunciosQueViraramProduto: new Set(r.itens.map((i) => i.itemId)).size,
        exemplosPeloVinculo: r.itens.filter((i) => i.origem === 'vinculo').slice(0, 5).map((i) => ({ sku: i.sku, itemId: i.itemId, titulo: i.titulo, preco: i.preco })),
        skusSemFoto: r.itens.filter((i) => !i.fotos.length).length,
        // v123: peso e medidas da embalagem do anuncio (o site usa no frete do Melhor Envio)
        skusComPesoDoAnuncio: r.itens.filter((i) => i.embalagem?.pesoKg != null).length,
        skusComMedidasDoAnuncio: r.itens.filter((i) => i.embalagem?.alturaCm != null && i.embalagem?.larguraCm != null && i.embalagem?.comprimentoCm != null).length,
        exemplosEmbalagem: r.itens.filter((i) => i.embalagem).slice(0, 5).map((i) => ({ sku: i.sku, itemId: i.itemId, embalagem: i.embalagem })),
        exemplos: r.itens.slice(0, 5),
      };
    } catch (err: any) {
      reply.code(502);
      return { mensagem: err?.message || 'Erro ao ler os anuncios no Mercado Livre' };
    }
  });
}
