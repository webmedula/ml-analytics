import { describe, expect, it } from 'vitest';
import { diaADia, estimarVendasPorDia } from './vendasPorPreco';

describe('v116: vendas por dia em cada faixa de preco', () => {
  it('dia sem venda herda o preco do ultimo dia com venda, por ate 14 dias', () => {
    const d = diaADia([{ data: '2026-11-01', unidades: 2, preco: 35 }, { data: '2026-11-03', unidades: 1, preco: 36 }], '2026-11-20');
    expect(d.slice(0, 3)).toEqual([
      { data: '2026-11-01', preco: 35, unidades: 2 },
      { data: '2026-11-02', preco: 35, unidades: 0 },
      { data: '2026-11-03', preco: 36, unidades: 1 },
    ]);
    // 03 + 14 dias herdados = ate 17; 18 em diante fica sem preco conhecido
    expect(d.at(-1)!.data).toBe('2026-11-17');
  });
  it('v117: dia sem venda usa o preco da foto diaria (anuncio caro que nao vende)', () => {
    const fotos = new Map(Array.from({ length: 10 }, (_, i) => [`2026-12-0${i}`.replace('-0' + i, '-' + String(i + 1).padStart(2, '0')), 669]));
    const d = diaADia([{ data: '2026-11-25', unidades: 3, preco: 290 }], '2026-12-10', undefined, fotos);
    expect(d.find((x) => x.data === '2026-11-30')).toEqual({ data: '2026-11-30', preco: 290, unidades: 0 });
    expect(d.filter((x) => x.preco === 669)).toHaveLength(10);
    expect(estimarVendasPorDia(d, 669)).toEqual({ porDia: 0, dias: 10 });
  });
  it('estima pela faixa de 10% e exige 7 dias', () => {
    const dias = [
      ...Array.from({ length: 20 }, (_, i) => ({ preco: 35, unidades: i % 2 ? 4 : 2 })),
      ...Array.from({ length: 10 }, () => ({ preco: 75, unidades: 0 })),
      { preco: 75, unidades: 2 },
    ];
    expect(estimarVendasPorDia(dias, 36.99)).toEqual({ porDia: 3, dias: 20 });
    expect(estimarVendasPorDia(dias, 74.95)).toEqual({ porDia: 0.182, dias: 11 });
    expect(estimarVendasPorDia(dias, 50)).toBeNull();
  });
});
