import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { config } from '../config';
import { lerEstado, soltarPresos } from './videos';

describe('v82: video preso em "gerando" depois de reiniciar', () => {
  it('vira erro com explicacao e deixa os outros como estao', () => {
    const antes = config.dataDir;
    (config as { dataDir: string }).dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'videos-presos-'));
    try {
      fs.mkdirSync(path.join(config.dataDir, 'videos'), { recursive: true });
      fs.writeFileSync(path.join(config.dataDir, 'videos', 'estado.json'), JSON.stringify({
        MLB1: { itemId: 'MLB1', situacao: 'gerando', titulo: 'Fita LED', beneficios: ['a'] },
        MLB2: { itemId: 'MLB2', situacao: 'pronto', titulo: 'Varal', beneficios: [] },
      }));
      expect(soltarPresos()).toBe(1);
      const e = lerEstado();
      expect(e.MLB1.situacao).toBe('erro');
      expect(e.MLB1.erro).toMatch(/reiniciou/);
      expect(e.MLB1.titulo).toBe('Fita LED');
      expect(e.MLB2.situacao).toBe('pronto');
      expect(soltarPresos()).toBe(0);
    } finally { (config as { dataDir: string }).dataDir = antes; }
  });
});
