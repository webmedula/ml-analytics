import { describe, expect, it } from 'vitest';
import { escolherAdesoes, escolherSaidas, janelaDaSimulada, motivoParaPular, recusadasRecentes, REGRAS_PADRAO, registrarSimuladas, validarRegras, type Linha, type RegrasAuto } from './promocoesAuto';

const regras: RegrasAuto = { ...REGRAS_PADRAO, simular: true };
let n = 0;
const linha = (o: Partial<Linha>): Linha =>
  ({
    itemId: 'MLB1',
    titulo: 'Farol',
    tipo: 'SMART',
    rotulo: 'Co-participacao',
    nome: null,
    promocaoId: `P-${++n}`,
    ofertaId: null,
    situacao: 'proposta',
    statusAnuncio: 'active',
    precoAtual: 100,
    precoProposto: 90,
    diferencaPorVenda: 2,
    semEfeito: false,
    inicio: null,
    fim: null,
    ...o,
  }) as Linha;

describe('motivoParaPular', () => {
  it('aceita proposta que rende mais que hoje, mesmo sem custo', () => {
    expect(motivoParaPular(linha({ diferencaPorVenda: 12.38, lucroPorVenda: null }), regras)).toBeNull();
  });
  it('recusa ganho abaixo do minimo e proposta que reduz o que recebe', () => {
    expect(motivoParaPular(linha({ diferencaPorVenda: 0.2 }), regras)).toBe('ganho abaixo do minimo');
    expect(motivoParaPular(linha({ diferencaPorVenda: -3 }), regras)).toBe('reduz o que voce recebe');
  });
  it('nunca adere o que da prejuizo, nao muda nada, anuncio pausado ou tipo desconhecido', () => {
    expect(motivoParaPular(linha({ daPrejuizo: true, diferencaPorVenda: 5 }), regras)).toBe('da prejuizo');
    expect(motivoParaPular(linha({ semEfeito: true }), regras)).toMatch(/nao muda/);
    expect(motivoParaPular(linha({ statusAnuncio: 'paused' }), regras)).toMatch(/ativo/);
    expect(motivoParaPular(linha({ tipo: 'VOLUME' }), regras)).toMatch(/nao sabe/);
  });
  it('relampago respeita a regra', () => {
    expect(motivoParaPular(linha({ tipo: 'SMART_LIGHTNING' }), { ...regras, relampago: false })).toMatch(/relampago/);
  });
  it('com desconto: so passa com custo e margem acima do minimo', () => {
    const r = { ...regras, aceitarComDesconto: true, margemMinimaPct: 15 };
    expect(motivoParaPular(linha({ diferencaPorVenda: -3, lucroPorVenda: 20 }), r)).toBeNull();
    expect(motivoParaPular(linha({ diferencaPorVenda: -3, lucroPorVenda: 10 }), r)).toBe('lucro abaixo da margem minima');
    expect(motivoParaPular(linha({ diferencaPorVenda: -3, lucroPorVenda: null }), r)).toMatch(/custo/);
  });
});

describe('escolherAdesoes', () => {
  it('uma proposta por anuncio, a de maior ganho', () => {
    const { escolhas } = escolherAdesoes([linha({ diferencaPorVenda: 3 }), linha({ diferencaPorVenda: 12.38, tipo: 'SELLER_CAMPAIGN' }), linha({ itemId: 'MLB2', diferencaPorVenda: 1 })], regras);
    expect(escolhas.map((e) => [e.linha.itemId, e.linha.diferencaPorVenda])).toEqual([['MLB1', 12.38], ['MLB2', 1]]);
    expect(escolhas[0].motivo).toBe('rende R$ 12,38 a mais por venda');
  });
  it('pula anuncio com promocao programada e conta os motivos', () => {
    const { escolhas, pulados } = escolherAdesoes(
      [linha({ situacao: 'programada' }), linha({}), linha({ itemId: 'MLB2', diferencaPorVenda: -1 }), linha({ itemId: 'MLB3', situacao: 'ativa' })],
      regras,
    );
    expect(escolhas).toHaveLength(0);
    expect(pulados).toEqual({ 'ja tem promocao programada': 1, 'reduz o que voce recebe': 1 });
  });
  it('nao insiste no que o ML recusou ha pouco', () => {
    const l = linha({ promocaoId: 'P-X' });
    expect(escolherAdesoes([l], regras, new Set(['MLB1|SMART|P-X'])).escolhas).toHaveLength(0);
  });
});

describe('v113: relampago em paralelo', () => {
  // Caso real (print de 2026-12-17): Caixa de Lanterna com Full ativa, 3% programada e relampago na fila.
  it('entra sempre, alem da escolha normal, mesmo reduzindo e sem custo', () => {
    const { escolhas } = escolherAdesoes([linha({ diferencaPorVenda: 3 }), linha({ tipo: 'SMART_LIGHTNING', diferencaPorVenda: -14, lucroPorVenda: null })], regras);
    expect(escolhas.map((e) => e.linha.tipo)).toEqual(['SMART_LIGHTNING', 'SMART']);
    expect(escolhas[0].motivo).toMatch(/relampago: entra sempre/);
  });
  it('nao e barrada por programada; relampago programada nao barra as outras', () => {
    const a = escolherAdesoes([linha({ situacao: 'programada' }), linha({ diferencaPorVenda: 4 }), linha({ tipo: 'LIGHTNING', diferencaPorVenda: -5 })], regras);
    expect(a.escolhas.map((e) => e.linha.tipo)).toEqual(['LIGHTNING']);
    expect(a.pulados).toEqual({ 'ja tem promocao programada': 1 });
    const b = escolherAdesoes([linha({ tipo: 'SMART_LIGHTNING', situacao: 'programada' }), linha({ diferencaPorVenda: 4 })], regras);
    expect(b.escolhas.map((e) => e.linha.tipo)).toEqual(['SMART']);
  });
  it('nunca com prejuizo, chave desligada ou recusa recente', () => {
    expect(escolherAdesoes([linha({ tipo: 'LIGHTNING', daPrejuizo: true })], regras).pulados).toEqual({ 'relampago: da prejuizo': 1 });
    expect(escolherAdesoes([linha({ tipo: 'LIGHTNING' })], { ...regras, relampago: false }).escolhas).toHaveLength(0);
    expect(escolherAdesoes([linha({ tipo: 'LIGHTNING', promocaoId: 'P-Z' })], regras, new Set(['MLB1|LIGHTNING|P-Z'])).escolhas).toHaveLength(0);
  });
  it('vem primeiro na lista, para o teto por rodada nao corta-la', () => {
    const { escolhas } = escolherAdesoes([linha({ itemId: 'MLB9', diferencaPorVenda: 50 }), linha({ tipo: 'LIGHTNING', diferencaPorVenda: -2 })], regras);
    expect(escolhas[0].linha.tipo).toBe('LIGHTNING');
  });
});

describe('v114: sair da promocao anterior', () => {
  // Caso real (print de 2026-12-17): Par Lanterna Traseira Guerra, MLB5055956453.
  const agora = Date.parse('2026-12-17T15:00:00Z');
  const base = { itemId: 'MLB5055956453', titulo: 'Par Lanterna', statusAnuncio: 'active', precoAtual: 269.99, semEfeito: false, ofertaId: null } as any;
  const ativa = { ...base, tipo: 'SMART', promocaoId: 'P-A', ofertaId: 'OFFER-A', situacao: 'ativa', precoProposto: 213.39, voceRecebe: 166.66, inicio: '2026-12-01T00:00:00Z', fim: '2027-01-04T23:59:59Z' };
  const prog = { ...base, tipo: 'SMART', promocaoId: 'P-B', situacao: 'programada', precoProposto: 213.39, voceRecebe: 168.26, inicio: '2026-12-14T00:00:00Z', fim: '2027-01-11T23:59:59Z' };
  const relam = { ...base, tipo: 'LIGHTNING', promocaoId: 'P-R', situacao: 'programada', precoProposto: 211.25, voceRecebe: 190, inicio: '2026-12-21T15:00:00Z', fim: '2026-12-22T03:00:00Z' };
  const r = { ...REGRAS_PADRAO, ligado: true };

  it('sai da ativa quando ja esta numa programada que paga mais, ja comecou e vai ate depois', () => {
    const s = escolherSaidas([ativa, prog, relam], r, agora);
    expect(s.map((x) => x.linha.promocaoId)).toEqual(['P-A']);
    expect(s[0].motivo).toMatch(/R\$ 1,60 a mais/);
  });
  it('nao sai se a nova ainda nao comecou, acaba antes, paga pouco a mais ou a chave esta desligada', () => {
    expect(escolherSaidas([ativa, { ...prog, inicio: '2026-12-20T00:00:00Z' }], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, { ...prog, fim: '2026-12-31T00:00:00Z' }], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, { ...prog, voceRecebe: 166.9 }], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, prog], { ...r, sairDaAnterior: false }, agora)).toHaveLength(0);
  });
  it('relampago nunca tira a anterior, e ativa relampago nunca sai', () => {
    expect(escolherSaidas([ativa, relam], r, agora)).toHaveLength(0);
    expect(escolherSaidas([{ ...ativa, tipo: 'LIGHTNING' }, prog], r, agora)).toHaveLength(0);
  });
  it('conta a proposta aderida nesta rodada; nao repete o que ja saiu', () => {
    const prop = { ...prog, situacao: 'proposta' };
    expect(escolherSaidas([ativa, prop], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, prop], r, agora, [prop])).toHaveLength(1);
    expect(escolherSaidas([ativa, prog], r, agora, [], new Set(['MLB5055956453|SMART|P-A']))).toHaveLength(0);
  });
});

describe('validarRegras', () => {
  it('as duas chaves sao independentes e os numeros ficam na faixa', () => {
    const r = validarRegras({ simular: true, ganhoMinimo: '1,5', margemMinimaPct: 500, maxPorRodada: 0 });
    expect(r).toMatchObject({ simular: true, ligado: false, ganhoMinimo: 1.5, margemMinimaPct: 90, maxPorRodada: 1 });
    expect(validarRegras({ ligado: true }, r)).toMatchObject({ simular: true, ligado: true, ganhoMinimo: 1.5 });
  });
  it('padrao: tudo desligado', () => {
    expect(validarRegras(undefined)).toMatchObject({ simular: false, ligado: false });
  });
});

describe('simulacao', () => {
  it('registra uma vez por proposta e guarda a primeira decisao', () => {
    const d = { itemId: 'MLB1', titulo: 't', tipo: 'SMART', rotulo: 'r', nome: null, promocaoId: 'P', chave: 'MLB1|SMART|P', precoAtual: 100, precoProposto: 90, diferencaPorVenda: 2, lucroPorVenda: null, motivo: 'm', acao: 'aderiria' as const, detalhe: null };
    const l = linha({ fim: '2026-12-10T00:00:00Z' });
    const a = registrarSimuladas({}, [{ d, l }], '2026-12-04T00:00:00Z');
    const b = registrarSimuladas(a, [{ d: { ...d, diferencaPorVenda: 5 }, l }], '2026-12-04T06:00:00Z');
    expect(b['MLB1|SMART|P']).toMatchObject({ decididaEm: '2026-12-04T00:00:00Z', ultimaVezEscolhida: '2026-12-04T06:00:00Z', diferencaPorVenda: 2 });
  });
  it('janela vai da decisao ate hoje ou o fim da promocao', () => {
    const agora = Date.parse('2026-12-08T15:00:00Z');
    expect(janelaDaSimulada({ decididaEm: '2026-12-04T15:00:00Z', inicio: null, fim: null }, agora)).toEqual({ de: '2026-12-04', ate: '2026-12-08', dias: 5 });
    expect(janelaDaSimulada({ decididaEm: '2026-12-04T15:00:00Z', inicio: '2026-12-05T10:00:00Z', fim: '2026-12-06T10:00:00Z' }, agora)).toEqual({ de: '2026-12-05', ate: '2026-12-06', dias: 2 });
    expect(janelaDaSimulada({ decididaEm: '2026-12-04T15:00:00Z', inicio: '2026-12-20T10:00:00Z', fim: null }, agora)).toBeNull();
  });
  it('recusas das ultimas 24h', () => {
    const agora = Date.parse('2026-12-04T12:00:00Z');
    const dec = (chave: string, acao: any) => ({ chave, acao }) as any;
    const s = recusadasRecentes(
      [
        { quando: '2026-12-04T06:00:00Z', decisoes: [dec('a', 'recusada'), dec('b', 'aderiu')] } as any,
        { quando: '2026-12-02T06:00:00Z', decisoes: [dec('c', 'recusada')] } as any,
      ],
      agora,
    );
    expect([...s]).toEqual(['a']);
  });
});

describe('v88: anuncio sem promocao ativa', () => {
  // Caso real (print de 2026-12-07): lanterna MB a R$ 189,99, sem promocao, quatro propostas que reduzem.
  const base = { itemId: 'MLB4499382944', titulo: 'Lanterna MB', situacao: 'proposta', precoAtual: 189.99, voceRecebeHoje: 140, statusAnuncio: 'active', semEfeito: false };
  const L = [
    { ...base, tipo: 'SMART_LIGHTNING', promocaoId: 'P-R1', precoProposto: 166, voceRecebe: 125.82, diferencaPorVenda: -14.18, fim: null },
    { ...base, tipo: 'SMART_LIGHTNING', promocaoId: 'P-R2', precoProposto: 166.19, voceRecebe: 124, diferencaPorVenda: -16, fim: null },
    { ...base, tipo: 'SELLER_CAMPAIGN', promocaoId: 'C-NOV', precoProposto: 180.49, voceRecebe: 136.58, diferencaPorVenda: -3.42, fim: '2026-12-09T23:59:59' },
    { ...base, tipo: 'DEAL', promocaoId: 'P-LIQ', precoProposto: 180.49, voceRecebe: 136.58, diferencaPorVenda: -3.42, fim: '2026-12-13T23:59:59' },
  ] as any[];
  const r = { ...REGRAS_PADRAO, ligado: true, semPromocao: true, relampago: false };

  it('desligado: nao entra (reduz o que recebe)', () => {
    expect(escolherAdesoes(L, { ...r, semPromocao: false }).escolhas).toHaveLength(0);
  });
  it('ligado: entra na que deixa recebendo mais; empate vai para a que dura mais', () => {
    const { escolhas } = escolherAdesoes(L, r);
    expect(escolhas.map((e) => e.linha.promocaoId)).toEqual(['P-LIQ']);
    expect(escolhas[0].motivo).toContain('anuncio sem promocao');
  });
  it('anuncio que ja tem promocao ativa: regra nao vale', () => {
    const comAtiva = [...L, { ...base, tipo: 'SMART', promocaoId: 'P-AT', situacao: 'ativa', precoProposto: 185, diferencaPorVenda: 0 }];
    expect(escolherAdesoes(comAtiva as any, r).escolhas).toHaveLength(0);
  });
  it('respeita desconto maximo e lucro minimo', () => {
    expect(escolherAdesoes(L, { ...r, descontoMaxPct: 3 }).pulados).toEqual({ 'sem promocao: desconto acima do maximo': 1, 'relampago desligada nas regras': 2 });
    const comCusto = L.map((l) => ({ ...l, lucroPorVenda: 10 }));
    expect(escolherAdesoes(comCusto, r).escolhas).toHaveLength(0);
    expect(escolherAdesoes(L.map((l) => ({ ...l, daPrejuizo: true })), r).escolhas).toHaveLength(0);
  });
});
