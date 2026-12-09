import { describe, expect, it } from 'vitest';
import { entradasDoAnuncio, juntarPorSku } from './vitrineB2b';

const fotos = [
  { id: 'A', secure_url: 'https://http2.mlstatic.com/a.jpg' },
  { id: 'B', url: 'http://http2.mlstatic.com/b.jpg' },
];

describe('entradasDoAnuncio', () => {
  it('anuncio simples: SKU do atributo e todas as fotos', () => {
    const r = entradasDoAnuncio(
      { id: 'MLB1', title: 'Ar 24V', price: 199.9, pictures: fotos, attributes: [{ id: 'SELLER_SKU', value_name: 'AR24V' }] },
      'Acessórios para Veículos > Climatização',
    );
    expect(r).toEqual([
      {
        sku: 'AR24V',
        itemId: 'MLB1',
        titulo: 'Ar 24V',
        categoria: 'Acessórios para Veículos > Climatização',
        fotos: ['https://http2.mlstatic.com/a.jpg', 'https://http2.mlstatic.com/b.jpg'],
        variacao: null,
        preco: 199.9,
      },
    ]);
  });

  it('variacoes: cada SKU com as fotos e o rotulo da sua variacao', () => {
    const r = entradasDoAnuncio(
      {
        id: 'MLB2',
        title: 'Garrafa',
        price: 50,
        pictures: fotos,
        variations: [
          { seller_custom_field: 'GAR-AZ', price: 55.5, picture_ids: ['B'], attribute_combinations: [{ name: 'Cor', value_name: 'Azul' }] },
          { attributes: [{ id: 'SELLER_SKU', value_name: 'GAR-VD' }], picture_ids: [], attribute_combinations: [{ name: 'Cor', value_name: 'Verde' }] },
        ],
      },
      null,
    );
    expect(r.map((e) => [e.sku, e.fotos.length, e.variacao])).toEqual([
      ['GAR-AZ', 1, 'Cor: Azul'],
      ['GAR-VD', 2, 'Cor: Verde'],
    ]);
    expect(r[0].fotos[0]).toBe('https://http2.mlstatic.com/b.jpg');
    // preco da variacao quando ela tem; senao, o do anuncio
    expect(r.map((e) => e.preco)).toEqual([55.5, 50]);
  });

  it('sem SKU nao gera entrada', () => {
    expect(entradasDoAnuncio({ id: 'MLB3', title: 'x', pictures: fotos }, null)).toEqual([]);
  });
});

describe('juntarPorSku', () => {
  it('SKU repetido: fica o anuncio com mais fotos', () => {
    const base = { titulo: 't', categoria: null, variacao: null, preco: null };
    const r = juntarPorSku([
      { ...base, sku: 'x1', itemId: 'MLB1', fotos: ['a'] },
      { ...base, sku: 'X1', itemId: 'MLB2', fotos: ['a', 'b'] },
    ]);
    expect(r).toHaveLength(1);
    expect(r[0].itemId).toBe('MLB2');
  });
});
