import { describe, expect, it } from 'vitest';
import { lerRespostaDoLote, parametrosDoLote } from './mlClient';

describe('leitura de anuncios em lote (/items/bulk)', () => {
  it('monta os campos com body. e status_code', () => {
    expect(parametrosDoLote(['MLB1', 'MLB2'], ['id', 'title'])).toBe('ids=MLB1,MLB2&attributes=status_code,body.id,body.title');
    expect(parametrosDoLote(['MLB1'], null)).toBe('ids=MLB1');
  });

  it('le o formato novo (status_code) e o antigo (code), so os 200', () => {
    expect(lerRespostaDoLote([
      { id: 'MLB1', status_code: 200, body: { id: 'MLB1', title: 'A' } },
      { id: 'MLB2', status_code: 404, body: { message: 'not found' } },
      { id: 'MLB3', status_code: 200, body: { title: 'sem id no corpo' } },
      { code: 200, body: { id: 'MLB4' } },
    ])).toEqual([{ id: 'MLB1', title: 'A' }, { id: 'MLB3', title: 'sem id no corpo' }, { id: 'MLB4' }]);
    expect(() => lerRespostaDoLote({ message: 'x' })).toThrow();
  });
});
