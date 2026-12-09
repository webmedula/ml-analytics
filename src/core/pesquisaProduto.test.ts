import { describe, expect, it } from 'vitest';
import { montarPesquisa, normalizarTermo } from './pesquisaProduto';
import { TemaNaFoto } from './radarProdutos';

const fontes = { shopee: true, aliexpress: false, mercadoLivre: true, youtube: true };
const sh = (id: string, titulo: string, vendas: number) => ({ id, titulo, preco: 40, vendas, nota: 4.9, loja: 'Loja', link: `https://s/${id}`, imagem: 'x' });

describe('pesquisa de produto na hora', () => {
  it('normaliza o termo', () => {
    expect(normalizarTermo('  Tapete   Higienico  ')).toBe('tapete higienico');
    expect(normalizarTermo(undefined)).toBe('');
  });

  it('monta as listas por fonte, cruza e corta no limite', () => {
    const t: TemaNaFoto = {
      tema: 'tapete higienico',
      shopee: [sh('1', 'Tapete Higienico Pet 60x60 50 unidades', 12000), sh('2', 'Tapete Higienico Lavavel Cachorro', 3000), sh('3', 'Outro Produto Qualquer Aqui', 10)],
      aliexpress: [],
      categoriaMl: { id: 'MLB1', nome: 'Tapetes Higiênicos' },
      mlMaisVendidos: [{ posicao: 1, id: 'MLB9', tipo: 'PRODUCT', titulo: 'Tapete Higienico Pet 60x60 50 Unidades', preco: 70, nosso: false, link: null }],
      mlBuscas: [{ termo: 'tapete higienico 60x60', grupo: 'crescendo' }],
      erros: ['AliExpress: x'],
    };
    const videos = [{ titulo: 'Review', canal: 'C', link: 'https://y/1', visualizacoes: 5000 }, { titulo: 'B', canal: null, link: 'https://y/2', visualizacoes: 100 }];
    const r = montarPesquisa('tapete higienico', t, videos, 'cota', 2, fontes, new Date('2026-12-09T12:00:00Z'));
    expect(r.shopee).toHaveLength(2);
    expect(r.shopee[0]).toMatchObject({ vendidos: 12000, preco: 40 });
    expect(r.mercadoLivre.categoria).toBe('Tapetes Higiênicos');
    expect(r.ideias[0].fontes).toBeGreaterThanOrEqual(2); // Shopee + ML + busca cruzados
    expect(r.ideias[0].imagem).toBeNull();
    expect(r.youtube?.visualizacoesDosMaisVistos).toBe(5100);
    expect(r.erros).toEqual(['AliExpress: x', 'YouTube (termo): cota']);
  });

  it('sem YouTube ligado devolve youtube nulo', () => {
    const t: TemaNaFoto = { tema: 'x', shopee: [], aliexpress: [], categoriaMl: null, mlMaisVendidos: [], mlBuscas: [], erros: [] };
    expect(montarPesquisa('x', t, null, null, 5, fontes).youtube).toBeNull();
  });
});
