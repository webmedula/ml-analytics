import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../config';
import { estilosDisponiveis, apagarImagem, gerarImagem, imagemIaConfigurada, lerImagemDaResposta, listarImagens, montarPedidoDeImagem } from './imagensVideos';
import { caminhoDaImagemIa, FichaDoVideo } from './videos';

describe('v97: imagens por IA para os videos', () => {
  it('o pedido manda manter o produto e proibe texto', () => {
    const p = montarPedidoDeImagem('uso', 'Sensor "TPMS"\nOnix', 'num carro  prata');
    expect(p).toContain('Sensor  TPMS  Onix');
    expect(p).toMatch(/EXACTLY as it is/);
    expect(p).toMatch(/Do not add any text/);
    expect(p).toMatch(/never a face/);
    expect(p).toContain('num carro prata');
    expect(montarPedidoDeImagem('estudio', 'X')).toMatch(/seamless light neutral background/);
  });
  it('acha a imagem nos dois formatos de resposta', () => {
    const dado = Buffer.alloc(2000, 7).toString('base64');
    expect(lerImagemDaResposta({ candidates: [{ content: { parts: [{ text: 'ok' }, { inlineData: { data: dado } }] } }] })!.length).toBe(2000);
    expect(lerImagemDaResposta({ candidates: [{ content: { parts: [{ inline_data: { data: dado } }] } }] })!.length).toBe(2000);
    expect(lerImagemDaResposta({ candidates: [{ content: { parts: [{ text: 'nao posso' }] } }] })).toBeNull();
  });

  describe('com um servico de mentira', () => {
    const antes = { dir: config.dataDir, chave: process.env.GEMINI_API_KEY, url: process.env.GEMINI_URL };
    let srv: http.Server;
    let modo: 'ok' | 'recusa' = 'ok';
    let pedido: any = null;
    const ficha = (porta: number): FichaDoVideo => ({ itemId: 'MLB1', titulo: 'Lanterna', tituloSugerido: 'Lanterna', preco: null, permalink: null, status: null, fotos: [`http://127.0.0.1:${porta}/foto.jpg`], beneficiosSugeridos: [], videoNoAnuncio: null });
    let porta = 0;
    beforeAll(async () => {
      (config as { dataDir: string }).dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'imagens-ia-'));
      srv = http.createServer((req, res) => {
        if (req.url === '/foto.jpg') { res.writeHead(200, { 'content-type': 'image/jpeg' }); res.end(Buffer.alloc(5000, 1)); return; }
        let corpo = '';
        req.on('data', (d) => { corpo += d; });
        req.on('end', () => {
          pedido = { url: req.url, chave: req.headers['x-goog-api-key'], corpo: JSON.parse(corpo) };
          res.writeHead(modo === 'ok' ? 200 : 400, { 'content-type': 'application/json' });
          res.end(JSON.stringify(modo === 'ok' ? { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: Buffer.alloc(3000, 9).toString('base64') } }] } }] } : { error: { message: 'API key not valid' } }));
        });
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      porta = (srv.address() as { port: number }).port;
      process.env.GEMINI_API_KEY = 'chave-de-teste';
      process.env.GEMINI_URL = `http://127.0.0.1:${porta}/v1`;
    });
    afterAll(() => {
      srv.close();
      (config as { dataDir: string }).dataDir = antes.dir;
      if (antes.chave === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = antes.chave;
      if (antes.url === undefined) delete process.env.GEMINI_URL; else process.env.GEMINI_URL = antes.url;
    });

    it('gera, guarda, lista e apaga', async () => {
      expect(imagemIaConfigurada()).toBe(true);
      const f = ficha(porta);
      const nova = await gerarImagem(f, f.fotos[0], 'uso');
      expect(pedido.url).toBe('/v1/models/gemini-nano-banana-2.1:generateContent');
      expect(pedido.chave).toBe('chave-de-teste');
      expect(pedido.corpo.contents[0].parts[1].inline_data.mime_type).toBe('image/jpeg');
      expect(pedido.corpo.generationConfig.imageConfig).toEqual({ aspectRatio: '1:1', imageSize: '1K' });
      expect(fs.statSync(caminhoDaImagemIa('MLB1', nova.id)).size).toBe(3000);
      expect(listarImagens('MLB1').map((x) => x.id)).toEqual([nova.id]);
      apagarImagem('MLB1', nova.id);
      expect(listarImagens('MLB1')).toEqual([]);
    });
    it('sem custo: recorta no proprio servidor, sem chamar o Google', async () => {
      const falso = path.join(config.dataDir, 'python-falso.sh');
      // argumentos: <script> <foto> <estilo> <saida>; estilo "laranja" simula foto que nao da para recortar
      fs.writeFileSync(falso, '#!/bin/sh\nif [ "$3" = "laranja" ]; then exit 3; fi\nhead -c 4000 /dev/zero > "$4"\n', { mode: 0o755 });
      const modelo = path.join(config.dataDir, 'modelo.onnx'); fs.writeFileSync(modelo, 'x');
      process.env.RECORTE_PYTHON = falso; process.env.RECORTE_MODELO = modelo;
      try {
        expect(estilosDisponiveis().filter((e) => !e.pago).map((e) => e.id)).toEqual(['escuro', 'claro', 'laranja']);
        pedido = null;
        const f = ficha(porta);
        const nova = await gerarImagem(f, f.fotos[0], 'escuro');
        expect(pedido).toBeNull();
        expect(fs.statSync(caminhoDaImagemIa('MLB1', nova.id)).size).toBe(4000);
        expect(fs.readdirSync(path.dirname(caminhoDaImagemIa('MLB1', nova.id))).filter((n) => n.startsWith('origem-'))).toEqual([]);
        await expect(gerarImagem(f, f.fotos[0], 'laranja')).rejects.toThrow(/foto mais limpa/);
        apagarImagem('MLB1', nova.id);
      } finally { delete process.env.RECORTE_PYTHON; delete process.env.RECORTE_MODELO; }
    });
    it('sem chave e sem recorte, nenhum estilo aparece', () => {
      const k = process.env.GEMINI_API_KEY; delete process.env.GEMINI_API_KEY;
      try { expect(estilosDisponiveis()).toEqual([]); } finally { process.env.GEMINI_API_KEY = k; }
    });
    it('recusa foto que nao e do anuncio e mostra o motivo do Google', async () => {
      const f = ficha(porta);
      await expect(gerarImagem(f, 'https://outro.site/x.jpg', 'uso')).rejects.toThrow(/proprio anuncio/);
      modo = 'recusa';
      await expect(gerarImagem(f, f.fotos[0], 'estudio')).rejects.toThrow(/API key not valid/);
      expect(listarImagens('MLB1')).toEqual([]);
    });
  });
});
