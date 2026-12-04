import { describe, expect, it } from 'vitest';
import { candidatosPorAnuncio, pendentes, produtoUnico } from './vinculosTiny';
import { normalizarPedidoResumo, produtosDoPedido } from '../tiny/tinyClient';
import { classificarComVinculo, comCustoManual } from './margem';

describe('candidatosPorAnuncio', () => {
  it('usa so pedidos/carrinhos com um anuncio, do mais recente ao mais antigo', () => {
    const m = candidatosPorAnuncio([
      { itemId: 'MLB1', orderId: '10', packId: null, dataCriacao: '2026-12-01T10:00:00Z' },
      { itemId: 'MLB1', orderId: '11', packId: null, dataCriacao: '2026-12-03T10:00:00Z' },
      // carrinho 900 com dois anuncios: o pack nao serve, mas cada pedido sozinho serve
      { itemId: 'MLB1', orderId: '12', packId: '900', dataCriacao: '2026-12-02T10:00:00Z' },
      { itemId: 'MLB2', orderId: '13', packId: '900', dataCriacao: '2026-12-02T10:00:00Z' },
      // pedido com dois anuncios: nao serve
      { itemId: 'MLB3', orderId: '14', packId: null, dataCriacao: '2026-12-02T10:00:00Z' },
      { itemId: 'MLB2', orderId: '14', packId: null, dataCriacao: '2026-12-02T10:00:00Z' },
    ]);
    expect(m.get('MLB1')).toEqual(['11', '12', '10']);
    expect(m.get('MLB2')).toEqual(['13']);
    expect(m.get('MLB3')).toBeUndefined();
  });
});

describe('pedidos do Tiny', () => {
  it('le os numeros do canal e os produtos distintos', () => {
    expect(normalizarPedidoResumo({ id: 5, ecommerce: { numeroPedidoEcommerce: '2000123', numeroPedidoCanalVenda: '2000123' } }))
      .toEqual({ id: '5', numerosNoCanal: ['2000123'], data: null });
    const prods = produtosDoPedido({ itens: [
      { produto: { id: 77, sku: 'MCS-LEDECOMMERCE-60', descricao: 'Lanterna' }, quantidade: 1 },
      { produto: { id: 77, sku: 'MCS-LEDECOMMERCE-60' }, quantidade: 1 },
    ] });
    expect(prods).toEqual([{ id: '77', sku: 'MCS-LEDECOMMERCE-60', descricao: 'Lanterna' }]);
    expect(produtoUnico(prods)?.sku).toBe('MCS-LEDECOMMERCE-60');
    expect(produtoUnico([...prods, { id: '78', sku: 'X', descricao: null }])).toBeNull();
  });

  it('nao refaz vinculo recente nem tentativa do mesmo dia', () => {
    const agora = Date.parse('2026-12-04T12:00:00Z');
    const cand = new Map([['MLB1', ['1']], ['MLB2', ['2']], ['MLB3', ['3']], ['MLB4', ['4']]]);
    const d = {
      porItem: {
        MLB1: { itemId: 'MLB1', produtoId: '1', sku: 'A', descricao: null, custo: null, pedidoTiny: '9', verificadoEm: '2026-12-01T00:00:00Z' },
        MLB2: { itemId: 'MLB2', produtoId: '1', sku: 'A', descricao: null, custo: null, pedidoTiny: '9', verificadoEm: '2026-11-01T00:00:00Z' },
      },
      tentativas: { MLB3: '2026-12-04T08:00:00Z' },
      atualizadoEm: null,
    };
    expect(pendentes(['MLB1', 'MLB2', 'MLB3', 'MLB4', 'MLB5'], d, cand, agora)).toEqual(['MLB2', 'MLB4']);
  });
});

describe('classificarComVinculo', () => {
  const custos = { 'MCS-LEDECOMMERCE-60': 90.5, MCS9001: 30 };
  const semCusto = new Set(['MCS-SEMCUSTO']);

  it('usa o custo do produto vinculado no Tiny, nao o do SKU do anuncio', () => {
    expect(classificarComVinculo('MCS9029', { sku: 'MCS-LEDECOMMERCE-60', custo: null }, custos, semCusto))
      .toEqual({ estado: 'com_custo', custo: 90.5, sku: 'MCS-LEDECOMMERCE-60', vinculadoNoTiny: true });
  });

  it('anuncio sem SKU no ML acha o custo pelo vinculo', () => {
    expect(classificarComVinculo(null, { sku: 'MCS-LEDECOMMERCE-60', custo: null }, custos, semCusto).custo).toBe(90.5);
  });

  it('produto do Tiny sem SKU usa o custo lido do detalhe', () => {
    expect(classificarComVinculo('MLB6236081982', { sku: null, custo: 12.3 }, custos, semCusto))
      .toMatchObject({ estado: 'com_custo', custo: 12.3, vinculadoNoTiny: true });
  });

  it('sem vinculo, continua pelo SKU do anuncio', () => {
    expect(classificarComVinculo('MCS9001', undefined, custos, semCusto)).toEqual({ estado: 'com_custo', custo: 30, sku: 'MCS9001', vinculadoNoTiny: false });
  });

  it('vinculado sem custo mas SKU do anuncio com custo: usa o do anuncio', () => {
    expect(classificarComVinculo('MCS9001', { sku: 'MCS-SEMCUSTO', custo: null }, custos, semCusto))
      .toMatchObject({ estado: 'com_custo', custo: 30, sku: 'MCS9001', vinculadoNoTiny: false });
  });

  it('nenhum com custo: aponta o produto vinculado como sem custo no Tiny', () => {
    expect(classificarComVinculo('MCS9999', { sku: 'MCS-SEMCUSTO', custo: null }, custos, semCusto))
      .toEqual({ estado: 'sem_custo_no_tiny', custo: null, sku: 'MCS-SEMCUSTO', vinculadoNoTiny: true });
  });

  it('custo manual digitado pelo SKU do anuncio continua valendo', () => {
    const a = { itemId: 'MLB1', titulo: '', sku: 'MCS-LEDECOMMERCE-60', skuDoMl: 'MCS9029', origemDoSku: null, estado: 'com_custo' as const, custo: 90.5, liquido: 0, unidades: 0 };
    const r = comCustoManual(a, { 'sku:MCS9029': { tipo: 'sku', chave: 'MCS9029', custo: 50, obs: null, em: '' } } as any);
    expect(r).toMatchObject({ custo: 50, custoOrigem: 'manual' });
  });
});
