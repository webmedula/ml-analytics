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
