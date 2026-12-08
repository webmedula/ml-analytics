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
    expect(prods).toEqual([{ id: '77', sku: 'MCS-LEDECOMMERCE-60', descricao: 'Lanterna', quantidade: 2 }]);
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

import { aplicarAnuncios, lerPlanilhaAnuncios } from './vinculosTiny';
import { normalizarAnuncioTiny } from '../tiny/tinyClient';
import { listarSemVinculo } from './diagnosticoCustos';

describe('v90: tela de Anuncios do Tiny', () => {
  it('normaliza o anuncio da API com nomes variados', () => {
    expect(normalizarAnuncioTiny({ idMapeamento: 9, identificador: 'mlb8111472092', sku: 'QDY1234B', produto: { id: 5, sku: 'QDY1234B', descricao: 'Motor' } }))
      .toEqual({ itemId: 'MLB8111472092', idMapeamento: '9', skuNoAnuncio: 'QDY1234B', produto: { id: '5', sku: 'QDY1234B', descricao: 'Motor' } });
    expect(normalizarAnuncioTiny({ id: 3, idAnuncio: 'MLB5506179293', sku: 'MCS5610', produto: null })?.produto).toBeNull();
    expect(normalizarAnuncioTiny({ id: 3, sku: 'X' })).toBeNull();
  });

  it('le a planilha exportada (Identificador e SKU (produto))', () => {
    const csv = '﻿Identificador;SKU;Título;SKU (produto);Preço\r\n' +
      'MLB5663266137;2902-0071;Par Amortecedor;kitamor-2;59,99\r\n' +
      'MLB5506179293;MCS5610;"Farol; Led";Não relacionado;119,99\r\n' +
      'MLB6236081982;MLB6236081982;Lanterna;Produto relacionado sem SKU;25,99\r\n';
    const r = lerPlanilhaAnuncios(csv);
    expect(r.erro).toBeNull();
    expect(r.anuncios).toEqual([
      { itemId: 'MLB5663266137', skuNoAnuncio: '2902-0071', produto: { id: null, sku: 'kitamor-2', descricao: null } },
      { itemId: 'MLB5506179293', skuNoAnuncio: 'MCS5610', produto: null },
    ]);
    expect(lerPlanilhaAnuncios('a;b\n1;2').erro).toMatch(/Identificador/);
  });

  it('a tela de Anuncios substitui o vinculo do pedido e marca "Nao relacionado"', () => {
    const d = {
      porItem: {
        MLB1: { itemId: 'MLB1', produtoId: '1', sku: 'VELHO', descricao: null, custo: null, pedidoTiny: '9', verificadoEm: '', origem: 'pedido' as const },
        MLB2: { itemId: 'MLB2', produtoId: '2', sku: 'PED', descricao: null, custo: null, pedidoTiny: '8', verificadoEm: '', origem: 'pedido' as const },
        MLB3: { itemId: 'MLB3', produtoId: null, sku: 'PLAN', descricao: null, custo: null, pedidoTiny: null, verificadoEm: '', origem: 'planilha' as const },
      },
      tentativas: {}, atualizadoEm: null,
    };
    const r = aplicarAnuncios(d, [
      { itemId: 'MLB1', skuNoAnuncio: 'MCS9029', produto: { id: '7', sku: 'MCS-LEDECOMMERCE-60', descricao: null } },
      { itemId: 'MLB2', skuNoAnuncio: 'MCS9001', produto: null },
    ], 'anuncios');
    expect(r.arquivo.porItem.MLB1).toMatchObject({ sku: 'MCS-LEDECOMMERCE-60', origem: 'anuncios' });
    expect(r.arquivo.porItem.MLB2).toBeUndefined();
    expect(r.arquivo.naoRelacionados?.MLB2).toMatchObject({ skuNoAnuncio: 'MCS9001', origem: 'anuncios' });
    expect(r.arquivo.porItem.MLB3.sku).toBe('PLAN');
    expect([r.vinculados, r.naoRelacionados]).toEqual([1, 1]);
    // pedidos nao refazem quem a tela de Anuncios ja decidiu
    expect(pendentes(['MLB1', 'MLB2'], r.arquivo, new Map([['MLB1', ['1']], ['MLB2', ['2']]]))).toEqual([]);
  });

  it('lista quem vendeu sem produto ligado', () => {
    const base = { titulo: 't', origemDoSku: null, estado: 'sem_sku' as const, custo: null };
    const l = listarSemVinculo([
      { ...base, itemId: 'MLB1', sku: 'A', liquido: 10, unidades: 1, vinculadoNoTiny: true },
      { ...base, itemId: 'MLB2', sku: 'MCS9001', liquido: 50, unidades: 2 },
      { ...base, itemId: 'MLB3', sku: null, liquido: 90, unidades: 3 },
      { ...base, itemId: 'MLB4', sku: 'Z', liquido: 0, unidades: 0 },
    ], { MLB2: {} });
    expect(l.map((x) => [x.itemId, x.motivo])).toEqual([['MLB3', 'desconhecido'], ['MLB2', 'nao_relacionado']]);
  });
});

import { custoDaComposicao, unidadesPorPedido } from './vinculosTiny';

describe('v91: kit desmontado no pedido do Tiny', () => {
  it('soma o custo dos produtos por unidade vendida', () => {
    // 1 venda do "par" = 2 lanternas de R$ 40 + 1 chicote de R$ 5
    expect(custoDaComposicao([{ quantidade: 2, custo: 40 }, { quantidade: 1, custo: 5 }], 1)).toBe(85);
    expect(custoDaComposicao([{ quantidade: 4, custo: 40 }], 2)).toBe(80);
    expect(custoDaComposicao([{ quantidade: 2, custo: 40 }, { quantidade: 1, custo: null }], 1)).toBeNull();
  });

  it('conta unidades do anuncio por pedido e por carrinho', () => {
    const u = unidadesPorPedido([
      { itemId: 'MLB1', orderId: '10', packId: '900', quantidade: 2 },
      { itemId: 'MLB1', orderId: '11', packId: '900', quantidade: 1 },
    ]);
    expect(u.get('10|MLB1')).toBe(2);
    expect(u.get('900|MLB1')).toBe(3);
  });
});

import { chaveUnidade, unidadesPorVariacao, vinculoDoAnuncio } from './vinculosTiny';

describe('v93: anuncio com variacoes', () => {
  it('pedido com duas variacoes do mesmo anuncio nao vira kit', () => {
    const linhas = [
      { itemId: 'MLB1', variationId: '11', orderId: '10', packId: null, dataCriacao: '2026-12-01', quantidade: 1 },
      { itemId: 'MLB1', variationId: '12', orderId: '10', packId: null, dataCriacao: '2026-12-01', quantidade: 1 },
      { itemId: 'MLB1', variationId: '11', orderId: '20', packId: null, dataCriacao: '2026-12-02', quantidade: 1 },
    ].map((l) => ({ ...l, itemId: chaveUnidade(l) }));
    const c = candidatosPorAnuncio(linhas);
    expect(c.get('MLB1#11')).toEqual(['20']);
    expect(c.get('MLB1#12')).toBeUndefined();
  });

  it('custo do anuncio = media das variacoes pesada pelas unidades', () => {
    const vinc = {
      'MLB1#11': { sku: 'AZUL', custo: null },
      'MLB1#12': { sku: 'VERM', custo: null },
    };
    const custos: Record<string, number> = { AZUL: 10, VERM: 20 };
    const un = unidadesPorVariacao([
      { itemId: 'MLB1', variationId: '11', quantidade: 3 },
      { itemId: 'MLB1', variationId: '12', quantidade: 1 },
    ]);
    expect(vinculoDoAnuncio('MLB1', vinc, un, (v) => custos[v.sku!] ?? null)).toEqual({ sku: null, custo: 12.5 });
    // sem variacoes: o vinculo do proprio anuncio
    expect(vinculoDoAnuncio('MLB2', { MLB2: { sku: 'X', custo: null } }, un, () => 1)).toEqual({ sku: 'X', custo: null });
  });
});

import { custoDoDetalhe } from './vinculosTiny';

describe('v94: produto kit no Tiny', () => {
  const custos: Record<string, number> = { '2902-0071': 30, '2902-0076': 45 };
  const de = (s: string | null) => (s ? custos[s] ?? null : null);
  it('kit sem custo proprio = soma dos componentes x quantidade', () => {
    expect(custoDoDetalhe({ sku: 'kitamor-2', tipo: 'K', precos: { precoCusto: 0 }, kit: [{ produto: { sku: '2902-0071' }, quantidade: 2 }] }, de)).toBe(60);
    expect(custoDoDetalhe({ sku: 'kitamor-3', kit: [{ produto: { sku: '2902-0076' }, quantidade: 2 }, { produto: { sku: 'X' }, quantidade: 1 }] }, de)).toBeNull();
  });
  it('custo proprio vale mais', () => {
    expect(custoDoDetalhe({ sku: 'K', precos: { precoCusto: 55 }, kit: [{ produto: { sku: '2902-0071' }, quantidade: 2 }] }, de)).toBe(55);
  });
  it('vinculo de kit sem custo no cache usa o custo calculado', () => {
    expect(classificarComVinculo('2902-0071', { sku: 'kitamor-2', custo: 60 }, custos, new Set(['KITAMOR-2'])))
      .toMatchObject({ estado: 'com_custo', custo: 60, vinculadoNoTiny: true });
  });
});

import { vendasSozinhasRecentes } from './vinculosTiny';

describe('v96: vendas recentes para o historico', () => {
  it('usa pedido e carrinho em que so o anuncio foi vendido', () => {
    const m = vendasSozinhasRecentes([
      { itemId: 'MLB1', orderId: '10', packId: '900', quantidade: 1, dataCriacao: '2026-12-01' },
      { itemId: 'MLB2', orderId: '11', packId: '900', quantidade: 1, dataCriacao: '2026-12-01' },
      { itemId: 'MLB1', orderId: '12', packId: null, quantidade: 2, dataCriacao: '2026-12-02' },
    ]);
    expect(m.get('MLB1')).toEqual([{ orderId: '12', quantidade: 2 }, { orderId: '10', quantidade: 1 }]);
    expect(m.get('MLB2')).toEqual([{ orderId: '11', quantidade: 1 }]);
  });
});

describe('v101: carrinho do ML com so este anuncio', () => {
  it('soma as unidades quando todos os itens sao do anuncio; misturado = null', async () => {
    const { unidadesSeSoEsteAnuncio } = await import('./vinculosTiny');
    const it = (id: string, q: number) => ({ item: { id }, quantity: q });
    expect(unidadesSeSoEsteAnuncio([{ order_items: [it('MLB1', 1)] }, { order_items: [it('MLB1', 2)] }], 'MLB1')).toBe(3);
    expect(unidadesSeSoEsteAnuncio([{ order_items: [it('MLB1', 1)] }, { order_items: [it('MLB2', 1)] }], 'MLB1')).toBeNull();
    expect(unidadesSeSoEsteAnuncio([{ order_items: [] }], 'MLB1')).toBeNull();
  });
});
