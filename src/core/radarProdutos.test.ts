import { describe, expect, it } from 'vitest';
import {
  assinaturaAliexpress, assinaturaShopee, buscaCasaComTitulo, ideiasDaFoto, ideiasDoTema, lerAliexpress, lerShopee, limparTemas,
  ordenarPorVotos, pontosPorVendas, fotoParaComparar, umaPorDia, ordemDeTentativa, primeiraQueResponde, palavrasDoTitulo, semelhanca, TemaNaFoto, textoDoRadarDeProdutos,
} from './radarProdutos';

const tema = (p: Partial<TemaNaFoto>): TemaNaFoto => ({ tema: 'pet', shopee: [], aliexpress: [], categoriaMl: null, mlMaisVendidos: [], mlBuscas: [], erros: [], ...p });
const sh = (id: string, titulo: string, vendas: number, preco = 50) => ({ id, titulo, preco, vendas, nota: 4.8, loja: 'Loja', link: `https://shopee.com.br/${id}`, imagem: null });
const ml = (id: string, posicao: number, titulo: string, nosso = false) => ({ id, posicao, tipo: 'PRODUCT', titulo, preco: 60, nosso, link: null });

const SHOPEE_ESPERADA = '0ed520b0e8621145d329983f7473cad29f23268b919ab43a2fa933fbe981004e';

describe('radar de produtos', () => {
  it('assina como a Shopee e a AliExpress pedem', () => {
    expect(assinaturaShopee('123', 1700000000, 'corpo', 'seg')).toBe(SHOPEE_ESPERADA);
    expect(assinaturaShopee('123', 1700000000, '{"query":"x"}', 'seg')).toMatch(/^[0-9a-f]{64}$/);
    // ordem das chaves nao muda a assinatura; sign e vazios ficam de fora
    const a = assinaturaAliexpress({ b: '2', a: '1', sign: 'X', vazio: '' }, 'seg');
    expect(a).toBe(assinaturaAliexpress({ a: '1', b: '2' }, 'seg'));
    expect(a).toMatch(/^[0-9A-F]{64}$/);
  });

  it('tira enfeite, numero e acento do título', () => {
    expect(palavrasDoTitulo('Kit 50 Tapetes Higiênicos Para Cães 60x60 Promoção')).toEqual(['tapete', 'higienico', 'caes']);
  });

  it('mede semelhança e casa busca com título', () => {
    const a = palavrasDoTitulo('Tapete Higiênico Pet Lavável Grande');
    expect(semelhanca(a, palavrasDoTitulo('Tapete higienico lavavel para cachorro'))).toBeGreaterThanOrEqual(0.6);
    expect(semelhanca(a, palavrasDoTitulo('Coleira de couro pet'))).toBe(0);
    expect(buscaCasaComTitulo('tapete higienico', a)).toBe(true);
    expect(buscaCasaComTitulo('pet', a)).toBe(false);
    expect(buscaCasaComTitulo('tapete', a)).toBe(false); // uma palavra so e generica demais
    expect(buscaCasaComTitulo('bebedouro gato', a)).toBe(false);
  });

  it('lê as respostas das duas APIs', () => {
    expect(lerShopee({ data: { productOfferV2: { nodes: [{ itemId: 9, shopId: 1, productName: ' Fonte Gato ', priceMin: '89.90', sales: 1234, ratingStar: '4.9' }, { productName: '' }] } } })).toEqual([
      { id: '1.9', titulo: 'Fonte Gato', preco: 89.9, vendas: 1234, nota: 4.9, loja: null, link: null, imagem: null },
    ]);
    const ali = lerAliexpress({ aliexpress_affiliate_product_query_response: { resp_result: { resp_code: 200, result: { products: { product: [{ product_id: 7, product_title: 'Fonte', target_sale_price: '31.40', lastest_volume: 800 }] } } } } });
    expect(ali).toEqual([{ id: '7', titulo: 'Fonte', preco: 31.4, pedidos: 800, link: null, imagem: null }]);
    expect(lerAliexpress({})).toEqual([]);
  });

  it('cruza as fontes e pontua', () => {
    const antes = tema({ shopee: [sh('1.1', 'Fonte Bebedouro Gato Automático', 1000)], mlMaisVendidos: [ml('P1', 9, 'Bebedouro Fonte Automático Para Gato'), ml('P2', 1, 'Ração Seca Cães', true)] });
    const agora = tema({
      shopee: [sh('1.1', 'Fonte Bebedouro Gato Automático', 1600, 90), sh('1.2', 'Coleira Antipulgas Cachorro', 300)],
      aliexpress: [{ id: 'A', titulo: 'Bebedouro fonte automático gato USB', preco: 30, pedidos: 5000, link: null, imagem: null }],
      mlMaisVendidos: [ml('P1', 3, 'Bebedouro Fonte Automático Para Gato'), ml('P2', 1, 'Ração Seca Cães', true), ml('P3', 5, 'Arranhador Torre Gatos')],
      mlBuscas: [{ termo: 'fonte gato', grupo: 'crescendo' }],
    });
    const ideias = ideiasDoTema(agora, antes);
    const fonte = ideias[0];
    expect(fonte.titulo).toBe('Fonte Bebedouro Gato Automático');
    expect(fonte.fontes).toBe(4);
    expect(fonte.shopee?.vendidosNaSemana).toBe(600);
    expect(fonte.ml).toMatchObject({ posicao: 3, antes: 9 });
    expect(fonte.vezesOPrecoDaOrigem).toBe(3);
    expect(fonte.sinais.join(' ')).toContain('subiu no ML');
    expect(fonte.novoNoRadar).toBe(false);

    expect(ideias).toHaveLength(4); // fonte (shopee+ml juntos), coleira, ração, arranhador
    expect(ideias.find((i) => i.titulo.startsWith('Coleira'))?.novoNoRadar).toBe(true);
    expect(ideias.find((i) => i.titulo.startsWith('Arranhador'))?.sinais).toContain('entrou na lista do ML esta semana');
    expect(ideias.find((i) => i.titulo.startsWith('Ração'))?.jaVendemos).toBe(true);

    // sem foto anterior: nada de "novo" nem "na semana"
    const primeira = ideiasDoTema(agora, undefined);
    expect(primeira.every((i) => !i.novoNoRadar && (i.shopee?.vendidosNaSemana ?? null) === null)).toBe(true);
  });

  it('monta o texto do Telegram sem o que já vendemos', () => {
    const foto = { data: '2026-12-07T09:00:00Z', temas: [tema({ shopee: [sh('1.1', 'Fonte Gato', 1600, 90)], mlMaisVendidos: [ml('P2', 1, 'Ração Seca Cães', true)], erros: ['Shopee: fora'] })] };
    const t = textoDoRadarDeProdutos(foto, null, ideiasDaFoto(foto, null));
    expect(t).toContain('Primeira foto');
    expect(t).toContain('1. Fonte Gato (pet)');
    expect(t).toContain('vende por R$ 90,00');
    expect(t).not.toContain('Ração');
    expect(t).toContain('1 tema(s) com fonte fora do ar');
  });

  it('tenta a categoria prevista, depois as de cima', async () => {
    const c = (id: string) => ({ id, nome: id });
    const ordem = ordemDeTentativa([c('A3'), c('B2')], [[c('A2'), c('A1')], [c('A1'), c('B1')]]);
    expect(ordem.map((x) => x.id)).toEqual(['A3', 'A2', 'A1', 'B2', 'B1']);
    const r = await primeiraQueResponde(ordem, async (x) => {
      if (x.id === 'A3') throw new Error('Dimension CATEGORY with id A3 not found');
      return x.id === 'A2' ? [] : [x.id];
    });
    expect(r).toEqual({ categoria: c('A1'), valor: ['A1'] });
    await expect(primeiraQueResponde(ordem, async () => { throw new Error('fora'); })).rejects.toThrow('fora');
    await expect(primeiraQueResponde(ordem, async () => [])).rejects.toThrow('nenhuma categoria');
  });

  it('compara com a foto de pelo menos 5 dias antes e guarda uma por dia', () => {
    const f = (data: string) => ({ data });
    const fotos = [f('2026-11-30T12:00:00Z'), f('2026-12-05T14:25:00Z'), f('2026-12-05T14:48:00Z'), f('2026-12-07T12:00:00Z')];
    expect(fotoParaComparar(fotos)).toEqual(f('2026-11-30T12:00:00Z'));
    expect(fotoParaComparar(fotos.slice(1))).toBeNull(); // so fotos recentes: sem comparacao
    expect(fotoParaComparar([])).toBeNull();
    expect(umaPorDia(fotos).map((x) => x.data)).toEqual(['2026-11-30T12:00:00Z', '2026-12-05T14:48:00Z', '2026-12-07T12:00:00Z']);
  });

  it('pontos por vendas não batem no teto cedo', () => {
    expect(Math.round(pontosPorVendas(5_344))).toBe(26);
    expect(Math.round(pontosPorVendas(13_192))).toBe(29);
    expect(Math.round(pontosPorVendas(100_000))).toBe(35);
    expect(pontosPorVendas(50_000_000)).toBe(40);
    expect(pontosPorVendas(0)).toBe(0);
  });

  it('conta anúncios parecidos na Shopee e estima o faturamento', () => {
    const t = tema({ shopee: [
      sh('1.1', 'Mini Processador Alimentos Elétrico USB', 40000, 30), sh('2.1', 'Processador Alimentos Mini Elétrico Sem Fio', 9000, 28),
      sh('3.1', 'Garrafa Térmica Inox', 5000, 80),
    ] });
    const ideias = ideiasDoTema(t, undefined);
    const proc = ideias.find((i) => i.titulo.startsWith('Mini Processador'))!;
    expect(proc.shopee).toMatchObject({ parecidos: 1, faturamentoEstimado: 1_200_000, nota: 4.8 });
    expect(proc.sinais.join(' ')).toContain('1 anúncio parecido');
    expect(ideias.find((i) => i.titulo.startsWith('Garrafa'))!.shopee!.parecidos).toBe(0);
  });

  it('a categoria mais votada pelos títulos da Shopee vem antes da do texto do tema', () => {
    const c = (id: string) => ({ id });
    expect(ordenarPorVotos([c('HALTER'), c('ELASTICO'), c('HALTER')], [c('LIVROS'), c('HALTER')]).map((x) => x.id)).toEqual(['HALTER', 'ELASTICO', 'LIVROS']);
    expect(ordenarPorVotos([], [c('LIVROS')]).map((x) => x.id)).toEqual(['LIVROS']); // Shopee falhou: vale o texto do tema
  });

  it('limpa a lista de temas', () => {
    expect(limparTemas(' pet, Pet ,\n casa   e jardim ;;')).toEqual(['pet', 'casa e jardim']);
    expect(limparTemas(['a', '', null, 'b'])).toEqual(['a', 'b']);
  });
});
