import { describe, expect, it } from 'vitest';
import { agruparCompatibilidade, cortarFrase, falasSugeridas, paraFalar, alinharFalas, iniciosDasCenas, trechosDaLegenda, trilhaValida, fraseDoAtributo, tituloCurto, cortar, duracaoTotal, encurtarTitulo, extrairBeneficios, fmtPreco, montarFiltro, montarRoteiro, quebrarLinhas, textoPermitido } from './videos';

describe('textos do video', () => {
  it('corta sem partir palavra', () => {
    expect(cortar('Lanterna tatica recarregavel', 16)).toBe('Lanterna tatica');
    expect(cortar('curto', 16)).toBe('curto');
  });

  it('quebra em linhas equilibradas', () => {
    expect(quebrarLinhas('Bateria recarregável via USB', 24)).toEqual(['Bateria recarregável', 'via USB']);
    expect(quebrarLinhas('Zoom ajustável de foco', 24)).toEqual(['Zoom ajustável de foco']);
  });

  it('limita o numero de linhas e marca o corte', () => {
    const l = quebrarLinhas('um dois tres quatro cinco seis sete oito nove dez onze doze', 10, 2);
    expect(l).toHaveLength(2);
    expect(l[1].endsWith('…')).toBe(true);
    expect(l.every((x) => x.length <= 10)).toBe(true);
  });

  it('encurta o titulo do anuncio', () => {
    expect(encurtarTitulo('Lanterna Tática Recarregável Led Super Potente Zoom À Prova D\'água', 30).length).toBeLessThanOrEqual(30);
  });

  it('barra o que o clip do ML nao aceita', () => {
    for (const t of ['Frete grátis para todo o Brasil', 'Só R$ 89,90', '50% de desconto', 'Chame no WhatsApp', 'O melhor do mercado', 'Envio imediato', 'Acompanha nota fiscal'])
      expect(textoPermitido(t), t).toBe(false);
    for (const t of ['Bateria recarregável via USB', 'Corpo em alumínio resistente', 'Acompanha 50 unidades'])
      expect(textoPermitido(t), t).toBe(true);
  });

  it('formata o preco', () => {
    expect(fmtPreco(1289.9)).toBe('R$ 1.289,90');
  });
});

describe('beneficios sugeridos', () => {
  const descricao = [
    'LANTERNA TÁTICA',
    'Características:',
    '- Bateria recarregável via USB',
    '• Zoom ajustável de foco',
    '✅ Frete grátis para todo o Brasil',
    '- Corpo em alumínio resistente',
    'Texto corrido bem comprido que explica a historia da empresa e nao serve como beneficio curto para um video.',
  ].join('\n');

  it('prefere as linhas com marcador e tira as proibidas', () => {
    expect(extrairBeneficios(descricao)).toEqual(['Bateria recarregável via USB', 'Zoom ajustável de foco', 'Corpo em alumínio resistente']);
  });

  it('completa com a ficha tecnica, sem atributos internos', () => {
    const b = extrairBeneficios('- Bateria recarregável via USB', [
      { id: 'GTIN', name: 'Código universal', value_name: '789' },
      { id: 'MATERIAL', name: 'Material', value_name: 'Alumínio' },
      { id: 'IS_WATERPROOF', name: 'É à prova d\'água', value_name: 'Sim' },
      { id: 'WITH_X', name: 'Com X', value_name: 'Não' },
    ]);
    expect(b).toEqual(['Bateria recarregável via USB', 'Material: Alumínio', 'À prova d\'água']);
  });

  it('tira o numero da lista, mas nao o numero do beneficio', () => {
    expect(extrairBeneficios('1. Bateria de longa duração\n- 3 modos de luz: forte, fraco e pisca')).toEqual(['Bateria de longa duração', '3 modos de luz: forte, fraco e pisca']);
  });

  it('nunca passa de 4', () => {
    expect(extrairBeneficios(Array.from({ length: 9 }, (_, i) => `- Beneficio numero ${i} do produto`).join('\n'))).toHaveLength(4);
  });
});

describe('roteiro', () => {
  it('abertura + um por beneficio + final, dentro do que o ML aceita (10 a 60 s)', () => {
    const c = montarRoteiro({ titulo: 'Lanterna', beneficios: ['a b c d e f', 'g h i j k l', 'm n o p q r', 's t u v x z', 'sobra'] }, 3);
    expect(c.map((x) => x.tipo)).toEqual(['abertura', 'beneficio', 'beneficio', 'beneficio', 'beneficio', 'final']);
    expect(c.map((x) => x.foto)).toEqual([0, 1, 2, 0, 1, 0]);
    expect(duracaoTotal(c)).toBeGreaterThanOrEqual(12);
    expect(duracaoTotal(c)).toBeLessThanOrEqual(20);
  });

  it('sem beneficios estica ate 12 s', () => {
    expect(duracaoTotal(montarRoteiro({ titulo: 'Lanterna', beneficios: [] }, 1))).toBeGreaterThanOrEqual(12);
  });

  it('preco so entra quando pedido', () => {
    const fim = (p: any) => montarRoteiro(p, 2).at(-1)!.preco;
    expect(fim({ titulo: 'x', beneficios: [], preco: 89.9 })).toBeNull();
    expect(fim({ titulo: 'x', beneficios: [], preco: 89.9, comPreco: true })).toBe('R$ 89,90');
  });

  it('o filtro tem uma entrada por cena com foto e termina em [v]', () => {
    const cenas = montarRoteiro({ titulo: 'Lanterna', beneficios: ['Bateria recarregável', 'Zoom ajustável'] }, 2);
    const textos: string[] = [];
    const { filtro, entradasDeFoto } = montarFiltro(cenas, {
      fotos: ['/tmp/a.jpg', '/tmp/b.jpg'], logo: '/tmp/logo.png', fonteTitulo: '/tmp/t.ttf', fonteTexto: '/tmp/x.ttf',
      texto: (t) => { textos.push(t); return `/tmp/t${textos.length}.txt`; },
    });
    expect(entradasDeFoto.map((e) => e.arquivo)).toEqual(['/tmp/a.jpg', '/tmp/b.jpg', '/tmp/a.jpg', '/tmp/a.jpg']); // o final usa a foto 1
    expect(filtro.endsWith('[v]')).toBe(true);
    expect(textos).toContain('Bateria recarregável');
    expect(filtro).not.toContain('Bateria'); // o texto vai por arquivo, nunca dentro do filtro
  });
});

describe('v77: frases e titulo', () => {
  it('diz o atributo como gente fala', () => {
    expect(fraseDoAtributo('Inclui controlador de cor', 'Sim')).toBe('Já vem com controlador de cor');
    expect(fraseDoAtributo('É dimerizável', 'Sim')).toBe('Dimerizável');
    expect(fraseDoAtributo('Quantidade de LEDs por metro', '60')).toBe('60 LEDs por metro');
    expect(fraseDoAtributo('Material', 'Alumínio')).toBe('Material: Alumínio');
    expect(fraseDoAtributo('Inclui fonte', 'Não')).toBeNull();
  });

  it('titulo curto nao termina em voltagem, conector nem preposicao', () => {
    expect(tituloCurto('Fita Led 5m Ultra Rgb + Fonte + Controle 127 220v Bivolt', 56)).toBe('Fita Led 5m Ultra Rgb + Fonte + Controle');
    expect(tituloCurto('Lanterna Tática Recarregável Led Super Potente Com Zoom', 40)).toBe('Lanterna Tática Recarregável Led Super');
    expect(tituloCurto('Lanterna', 40)).toBe('Lanterna');
  });
});

describe('v78: trilha e atributos sem apelo', () => {
  it('trilha desconhecida cai na padrao; "nenhuma" e respeitada', () => {
    expect(trilhaValida('suave')).toBe('suave');
    expect(trilhaValida('nenhuma')).toBe('nenhuma');
    expect(trilhaValida('../../etc/passwd')).toBe('animada');
    expect(trilhaValida(undefined)).toBe('animada');
  });

  it('nao sugere atributo interno do ML', () => {
    expect(extrairBeneficios('', [
      { id: 'X1', name: 'Tipo da embalagem do vendor', value_name: 'Sem embalagem' },
      { id: 'X2', name: 'Origem do dado do pacote de fábrica', value_name: 'Seller' },
      { id: 'X3', name: 'Características do produto', value_name: 'Sem validade' },
      { id: 'X4', name: 'Tensão', value_name: '12V/24V' },
    ])).toEqual(['Tensão: 12V/24V']);
  });
});

describe('v79: narracao e legenda', () => {
  it('alinha as falas com as cenas (o final e sempre a ultima)', () => {
    expect(alinharFalas(['abre', 'b1', 'b2', 'fim'], 2)).toEqual(['abre', 'b1', 'b2', 'fim']);
    expect(alinharFalas(['abre', 'fim'], 2)).toEqual(['abre', '', '', 'fim']);
    expect(alinharFalas(['abre', 'b1', 'b2', 'b3', 'fim'], 2)).toEqual(['abre', 'b1', 'b2', 'fim']);
    expect(alinharFalas(undefined, 3)).toEqual([]);
  });

  it('a cena estica para caber a fala e as outras ficam como estavam', () => {
    const p = { titulo: 'Lanterna', beneficios: ['Bivolt', 'Resistente', 'Com chicote'], falas: ['abre', 'uma fala comprida', '', '', 'fim'] };
    const sem = montarRoteiro(p, 3);
    const com = montarRoteiro(p, 3, [null, { arquivo: '/tmp/a.mp3', duracao: 5 }, null, null, null]);
    expect(com[1].duracao).toBeGreaterThan(6);
    expect(com[1].fala).toBe('uma fala comprida');
    expect(com[0].audio).toBeUndefined();
    expect(com[2].duracao).toBe(sem[2].duracao);
  });

  it('cada cena comeca onde a anterior termina menos a transicao', () => {
    const c = montarRoteiro({ titulo: 'x', beneficios: ['a b c d', 'e f g h', 'i j k l'] }, 2);
    const ini = iniciosDasCenas(c);
    expect(ini[0]).toBe(0);
    expect(ini[1]).toBeCloseTo(c[0].duracao - 0.45, 3);
    expect(ini.at(-1)! + c.at(-1)!.duracao).toBeCloseTo(duracaoTotal(c), 1);
  });

  it('legenda: trechos de ate 2 linhas, em ordem, cobrindo a fala inteira', () => {
    const fala = 'Os LEDs de alto brilho deixam o veículo visível de longe na estrada, de dia e de noite.';
    const t = trechosDaLegenda(fala, 5);
    expect(t.length).toBeGreaterThan(1);
    expect(t.every((x) => x.linhas.length <= 2 && x.linhas.every((l) => l.length <= 30))).toBe(true);
    expect(t.map((x) => x.linhas.join(' ')).join(' ')).toBe(fala);
    for (let i = 1; i < t.length; i++) expect(t[i].de).toBeCloseTo(t[i - 1].ate, 2);
    expect(t[0].de).toBe(0.35);
    expect(t.at(-1)!.ate).toBeCloseTo(0.35 + 5 + 0.35, 1);
  });
});

describe('v80: falas sugeridas e leitura do locutor', () => {
  it('sugere abertura, uma fala por beneficio e o fecho', () => {
    expect(falasSugeridas('Lanterna de cabeça', ['Recarregável por USB', 'Resiste à chuva!'])).toEqual(['Lanterna de cabeça.', 'Recarregável por USB.', 'Resiste à chuva!', 'Veja todos os detalhes no anúncio.']);
    expect(alinharFalas(falasSugeridas('X', ['a', 'b']), 2)).toHaveLength(4);
  });
  it('le unidades e abreviacoes por extenso', () => {
    expect(paraFalar('Alcance de 200 m')).toBe('Alcance de 200 metros');
    expect(paraFalar('Tapete 60x60 cm')).toBe('Tapete 60 por 60 centímetros');
    expect(paraFalar('Kit c/ 2 un')).toBe('Kit com 2 unidades');
    expect(paraFalar('Material: Alumínio')).toBe('Material, Alumínio');
    expect(paraFalar('Bateria 1200mAh')).toBe('Bateria 1200 miliamperes-hora');
    expect(paraFalar('Cabo de 1 m')).toBe('Cabo de 1 metro');
    expect(paraFalar('Fita 5m + fonte 12V')).toBe('Fita 5 metros mais fonte 12 volts');
  });
  it('nao mexe em palavra comum nem em modelo', () => {
    expect(paraFalar('3 modos de luz')).toBe('3 modos de luz');
    expect(paraFalar('Lâmpada H4 com 2 lados')).toBe('Lâmpada H4 com 2 lados');
  });
});

describe('v81: compatibilidade agrupada e corte sem frase pela metade', () => {
  const desc = [
    'Sensor de pressão dos pneus TPMS.',
    'APLICAÇÃO:',
    '- Chevrolet Onix de 2016 a 2024 - Menos a versão Joy e Plus',
    '- Chevrolet Cobalt de 2016 a 2024 - Menos a versão LT',
    '- Chevrolet Spin de 2016 a 2024 - Menos a versão Activ',
    '- Chevrolet Cruze de 2016 a 2024 - Menos a versão Sport6',
    '- Frequência de 433 MHz',
  ].join('\n');
  it('junta os carros numa frase so', () => {
    const b = extrairBeneficios(desc);
    expect(b[0]).toBe('Serve em Onix, Cobalt, Spin e Cruze');
    expect(b.filter((x) => /Chevrolet/.test(x))).toEqual([]);
    expect(b).toContain('Frequência de 433 MHz');
  });
  it('lista grande termina em "e outros" e cabe na tela', () => {
    const r = agruparCompatibilidade(['Fiat Uno 2010 a 2020', 'Fiat Palio 2010 a 2017', 'Fiat Strada 2010 a 2020', 'Fiat Siena 2010 a 2016', 'Fiat Fiorino 2014 a 2022', 'Fiat Idea 2010 a 2016', 'Fiat Doblo 2010 a 2020']);
    expect(r!.frase.length).toBeLessThanOrEqual(46);
    expect(r!.frase).toMatch(/^Serve em Uno, Palio.* e outros$/);
    expect(agruparCompatibilidade(['Bateria dura de 2019 a 2024 ciclos'])).toBeNull();
  });
  it('nao termina em palavra solta', () => {
    expect(cortarFrase('Chevrolet Cobalt de 2016 a 2024 - Menos a versão LT e LTZ', 46)).toBe('Chevrolet Cobalt de 2016 a 2024');
    expect(cortarFrase('Acabamento resistente que acompanha o formato original do', 46)).not.toMatch(/\s(do|o|que)$/);
    expect(cortarFrase('Recarregável por USB', 46)).toBe('Recarregável por USB');
  });
});
