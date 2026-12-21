import { describe, expect, it } from 'vitest';
import { extrairProdutos, normalizarProduto, procurarCamposDeCusto } from './tinyClient';

describe('extrairProdutos', () => {
  it('aceita as formas que o Tiny ja usou pra devolver lista', () => {
    const esperado = [{ sku: 'A' }];
    expect(extrairProdutos(esperado)).toEqual(esperado);
    expect(extrairProdutos({ itens: esperado })).toEqual(esperado);
    expect(extrairProdutos({ produtos: esperado })).toEqual(esperado);
    expect(extrairProdutos({ data: esperado })).toEqual(esperado);
    expect(extrairProdutos({ retorno: { itens: esperado } })).toEqual(esperado);
  });

  it('formato desconhecido devolve vazio em vez de estourar', () => {
    expect(extrairProdutos({ algo: 'inesperado' })).toEqual([]);
    expect(extrairProdutos(null)).toEqual([]);
  });
});

describe('normalizarProduto', () => {
  it('le o custo de qualquer um dos nomes que o Tiny usa', () => {
    expect(normalizarProduto({ sku: 'A', precoCusto: 12.5 }).custo).toBe(12.5);
    expect(normalizarProduto({ sku: 'A', preco_custo: 12.5 }).custo).toBe(12.5);
    expect(normalizarProduto({ sku: 'A', precoCustoMedio: 9.9 }).custo).toBeNull(); // v120: custo medio nao conta
    expect(normalizarProduto({ sku: 'A', custo: 7 }).custo).toBe(7);
  });

  it('aceita custo vindo como texto com virgula', () => {
    expect(normalizarProduto({ sku: 'A', precoCusto: '15,90' }).custo).toBe(15.9);
  });

  it('custo zero ou ausente vira null — zero fingindo ser custo estragaria a margem', () => {
    expect(normalizarProduto({ sku: 'A', precoCusto: 0 }).custo).toBeNull();
    expect(normalizarProduto({ sku: 'A' }).custo).toBeNull();
    expect(normalizarProduto({ sku: 'A', precoCusto: 'abc' }).custo).toBeNull();
  });

  it('v120: usa so o precoCusto; o custo medio nao entra no custo da margem', () => {
    expect(normalizarProduto({ sku: 'A', precoCusto: 10, precoCustoMedio: 8 }).custo).toBe(10);
    expect(normalizarProduto({ sku: 'A', precoCusto: 0, precoCustoMedio: 8 }).custo).toBeNull();
  });

  it('desembrulha o produto quando vem aninhado', () => {
    expect(normalizarProduto({ produto: { sku: 'ASW-005', precoCusto: 3.2 } }).sku).toBe('ASW-005');
  });

  it('cai no codigo quando nao ha sku, e limpa espacos', () => {
    expect(normalizarProduto({ codigo: '  FORMAGELO ' }).sku).toBe('FORMAGELO');
    expect(normalizarProduto({ precoCusto: 5 }).sku).toBeNull();
  });

  // Formato real observado na conta: o custo nao esta na raiz, esta dentro de `precos`.
  it('le o custo aninhado em precos, que e como a v3 devolve de verdade', () => {
    const real = {
      sku: 'RL-6003',
      descricao: 'ROLAMENTO MCS 6003-2RS',
      precos: { preco: 3.7, precoPromocional: 0, precoCusto: 1.85, precoCustoMedio: 0 },
    };
    expect(normalizarProduto(real).custo).toBe(1.85);
    expect(normalizarProduto(real).sku).toBe('RL-6003');
  });

  it('precos com tudo zerado continua sendo ausencia de custo', () => {
    expect(normalizarProduto({ sku: 'A', precos: { preco: 3.7, precoCusto: 0, precoCustoMedio: 0 } }).custo).toBeNull();
  });
});

describe('procurarCamposDeCusto', () => {
  it('acha campos de custo em qualquer profundidade', () => {
    const achados = procurarCamposDeCusto({
      sku: 'A',
      precos: { preco: 10, precoCusto: 4.5 },
      fornecedor: { custoUltimaCompra: '6,20' },
    });
    const campos = achados.map((a) => a.campo);
    expect(campos).toContain('precos.precoCusto');
    expect(campos).toContain('fornecedor.custoUltimaCompra');
    expect(campos).not.toContain('precos.preco');
  });

  it('nao estoura com null, ciclo ou lista grande', () => {
    expect(procurarCamposDeCusto(null)).toEqual([]);
    const ciclico: any = { precos: { precoCusto: 1 } };
    ciclico.self = ciclico;
    expect(() => procurarCamposDeCusto(ciclico)).not.toThrow();
  });
});

describe('normalizarProduto v50: os dois custos e o tipo separados', () => {
  it('devolve preco de custo, custo medio e tipo; a margem usa so o preco de custo (v120)', () => {
    const p = normalizarProduto({ sku: 'A', tipo: 'k', precos: { precoCusto: '10,50', precoCustoMedio: 12 } });
    expect(p).toMatchObject({ custo: 10.5, custoPreco: 10.5, custoMedio: 12, tipo: 'K' });
    expect(normalizarProduto({ sku: 'B', precoCustoMedio: 9 })).toMatchObject({ custo: null, custoPreco: null, custoMedio: 9, tipo: null });
  });
});

describe('login do Tiny expirado (v64)', () => {
  it('reconhece invalid_grant e "Token is not active"', async () => {
    const { loginDoTinyMorreu } = await import('./tinyOauthClient');
    expect(loginDoTinyMorreu({ codigo: 'invalid_grant', message: 'Tiny recusou o token (400): Token is not active' })).toBe(true);
    expect(loginDoTinyMorreu({ message: 'Tiny recusou o token (400): Token is not active' })).toBe(true);
    expect(loginDoTinyMorreu({ message: 'Tiny recusou o token (500): erro interno' })).toBe(false);
  });
});
