import { describe, expect, it } from 'vitest';
import { comVendasPorDia, contaNoPreco, escolherAdesoes, escolherSaidas, montarPrevia, motivoNoPrecoDoMl, sobrepoe, janelaDaSimulada, motivoParaPular, recusadasRecentes, REGRAS_PADRAO, registrarSimuladas, validarRegras, type Linha, type RegrasAuto } from './promocoesAuto';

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
    // v115: MLB2 nao tem promocao nas datas, entao entra na melhor mesmo reduzindo
    expect(escolhas.map((e) => e.linha.itemId)).toEqual(['MLB2']);
    expect(pulados).toEqual({ 'ja tem promocao programada': 1 });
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
    const s = escolherSaidas([ativa, prog], r, agora);
    expect(s.map((x) => x.linha.promocaoId)).toEqual(['P-A']);
    expect(s[0].motivo).toMatch(/R\$ 1,60 a mais/);
  });
  it('nao sai se a nova ainda nao comecou, acaba antes, paga pouco a mais ou a chave esta desligada', () => {
    expect(escolherSaidas([ativa, { ...prog, inicio: '2026-12-20T00:00:00Z' }], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, { ...prog, fim: '2026-12-31T00:00:00Z' }], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, { ...prog, voceRecebe: 166.9 }], r, agora)).toHaveLength(0);
    expect(escolherSaidas([ativa, prog], { ...r, sairDaAnterior: false }, agora)).toHaveLength(0);
  });
  it('v121: com relampago ativa, programada ou aderida agora, nao sai de nenhuma', () => {
    expect(escolherSaidas([ativa, prog, relam], r, agora)).toHaveLength(0);
    const relAgora = { ...relam, situacao: 'proposta' };
    expect(escolherSaidas([ativa, prog, relAgora], r, agora)).toHaveLength(1);
    expect(escolherSaidas([ativa, prog, relAgora], r, agora, [relAgora])).toHaveLength(0);
    expect(escolherSaidas([ativa, prog, { ...relam, situacao: 'ativa' }], r, agora)).toHaveLength(0);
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

describe('v116: lucro por dia com o historico', () => {
  // Caso real (print de 2026-12-17): Sensor TPMS, custo baixo, vende historicamente perto de R$ 35.
  const base = { itemId: 'MLB4109133481', titulo: 'Sensor TPMS', rotulo: 'Campanha', nome: null, statusAnuncio: 'active', precoAtual: 34.91, voceRecebeHoje: 23.87, lucroHoje: 13.87, ofertaId: null } as any;
  const natal = { ...base, tipo: 'DEAL', promocaoId: 'NATAL', nome: 'Natal', situacao: 'ativa', precoProposto: 34.91, voceRecebe: 23.87, lucroPorVenda: 13.87, diferencaPorVenda: 0, semEfeito: false, inicio: '2026-12-13T00:00:00', fim: '2026-12-24T23:59:59' };
  const natalMelhorar = { ...base, tipo: 'DEAL', promocaoId: 'NATAL-2', nome: 'Natal', situacao: 'proposta', precoProposto: 34.56, voceRecebe: 23.56, lucroPorVenda: 13.56, diferencaPorVenda: -0.31, semEfeito: false, inicio: '2026-12-13T00:00:00', fim: '2026-12-24T23:59:59' };
  const melhorDeTodos = { ...base, tipo: 'PRICE_DISCOUNT', promocaoId: 'MDT', nome: 'O melhor de todos os dias', situacao: 'programada', precoProposto: 74.95, voceRecebe: 57.81, lucroPorVenda: 47.81, diferencaPorVenda: 33.94, semEfeito: false, inicio: '2026-12-21T00:00:00', fim: '2027-01-11T23:59:59' };
  const dezembro = { ...base, tipo: 'SELLER_CAMPAIGN', promocaoId: 'DEZ', nome: 'DEZEMBRO', situacao: 'proposta', precoProposto: 36.99, voceRecebe: 25.7, lucroPorVenda: 15.7, diferencaPorVenda: null, semEfeito: true, inicio: '2026-12-08T00:00:00', fim: '2027-01-07T23:59:59' };
  const L = [natal, natalMelhorar, melhorDeTodos, dezembro] as any[];
  // historico: ~3 por dia perto de R$ 35, quase nada perto de R$ 75
  const estimar = (_id: string, p: number | null) => (p == null ? null : p < 50 ? { porDia: 3, dias: 200 } : { porDia: 0.2, dias: 30 });
  const r = { ...REGRAS_PADRAO, ligado: true };

  it('com historico: entra na DEZEMBRO, que segura o preco depois que a Natal acaba', () => {
    const { escolhas } = escolherAdesoes(comVendasPorDia(L, estimar), r);
    expect(escolhas.map((e) => e.linha.promocaoId)).toEqual(['DEZ']);
    expect(escolhas[0].depoisDaAtual).toBe(true);
    expect(escolhas[0].motivo).toMatch(/segura o preco depois que a atual acaba \(24\/12\)/);
  });
  it('sem historico (ou com a regra desligada): a de R$ 74,95 parece melhor por venda e barra a DEZEMBRO', () => {
    expect(escolherAdesoes(comVendasPorDia(L, () => null), r).escolhas).toHaveLength(0);
    expect(escolherAdesoes(comVendasPorDia(L, estimar), { ...r, lucroPorDia: false }).escolhas).toHaveLength(0);
  });
  it('reduz por venda mas vende mais: entra pelo lucro por dia, com margem minima', () => {
    const atual = { ...base, precoAtual: 45, voceRecebeHoje: 32, lucroHoje: 22 };
    const prop = { ...atual, tipo: 'DEAL', promocaoId: 'P-BAIXO', situacao: 'proposta', precoProposto: 34.9, voceRecebe: 23.8, lucroPorVenda: 13.8, diferencaPorVenda: -8.2, semEfeito: false, inicio: null, fim: null };
    const est = (_id: string, p: number | null) => (p == null ? null : p < 40 ? { porDia: 3, dias: 200 } : { porDia: 1, dias: 60 });
    const { escolhas } = escolherAdesoes(comVendasPorDia([prop as any], est), r);
    expect(escolhas.map((e) => e.caminho)).toEqual(['lucroDia']);
    expect(escolhas[0].motivo).toMatch(/lucra R\$ 19,40 a mais por dia: vende ~3,0\/dia/);
    // margem minima: 13,8 / 34,9 = 39%; com 50% nao entra
    expect(escolherAdesoes(comVendasPorDia([prop as any], est), { ...r, margemMinimaPct: 50 }).escolhas).toHaveLength(0);
    // sem custo no Tiny nao usa o lucro por dia
    expect(escolherAdesoes(comVendasPorDia([{ ...prop, lucroPorVenda: null, lucroHoje: null } as any], est), r).escolhas).toHaveLength(0);
  });
  it('a previa mostra vendas e lucro por dia', () => {
    const p = montarPrevia(comVendasPorDia(L, estimar), r);
    const dez = p[0].linhas.find((x) => x.nome === 'DEZEMBRO')!;
    expect(dez).toMatchObject({ decisao: 'entra', vendasDia: 3, lucroDia: 47.1 });
  });
});

describe('v117: anuncio caro que nao vende (Par Lanterna Guerra Diamond, R$ 669)', () => {
  const base = { itemId: 'MLB4850761559', titulo: 'Diamond', rotulo: 'Campanha', nome: null, statusAnuncio: 'active', precoAtual: 669, voceRecebeHoje: 560, lucroHoje: 460, ofertaId: null, semEfeito: false } as any;
  const L = [
    { ...base, tipo: 'SMART', promocaoId: 'RT-1', situacao: 'proposta', precoProposto: 293.43, voceRecebe: 242.56, lucroPorVenda: 142.56, diferencaPorVenda: -317.44, inicio: '2026-12-01T00:00:00', fim: '2027-01-04T23:59:59' },
    { ...base, tipo: 'SMART', promocaoId: 'EXP', situacao: 'proposta', precoProposto: 284.99, voceRecebe: 235.61, lucroPorVenda: 135.61, diferencaPorVenda: -324.39, inicio: '2026-12-14T00:00:00', fim: '2027-01-11T23:59:59' },
    { ...base, tipo: 'PRICE_DISCOUNT', promocaoId: 'MDT', situacao: 'programada', precoProposto: 635.55, voceRecebe: 532.23, lucroPorVenda: 432.23, diferencaPorVenda: -27.77, inicio: '2026-12-21T00:00:00', fim: '2027-01-11T23:59:59' },
  ] as any[];
  const r = { ...REGRAS_PADRAO, ligado: true };
  it('a R$ 669 vende ~0 por dia (fotos diarias): entra na de 57% que mais lucra por dia', () => {
    const est = (_id: string, p: number | null) => (p == null ? null : p < 400 ? { porDia: 1.2, dias: 90 } : { porDia: 0, dias: 20 });
    const { escolhas } = escolherAdesoes(comVendasPorDia(L, est), r);
    expect(escolhas.map((e) => [e.linha.promocaoId, e.caminho])).toEqual([['RT-1', 'lucroDia']]);
  });
  it('sem saber o que vende a R$ 669: barra pelo desconto maximo de 15%, como antes', () => {
    const est = (_id: string, p: number | null) => (p == null ? null : p < 400 ? { porDia: 1.2, dias: 90 } : null);
    const a = escolherAdesoes(comVendasPorDia(L, est), r);
    expect(a.escolhas).toHaveLength(0);
    expect(a.porProposta.find((x) => x.linha.promocaoId === 'RT-1')!.motivo).toMatch(/desconto acima do maximo/);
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

  it('v115: vale sempre, mesmo com a chave antiga desligada', () => {
    expect(escolherAdesoes(L, { ...r, semPromocao: false }).escolhas.map((e) => e.linha.promocaoId)).toEqual(['P-LIQ']);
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

describe('v115: a de maior lucro por anuncio, igual ao FlashPromo', () => {
  // Caso real (print de 2026-12-17): Par Lanterna Traseira Guerra Led, MLB3616985151, a R$ 229,99 sem
  // promocao. Entrou na oferta do dia (relampago, R$ 155,11) e deixou de fora as que pagam ~R$ 165.
  const base = { itemId: 'MLB3616985151', titulo: 'Par Lanterna Traseira Guerra Led', statusAnuncio: 'active', precoAtual: 229.99, voceRecebeHoje: 176.5, semEfeito: false, ofertaId: null, situacao: 'proposta' } as any;
  const p = (o: any) => ({ ...base, ...o, diferencaPorVenda: Math.round((o.voceRecebe - 176.5) * 100) / 100 });
  const print = [
    p({ tipo: 'SMART', promocaoId: 'EXP', nome: 'Nova proposta para ganhar exposicao', precoProposto: 216.09, voceRecebe: 164.78, inicio: '2026-12-14T00:00:00', fim: '2027-01-11T23:59:59' }),
    p({ tipo: 'SMART', promocaoId: 'TAR1', nome: 'Com reducao de tarifas', precoProposto: 217.11, voceRecebe: 165.61, inicio: '2026-12-01T00:00:00', fim: '2027-01-04T23:59:59' }),
    p({ tipo: 'SMART', promocaoId: 'TAR2', nome: 'Com reducao de tarifas', precoProposto: 217.11, voceRecebe: 165.53, inicio: '2026-12-01T00:00:00', fim: '2027-01-04T23:59:59' }),
    p({ tipo: 'DOD', promocaoId: 'DOD', nome: 'Oferta do dia', situacao: 'programada', precoProposto: 207, voceRecebe: 155.11, inicio: '2026-12-24T00:00:00', fim: '2026-12-24T23:59:59' }),
    p({ tipo: 'DEAL', promocaoId: 'MELHOR', nome: 'O melhor de todos os dias', precoProposto: 218.49, voceRecebe: 165.22, inicio: '2026-12-21T00:00:00', fim: '2027-01-11T23:59:59' }),
    p({ tipo: 'SELLER_CAMPAIGN', promocaoId: 'DEZ', nome: 'DEZEMBRO', precoProposto: 218.49, voceRecebe: 165.22, inicio: '2026-12-08T00:00:00', fim: '2027-01-07T23:59:59' }),
  ];
  const r = { ...REGRAS_PADRAO, ligado: true };

  it('entra na que paga mais (reducao de tarifas, R$ 165,61); as outras das mesmas datas ficam de fora com o motivo', () => {
    const a = escolherAdesoes(print, r);
    expect(a.escolhas.map((e) => e.linha.promocaoId)).toEqual(['TAR1']);
    expect(a.escolhas[0].caminho).toBe('semPromocao');
    const fora = a.porProposta.filter((x) => !x.entra);
    expect(fora.map((x) => x.linha.promocaoId).sort()).toEqual(['DEZ', 'EXP', 'MELHOR', 'TAR2']);
    expect(fora.every((x) => /opcao melhor nas mesmas datas \(Com reducao de tarifas/.test(x.motivo))).toBe(true);
  });
  it('com custo no Tiny, decide pelo lucro', () => {
    const comLucro = print.map((l) => ({ ...l, lucroPorVenda: l.promocaoId === 'DEZ' ? 60 : 40 }));
    expect(escolherAdesoes(comLucro, r).escolhas.map((e) => e.linha.promocaoId)).toEqual(['DEZ']);
  });
  it('uma pior entra em datas sem uma melhor valendo', () => {
    const a = escolherAdesoes(
      [
        p({ tipo: 'SMART', promocaoId: 'A', precoProposto: 217, voceRecebe: 166, inicio: '2026-12-01T00:00:00', fim: '2026-12-10T23:59:59' }),
        p({ tipo: 'DEAL', promocaoId: 'B', precoProposto: 210, voceRecebe: 160, inicio: '2026-12-15T00:00:00', fim: '2026-12-31T23:59:59' }),
      ],
      r,
    );
    expect(a.escolhas.map((e) => e.linha.promocaoId).sort()).toEqual(['A', 'B']);
  });
  it('programada so barra as das datas dela que pagam menos', () => {
    const prog = p({ tipo: 'SMART', promocaoId: 'PG', situacao: 'programada', precoProposto: 214, voceRecebe: 162, inicio: '2026-12-20T00:00:00', fim: '2026-12-31T23:59:59' });
    const melhor = p({ tipo: 'DEAL', promocaoId: 'M', precoProposto: 217, voceRecebe: 166, inicio: '2026-12-18T00:00:00', fim: '2027-01-05T23:59:59' });
    const pior = p({ tipo: 'DEAL', promocaoId: 'W', precoProposto: 205, voceRecebe: 158, inicio: '2026-12-22T00:00:00', fim: '2026-12-28T23:59:59' });
    expect(escolherAdesoes([prog, melhor], r).escolhas.map((e) => e.linha.promocaoId)).toEqual(['M']);
    const b = escolherAdesoes([prog, pior], r);
    expect(b.escolhas).toHaveLength(0);
    expect(b.porProposta[0].motivo).toMatch(/opcao melhor/);
  });
  it('promocao ativa nas datas: so entra o que paga mais que ela', () => {
    const ativa = p({ tipo: 'SMART', promocaoId: 'AT', situacao: 'ativa', precoProposto: 216, voceRecebe: 165.4, inicio: '2026-12-01T00:00:00', fim: '2026-12-31T23:59:59' });
    const linhas = [ativa, ...print.filter((l) => l.situacao === 'proposta')].map((l: any) => ({ ...l, diferencaPorVenda: l.situacao === 'ativa' ? 0 : Math.round((l.voceRecebe - 165.4) * 100) / 100 }));
    const a = escolherAdesoes(linhas, { ...r, ganhoMinimo: 0.1 });
    expect(a.escolhas.map((e) => e.linha.promocaoId)).toEqual(['TAR1']);
    expect(a.escolhas[0].caminho).toBe('ganho');
  });
  it('a previa mostra o que entra, o que fica de fora e o que ja participa', () => {
    const [an] = montarPrevia(print, r);
    expect(an.entram).toBe(1);
    expect(an.linhas[0]).toMatchObject({ decisao: 'entra' });
    expect(an.linhas.find((l) => l.tipo === 'DOD')).toMatchObject({ decisao: 'ja tem' });
  });
  it('datas sem fuso sao de Brasilia; sem data conta como sobreposta', () => {
    expect(sobrepoe({ inicio: '2026-12-01T00:00:00', fim: '2026-12-10T23:59:59' }, { inicio: '2026-12-11T00:00:00', fim: null })).toBe(false);
    expect(sobrepoe({ inicio: null, fim: null }, { inicio: '2027-01-01T00:00:00', fim: null })).toBe(true);
  });
});

describe('v115: conta refeita no preco que o ML vai aplicar', () => {
  const l = { itemId: 'MLB1', tipo: 'SMART', rotulo: 'Co-participacao', nome: null, situacao: 'proposta', statusAnuncio: 'active', precoAtual: 229.99, precoOriginal: 229.99, voceRecebeHoje: 176.5, mlBanca: 0, precoProposto: 217.11, voceRecebe: 165.61, diferencaPorVenda: -10.89, semEfeito: false, inicio: null, fim: null } as any;
  const fichas = { porItem: { MLB1: 'SKU1' }, porSku: { SKU1: { custoUnitario: 100, impostoPct: 10 } } } as any;
  it('refaz recebe, ganho, desconto e lucro no preco novo', () => {
    const n = contaNoPreco(l, 210, 25.2, 20, fichas);
    expect(n).toMatchObject({ precoProposto: 210, voceRecebe: 164.8, diferencaPorVenda: -11.7, lucroPorVenda: 43.8 });
    expect(n.descontoPercentual).toBeCloseTo(8.69, 2);
  });
  it('confere de novo a regra pela qual entrou', () => {
    const r = { ...REGRAS_PADRAO, descontoMaxPct: 8 };
    expect(motivoNoPrecoDoMl(contaNoPreco(l, 217.11, 31.5, 20, fichas), 'semPromocao', r, [])).toBeNull();
    expect(motivoNoPrecoDoMl(contaNoPreco(l, 200, 24, 20, fichas), 'semPromocao', r, [])).toMatch(/desconto acima/);
    expect(motivoNoPrecoDoMl(contaNoPreco(l, 120, 15, 20, fichas), 'semPromocao', r, [])).toMatch(/prejuizo/);
  });
});
