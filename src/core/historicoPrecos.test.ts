import { describe, expect, it } from 'vitest';
import { diasDoMes, montarHistoricoPrecos } from './historicoPrecos';

const v = (o: any) => ({ item_id: 'MLB1', titulo: 'Sensor', sku: 'S1', preco_cheio: null, comissao: 0, frete: 0, unidades_com_frete: 0, dias: 10, ...o, bruto: o.preco * o.unidades });

describe('historico de vendas com e sem promocao (v89)', () => {
  it('diasDoMes corta pelo inicio da base e por hoje', () => {
    expect(diasDoMes('2026-11', null, '2026-12-07')).toBe(30);
    expect(diasDoMes('2026-12', null, '2026-12-07')).toBe(7);
    expect(diasDoMes('2026-09', '2026-09-20', '2026-12-07')).toBe(11);
  });

  it('mes com desconto vende mais e rende mais: compensa', () => {
    const linhas = [
      v({ mes: '2026-09', preco: 40, unidades: 60, comissao: 60 * 6 }), // sem desconto
      v({ mes: '2026-10', preco: 40, unidades: 62, comissao: 62 * 6 }),
      v({ mes: '2026-11', preco: 36, preco_cheio: 40, unidades: 150, comissao: 150 * 5.4 }), // 10% off, vende 2,5x
    ];
    const h = montarHistoricoPrecos(linhas as any, '2026-09-01', '2026-11-30');
    const a = h.anuncios[0];
    expect(a.com.meses).toBe(1);
    expect(a.sem.meses).toBe(2);
    expect(a.com.descontoMedio).toBe(10);
    expect(a.veredito).toBe('compensa');
    expect(a.variacaoVendas).toBeGreaterThan(200);
    expect(a.faixas.map((f) => f.faixa)).toEqual(['sem desconto', '10 a 20%']);
  });

  it('desconto sem aumento de vendas: nao compensa; sem preco cheio usa o preco de referencia', () => {
    const linhas = [
      v({ mes: '2026-10', preco: 100, unidades: 30 }),
      v({ mes: '2026-11', preco: 80, unidades: 31 }), // 20% abaixo do preco de referencia
    ];
    const a = montarHistoricoPrecos(linhas as any, '2026-10-01', '2026-11-30').anuncios[0];
    expect(a.com.descontoMedio).toBe(20);
    expect(a.veredito).toBe('nao_compensa');
  });

  it('pouca venda ou sem os dois lados: sem veredito', () => {
    expect(montarHistoricoPrecos([v({ mes: '2026-11', preco: 10, unidades: 5 })] as any, '2026-11-01', '2026-11-30').anuncios[0].veredito).toBe('pouca_venda');
    expect(montarHistoricoPrecos([v({ mes: '2026-11', preco: 10, unidades: 50 })] as any, '2026-11-01', '2026-11-30').anuncios[0].veredito).toBe('sem_base');
  });

  it('frete desconhecido usa a media do anuncio', () => {
    const linhas = [v({ mes: '2026-11', preco: 50, unidades: 10, frete: 100, unidades_com_frete: 10 }), v({ mes: '2026-10', preco: 50, unidades: 10 })];
    const a = montarHistoricoPrecos(linhas as any, '2026-10-01', '2026-11-30').anuncios[0];
    expect(a.meses.map((m) => m.recebido)).toEqual([400, 400]);
  });
});
