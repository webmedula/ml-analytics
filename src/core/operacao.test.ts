import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-operacao-'));
(config as any).dataDir = tmp;

const op = await import('./operacao');
const banco = await import('../db/banco');
const { gravarVendas } = await import('../db/ingestao');

const LIM = { quedaPct: 30, minVendas: 5, minVisitas: 100, estoqueDias: 15, qualidadeMin: 70, margemMinPct: 10 };
const foto = (x: Partial<import('../db/banco').FotoDoAnuncio> = {}): import('../db/banco').FotoDoAnuncio => ({
  data: '2026-12-02', itemId: 'MLB1', titulo: 'Lanterna', sku: 'MCS1', permalink: null, status: 'active', tipo: 'gold_special',
  preco: 100, precoAgora: 100, tarifa: 12, frete: 20, voceRecebe: 68, custo: 30, estoque: 500, logistica: 'deposito',
  qualidade: 80, objetivosPendentes: 0, experienciaTexto: 'Muito bem!', experienciaCor: 'green', experienciaProblema: false,
  catalogo: false, buybox: null, tiradaEm: '2026-12-02T10:00:00Z', ...x,
});
const entrada = (x: Partial<import('./operacao').EntradaDoAnuncio> = {}): import('./operacao').EntradaDoAnuncio => ({
  itemId: 'MLB1', titulo: 'Lanterna', permalink: null, sku: 'MCS1', unidades: 20, unidadesAnt: 20, bruto: 2000, brutoAnt: 2000,
  visitas: 400, visitasAnt: 400, unidades30: 80, foto: foto(), ...x,
});
const codigos = (e: import('./operacao').EntradaDoAnuncio, media: number | null = 5) => op.motivosDeAtencao(e, media, LIM).map((m) => m.codigo);

describe('datas', () => {
  it('periodos terminam ontem e o anterior encosta no atual', () => {
    expect(op.janelas(7, '2026-12-03')).toEqual({ atual: { de: '2026-11-26', ate: '2026-12-02' }, anterior: { de: '2026-11-19', ate: '2026-11-25' } });
  });
});

describe('leitura das respostas do ML', () => {
  it('qualidade com objetivos pendentes', () => {
    const r = op.lerQualidade({ score: 76, buckets: [
      { status: 'PENDING', variables: [{ status: 'COMPLETED' }, { status: 'PENDING' }] },
      { status: 'PENDING', variables: [{ status: 'PENDING' }] },
    ] });
    expect(r).toEqual({ qualidade: 76, objetivosPendentes: 2 });
    expect(op.lerQualidade(null)).toEqual({ qualidade: null, objetivosPendentes: null });
  });

  it('experiencia: cor e texto', () => {
    expect(op.lerExperiencia({ reputation: { color: 'orange', text: 'Com problemas' } })).toEqual({ texto: 'Com problemas', cor: 'orange', problema: true });
    expect(op.lerExperiencia({ reputation: { color: 'green' }, title: { text: 'Muito bem!' } }).problema).toBe(false);
    expect(op.lerExperiencia(undefined).problema).toBeNull();
  });
});

describe('motivos de atencao', () => {
  it('anuncio saudavel nao entra', () => {
    expect(codigos(entrada())).toEqual([]);
  });

  it('estoque: zerado e acabando', () => {
    expect(codigos(entrada({ foto: foto({ estoque: 0 }) }))).toContain('sem_estoque');
    const m = op.motivosDeAtencao(entrada({ foto: foto({ estoque: 10 }) }), 5, LIM); // 80/30 por dia → ~4 dias
    expect(m[0]).toMatchObject({ codigo: 'estoque_acabando', gravidade: 'alta' });
    expect(codigos(entrada({ unidades30: 0, foto: foto({ estoque: 0 }) }))).toEqual([]); // nao vendia: nao alarma
  });

  it('margem negativa e baixa', () => {
    expect(codigos(entrada({ foto: foto({ custo: 70 }) }))).toContain('margem_negativa');
    expect(codigos(entrada({ foto: foto({ custo: 62 }) }))).toContain('margem_baixa');
    expect(codigos(entrada({ foto: foto({ custo: null }) }))).toEqual([]);
  });

  it('quedas de vendas, visitas e conversao', () => {
    expect(codigos(entrada({ unidades: 10 }))).toEqual(['vendas_caindo', 'conversao_caindo']);
    expect(codigos(entrada({ unidades: 10, visitas: 200 }))).toEqual(['vendas_caindo', 'visitas_caindo']);
    expect(codigos(entrada({ unidades: 1, unidadesAnt: 3 }))).not.toContain('vendas_caindo'); // pouco volume
  });

  it('catalogo, experiencia, qualidade e conversao baixa', () => {
    const c = codigos(entrada({ foto: foto({ buybox: 'perdendo', experienciaProblema: true, qualidade: 60 }) }));
    expect(c).toEqual(expect.arrayContaining(['perdendo_catalogo', 'experiencia_ruim', 'qualidade_baixa']));
    expect(codigos(entrada({ unidades: 4, unidadesAnt: 4, visitas: 400, visitasAnt: 400 }), 5)).toEqual(['conversao_baixa']);
  });

  it('lista ordena o mais grave primeiro', () => {
    const l = op.listaDeAtencao([
      entrada({ itemId: 'A', foto: foto({ qualidade: 50 }) }),
      entrada({ itemId: 'B', foto: foto({ estoque: 0 }) }),
      entrada({ itemId: 'C' }),
    ], 5, LIM);
    expect(l.map((x) => x.itemId)).toEqual(['B', 'A']);
    expect(l[0].gravidade).toBe('alta');
  });
});

describe('totais', () => {
  it('lucro so com custo e cobertura', () => {
    const t = op.totalizar(
      [{ item_id: 'A', unidades: 2, bruto: 200, comissao: 24, frete: 20 }, { item_id: 'B', unidades: 1, bruto: 100, comissao: 12, frete: 0 }],
      3, 60, (id) => (id === 'A' ? 50 : null),
    );
    expect(t).toMatchObject({ faturamento: 300, unidades: 3, ticketMedio: 100, conversao: 5, liquido: 244, lucro: 56, coberturaDoCusto: 66.7 });
  });
});

describe('consulta no banco', () => {
  afterAll(() => banco.fecharBanco());

  it('junta vendas, visitas e foto', () => {
    const { atual, anterior } = op.janelas(7);
    const linha = (orderId: string, data: string, qtd: number) => ({
      orderId, itemId: 'MLB9', dataCriacao: data + 'T12:00:00.000-03:00', status: 'paid', sku: 'X9', titulo: 'Cinta',
      quantidade: qtd, precoUnitario: 10, saleFee: 1, valor: 10 * qtd, shipmentId: null, dentro7: true,
    }) as any;
    gravarVendas([linha('1', atual.ate, 2), linha('2', atual.de, 1), ...Array.from({ length: 8 }, (_, i) => linha('a' + i, anterior.ate, 1))], new Map());
    banco.gravarVisitasDiarias([{ data: atual.ate, itemId: 'MLB9', visitas: 150 }, { data: anterior.de, itemId: 'MLB9', visitas: 160 }]);
    banco.gravarFotosAnuncios([foto({ itemId: 'MLB9', data: atual.ate, estoque: 0, custo: 4 })]);

    const r = op.consultarOperacao(7, LIM);
    expect(r.atual).toMatchObject({ faturamento: 30, pedidos: 2, unidades: 3, visitas: 150, conversao: 2 });
    expect(r.anterior).toMatchObject({ unidades: 8, pedidos: 8 });
    expect(r.atual.lucro).toBe(30 - 3 - 4 * 3);
    expect(r.atencao[0].itemId).toBe('MLB9');
    expect(r.atencao[0].motivos.map((m) => m.codigo)).toEqual(expect.arrayContaining(['sem_estoque', 'vendas_caindo']));
    expect(r.saude).toMatchObject({ anuncios: 1, semEstoque: 1 });
    expect(r.serie).toHaveLength(60);
    expect(op.evolucaoDoAnuncio('MLB9', 14).fotos).toHaveLength(1);
  });
});
