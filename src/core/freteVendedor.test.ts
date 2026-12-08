import { describe, expect, it } from 'vitest';
import { mediaDasVendas } from './freteVendedor';

describe('frete do vendedor no envio por conta do comprador', () => {
  it('media por unidade das vendas; sem venda fica null', () => {
    expect(mediaDasVendas(68.5, 10)).toBe(6.85);
    expect(mediaDasVendas(0, 10)).toBe(0);
    expect(mediaDasVendas(10, 0)).toBeNull();
    expect(mediaDasVendas(null, 5)).toBeNull();
  });
});
