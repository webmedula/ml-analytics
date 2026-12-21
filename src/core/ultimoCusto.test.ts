import { describe, expect, it } from 'vitest';
import { aplicarUltimos } from './ultimoCusto';

describe('v122: ultimo custo do historico vale mais que o cadastro', () => {
  it('troca o custo e tira do "sem custo" quem ganhou custo pelo historico', () => {
    const r = aplicarUltimos({ A: 10, B: 5 }, ['C'], { A: { custo: 12 }, C: { custo: 3 } });
    expect(r).toEqual({ custos: { A: 12, B: 5, C: 3 }, semCusto: [] });
  });
});
