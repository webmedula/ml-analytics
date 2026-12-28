import { describe, expect, it } from 'vitest';
import { embalagemDe, entradasDoAnuncio, entradasPorVinculo, juntarComVinculos, juntarPorSku, precisaReler, skuDoUserProduct, skuDoVinculo } from './vitrineB2b';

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

describe('produto ligado ao anuncio no Tiny (v110)', () => {
  const anuncio = { id: 'MLB9', title: 'Fita LED', price: 80, pictures: fotos, attributes: [{ id: 'SELLER_SKU', value_name: 'MCS9029' }] };

  it('kit e pacote ficam de fora; produto unico de um em um entra', () => {
    expect(skuDoVinculo({ sku: 'LED-60' })).toBe('LED-60');
    expect(skuDoVinculo({ sku: 'LED-60', componentes: [{ id: '1', sku: 'LED-60', quantidade: 1, custo: null }] })).toBe('LED-60');
    expect(skuDoVinculo({ sku: 'LED-60', componentes: [{ id: '1', sku: 'LED-60', quantidade: 2, custo: null }] })).toBeNull();
    expect(skuDoVinculo({ sku: null, componentes: [{ id: '1', sku: 'A', quantidade: 1, custo: null }, { id: '2', sku: 'B', quantidade: 1, custo: null }] })).toBeNull();
    expect(skuDoVinculo({ sku: null })).toBeNull();
    expect(skuDoVinculo(undefined)).toBeNull();
  });

  it('anuncio com SKU diferente do produto: entra tambem pelo SKU do Tiny', () => {
    const r = entradasPorVinculo(anuncio, 'Cat', { MLB9: { sku: 'MCS-LEDECOMMERCE-60' } });
    expect(r).toEqual([
      { sku: 'MCS-LEDECOMMERCE-60', itemId: 'MLB9', titulo: 'Fita LED', categoria: 'Cat', fotos: expect.any(Array), variacao: null, preco: 80, origem: 'vinculo' },
    ]);
    expect(entradasPorVinculo(anuncio, null, {})).toEqual([]);
  });

  it('variacoes: cada uma pelo seu produto, com o preco e as fotos dela', () => {
    const item = {
      id: 'MLB8', title: 'Garrafa', price: 50, pictures: fotos,
      variations: [
        { id: 111, price: 55, picture_ids: ['B'], attribute_combinations: [{ name: 'Cor', value_name: 'Azul' }] },
        { id: 222, picture_ids: [], attribute_combinations: [{ name: 'Cor', value_name: 'Verde' }] },
      ],
    };
    const r = entradasPorVinculo(item, null, { 'MLB8#111': { sku: 'GAR-AZ' }, MLB8: { sku: 'GAR' } });
    expect(r.map((e) => [e.sku, e.preco, e.variacao, e.fotos.length])).toEqual([['GAR-AZ', 55, 'Cor: Azul', 1]]);
  });

  it('SKU casado direto vale mais que o vinculo', () => {
    const base = { titulo: 't', categoria: null, variacao: null };
    const r = juntarComVinculos(
      [{ ...base, sku: 'A1', itemId: 'MLB1', fotos: ['a'], preco: 10 }],
      [
        { ...base, sku: 'a1', itemId: 'MLB2', fotos: ['a', 'b'], preco: 99, origem: 'vinculo' },
        { ...base, sku: 'B2', itemId: 'MLB2', fotos: ['a'], preco: 20, origem: 'vinculo' },
      ],
    );
    expect(r.map((e) => [e.sku, e.itemId, e.preco])).toEqual([['A1', 'MLB1', 10], ['B2', 'MLB2', 20]]);
  });
});

describe('variacoes sem SKU na leitura em lote (v112)', () => {
  it('rele quando o anuncio ou alguma variacao veio sem SKU', () => {
    expect(precisaReler({ id: 'MLB1' })).toBe(true);
    expect(precisaReler({ id: 'MLB1', attributes: [{ id: 'SELLER_SKU', value_name: '100-ENV-1' }] })).toBe(false);
    expect(precisaReler({ id: 'MLB1', seller_custom_field: 'X' })).toBe(false);
    expect(precisaReler({ id: 'MLB1', variations: [{ id: 1, attributes: [{ id: 'SELLER_SKU', value_name: 'A-B' }] }] })).toBe(false);
    expect(precisaReler({ id: 'MLB1', variations: [{ id: 1, picture_ids: ['A'] }] })).toBe(true);
  });

  it('com os atributos da variacao, cada cor vira um SKU com as fotos dela', () => {
    const item = {
      id: 'MLB5', title: 'Abracadeira Nylon 2,5x100', price: 10, pictures: fotos,
      variations: [
        { id: 1, picture_ids: ['A'], attribute_combinations: [{ name: 'Cor', value_name: 'Branco' }], attributes: [{ id: 'SELLER_SKU', value_name: 'MCS-ABR2,5X100B' }] },
        { id: 2, picture_ids: ['B'], attribute_combinations: [{ name: 'Cor', value_name: 'Preto' }], attributes: [{ id: 'SELLER_SKU', value_name: 'MCS-ABR2,5X100P' }] },
      ],
    };
    const r = entradasDoAnuncio(item, null);
    expect(r.map((e) => [e.sku, e.variacao, e.fotos.length])).toEqual([
      ['MCS-ABR2,5X100B', 'Cor: Branco', 1],
      ['MCS-ABR2,5X100P', 'Cor: Preto', 1],
    ]);
  });
});

describe('v119: SKU no produto do vendedor (user product)', () => {
  it('le o SELLER_SKU dos atributos ou os campos de SKU', () => {
    expect(skuDoUserProduct({ attributes: [{ id: 'COLOR', value_name: 'Branco' }, { id: 'SELLER_SKU', value_name: ' 100-ENV-1 ' }] })).toBe('100-ENV-1');
    expect(skuDoUserProduct({ attributes: [{ id: 'SELLER_SKU', values: [{ name: 'A1' }] }] })).toBe('A1');
    expect(skuDoUserProduct({ seller_custom_field: 'B2' })).toBe('B2');
    expect(skuDoUserProduct({ attributes: [] })).toBeNull();
    expect(skuDoUserProduct(null)).toBeNull();
  });
});

describe('embalagemDe (v123)', () => {
  it('atributos SELLER_PACKAGE_* com unidade em texto e em value_struct', () => {
    expect(
      embalagemDe({
        attributes: [
          { id: 'SELLER_PACKAGE_WEIGHT', value_name: '850 g' },
          { id: 'SELLER_PACKAGE_HEIGHT', value_struct: { number: 12, unit: 'cm' } },
          { id: 'SELLER_PACKAGE_WIDTH', value_name: '15,5 cm' },
          { id: 'SELLER_PACKAGE_LENGTH', value_name: '300 mm' },
        ],
      }),
    ).toEqual({ pesoKg: 0.85, alturaCm: 12, larguraCm: 15.5, comprimentoCm: 30 });
  });

  it('peso em kg e atributo da variacao vale mais que o do anuncio', () => {
    const r = embalagemDe(
      { attributes: [{ id: 'SELLER_PACKAGE_WEIGHT', value_name: '2 kg' }] },
      { attributes: [{ id: 'SELLER_PACKAGE_WEIGHT', value_name: '1.2 kg' }] },
    );
    expect(r).toEqual({ pesoKg: 1.2, alturaCm: null, larguraCm: null, comprimentoCm: null });
  });

  it('completa o que falta com shipping.dimensions (cm e gramas)', () => {
    expect(
      embalagemDe({ attributes: [{ id: 'SELLER_PACKAGE_WEIGHT', value_name: '400 g' }], shipping: { dimensions: '10x20x30,500' } }),
    ).toEqual({ pesoKg: 0.4, alturaCm: 10, larguraCm: 20, comprimentoCm: 30 });
  });

  it('sem nada: null, e a entrada do anuncio nao ganha o campo', () => {
    expect(embalagemDe({ attributes: [] })).toBeNull();
    const r = entradasDoAnuncio({ id: 'MLB9', title: 'X', attributes: [{ id: 'SELLER_SKU', value_name: 'X1' }] }, null);
    expect(r[0].embalagem).toBeUndefined();
  });

  it('entrada do anuncio leva a embalagem', () => {
    const r = entradasDoAnuncio(
      { id: 'MLB9', title: 'X', attributes: [{ id: 'SELLER_SKU', value_name: 'X1' }], shipping: { dimensions: '5x5x5,250' } },
      null,
    );
    expect(r[0].embalagem).toEqual({ pesoKg: 0.25, alturaCm: 5, larguraCm: 5, comprimentoCm: 5 });
  });

  it('juntarPorSku guarda a embalagem de quem tem', () => {
    const base = { itemId: 'A', titulo: '', categoria: null, variacao: null, preco: 10 };
    const r = juntarPorSku([
      { ...base, sku: 'S', fotos: ['https://a'] },
      { ...base, itemId: 'B', sku: 'S', fotos: [], embalagem: { pesoKg: 1, alturaCm: null, larguraCm: null, comprimentoCm: null } },
    ]);
    expect(r[0].itemId).toBe('A');
    expect(r[0].embalagem?.pesoKg).toBe(1);
  });
});
