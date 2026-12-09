import { describe, expect, it } from 'vitest';
import { somarLinhas } from './mlClient';

describe('v107: somarLinhas (vendas de 30 dias em janelas de 7)', () => {
  it('tira a venda repetida na emenda das janelas e soma por anuncio', () => {
    const l = (orderId: string, itemId: string, q: number, preco: number, fee: number | null, dentro7 = false) =>
      ({ orderId, itemId, quantidade: q, valor: q * preco, saleFee: fee, dentro7, shipmentId: null });
    const r = somarLinhas([l('1', 'MLB1', 2, 100, 10, true), l('1', 'MLB1', 2, 100, 10, true), l('2', 'MLB1', 1, 90, null), l('3', 'MLB2', 1, 50, 5)] as any);
    expect(r.linhas).toHaveLength(3);
    expect(r.porItem.get('MLB1')).toMatchObject({ unidades: 3, bruto: 290, comissao: 20, itensSemComissao: 1, unidadesD7: 2, brutoD7: 200 });
    expect(r.porItem.get('MLB2')).toMatchObject({ unidades: 1, bruto: 50, comissao: 5 });
  });
});
