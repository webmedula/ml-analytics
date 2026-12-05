import { describe, expect, it } from 'vitest';
import { consultaDoProduto, lerYoutube, pontosPorVisualizacoes, resumirYoutube } from './radarYoutube';
import { ideiasDoTema, palavrasDoTitulo, produtosParaOYoutube, TemaNaFoto } from './radarProdutos';

const sh = (id: string, titulo: string, vendas: number) => ({ id, titulo, preco: 50, vendas, nota: 4.8, loja: 'L', link: null, imagem: null });
const tema = (p: Partial<TemaNaFoto>): TemaNaFoto => ({ tema: 'pet', shopee: [], aliexpress: [], categoriaMl: null, mlMaisVendidos: [], mlBuscas: [], erros: [], ...p });

describe('youtube no radar', () => {
  it('monta a consulta com as 4 primeiras palavras do título', () => {
    expect(consultaDoProduto(palavrasDoTitulo('Fonte Bebedouro Automático Para Gatos Com Filtro 2L'))).toBe('fonte bebedouro automatico gato');
  });

  it('junta busca e estatísticas, mais visto primeiro', () => {
    const busca = { items: [
      { id: { videoId: 'a' }, snippet: { title: ' Testei a fonte ', channelTitle: 'Canal A' } },
      { id: { videoId: 'b' }, snippet: { title: 'Achadinho' } },
      { id: {}, snippet: { title: 'sem id' } },
    ] };
    const est = { items: [{ id: 'a', statistics: { viewCount: '1200' } }, { id: 'b', statistics: { viewCount: '90000' } }] };
    const v = lerYoutube(busca, est);
    expect(v).toEqual([
      { titulo: 'Achadinho', canal: null, link: 'https://www.youtube.com/watch?v=b', visualizacoes: 90000 },
      { titulo: 'Testei a fonte', canal: 'Canal A', link: 'https://www.youtube.com/watch?v=a', visualizacoes: 1200 },
    ]);
    expect(resumirYoutube('S:1.1', 'fonte gato', v)).toMatchObject({ videos: 2, visualizacoes: 91200, maisVisto: { titulo: 'Achadinho' } });
    expect(lerYoutube({}, {})).toEqual([]);
  });

  it('pontua visualizações', () => {
    expect(pontosPorVisualizacoes(500)).toBe(0);
    expect(Math.round(pontosPorVisualizacoes(10_000))).toBe(12);
    expect(pontosPorVisualizacoes(5_000_000)).toBe(15);
  });

  it('escolhe os produtos do tema que vão ao YouTube', () => {
    const t = tema({ shopee: [sh('1', 'Fonte Bebedouro Gato', 9), sh('2', 'Fonte Bebedouro Gato 2L', 8), sh('3', 'Coleira', 7), sh('4', 'Cama Nuvem Pet', 6)] });
    // consulta repetida e de uma palavra so ficam de fora
    expect(produtosParaOYoutube(t, 5)).toEqual([{ produto: 'S:1', consulta: 'fonte bebedouro gato' }, { produto: 'S:4', consulta: 'cama nuvem pet' }]);
    expect(produtosParaOYoutube(t, 1)).toHaveLength(1);
    const soMl = tema({ mlMaisVendidos: [{ id: 'P1', posicao: 1, tipo: 'PRODUCT', titulo: 'Arranhador Torre Gatos', preco: null, nosso: false, link: null }] });
    expect(produtosParaOYoutube(soMl, 5)).toEqual([{ produto: 'M:P1', consulta: 'arranhador torre gato' }]);
  });

  it('o YouTube entra como fonte e soma na nota', () => {
    const base = tema({ shopee: [sh('1', 'Fonte Bebedouro Gato', 9000)] });
    const sem = ideiasDoTema(base, undefined)[0];
    const com = ideiasDoTema({ ...base, youtube: [{ produto: 'S:1', consulta: 'fonte bebedouro gato', videos: 3, visualizacoes: 250_000, maisVisto: null }] }, undefined)[0];
    expect(sem.youtube).toBeNull();
    expect(com.youtube).toMatchObject({ visualizacoes: 250_000, videos: 3 });
    expect(com.fontes).toBe(sem.fontes + 1);
    expect(com.pontos).toBe(sem.pontos + 15);
    expect(com.sinais.join(' ')).toContain('250.000 visualizações');
    // pouca visualizacao: aparece na coluna, mas nao conta como fonte
    const pouco = ideiasDoTema({ ...base, youtube: [{ produto: 'S:1', consulta: 'x y', videos: 1, visualizacoes: 300, maisVisto: null }] }, undefined)[0];
    expect(pouco.fontes).toBe(sem.fontes);
    expect(pouco.youtube?.visualizacoes).toBe(300);
  });
});
