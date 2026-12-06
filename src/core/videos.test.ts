import { describe, expect, it } from 'vitest';
import { trilhaValida, fraseDoAtributo, tituloCurto, cortar, duracaoTotal, encurtarTitulo, extrairBeneficios, fmtPreco, montarFiltro, montarRoteiro, quebrarLinhas, textoPermitido } from './videos';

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
