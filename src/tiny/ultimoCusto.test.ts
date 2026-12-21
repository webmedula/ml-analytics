import { describe, expect, it } from 'vitest';
import { ultimoPrecoDeCusto } from './tinyClient';

describe('v122: ultimo preco de custo do historico do Tiny', () => {
  it('pega a linha de data mais recente, ignorando preco zero (Ar Climatizador 24V)', () => {
    const r = { itens: [
      { data: '2026-08-09', precoCusto: 0, custoMedio: 0 },
      { data: '2026-08-10', precoCusto: 1704, custoMedio: 1704 },
      { data: '2026-12-18', precoCusto: 1865.32, custoMedio: 1859.184 },
      { data: '2026-11-26', precoCusto: 1854, custoMedio: 1896 },
    ] };
    expect(ultimoPrecoDeCusto(r)).toEqual({ custo: 1865.32, data: '2026-12-18' });
  });
  it('sem data, fica com a ultima da lista; vazio = null', () => {
    expect(ultimoPrecoDeCusto([{ precoCusto: 10 }, { preco_custo: '12,5' }])).toEqual({ custo: 12.5, data: null });
    expect(ultimoPrecoDeCusto({ itens: [] })).toBeNull();
    expect(ultimoPrecoDeCusto(null)).toBeNull();
  });
});
