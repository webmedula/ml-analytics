import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { consultaDosMaisVendidos, credencialDoGoogle, emAltaNoGoogle, jwtDaContaDeServico, lerGoogleShopping, pontosDoGoogle, sinalDoGoogle } from './radarGoogleShopping';
import { ideiasDoTema, TemaNaFoto } from './radarProdutos';

const linha = (v: Record<string, unknown>) => ({ bestSellersProductClusterView: { reportDate: { year: 2026, month: 12, day: 7 }, reportCategoryId: '2092', categoryL1: 'Casa e jardim', ...v } });

describe('Google Shopping no radar', () => {
  it('monta a consulta semanal do país, com ou sem categoria', () => {
    const q = consultaDosMaisVendidos('br');
    expect(q).toContain('FROM best_sellers_product_cluster_view');
    expect(q).toContain("report_granularity = 'WEEKLY' AND report_country_code = 'BR'");
    expect(q).not.toContain('report_category_id =');
    expect(q.endsWith('ORDER BY rank')).toBe(true);
    expect(consultaDosMaisVendidos("BR' OR 1=1", '166; drop')).toContain("report_country_code = 'BR' AND report_category_id = 166 ORDER BY rank");
  });

  it('lê a resposta: posição como texto, semana, procura e mudança', () => {
    const r = lerGoogleShopping({ results: [
      linha({ title: 'Mop Giratório', brand: 'Flash', rank: '7', previousRank: '15', relativeDemand: 'HIGH', relativeDemandChange: 'RISER', categoryL2: 'Limpeza' }),
      linha({ title: 'Mop Giratório', rank: '9' }),
      linha({ title: 'Organizador de Gaveta', rank: '3' }),
      linha({ title: '', rank: '1' }),
      linha({ title: 'Sem posição' }),
    ] });
    expect(r.map((p) => p.titulo)).toEqual(['Organizador de Gaveta', 'Mop Giratório']);
    expect(r[1]).toMatchObject({ marca: 'Flash', posicao: 7, antes: 15, procura: 'alta', mudanca: 'subindo', semana: '2026-12-07', categoria: 'Casa e jardim', caminho: 'Casa e jardim > Limpeza', categoriaId: '2092' });
    expect(r[0]).toMatchObject({ antes: null, procura: null, mudanca: null });
    expect(lerGoogleShopping(null)).toEqual([]);
  });

  it('em alta: entrou, subiu 3+ ou procura subindo', () => {
    expect(emAltaNoGoogle({ posicao: 20, antes: null, mudanca: null })).toBe(true);
    expect(emAltaNoGoogle({ posicao: 20, antes: 23, mudanca: 'igual' })).toBe(true);
    expect(emAltaNoGoogle({ posicao: 20, antes: 21, mudanca: 'subindo' })).toBe(true);
    expect(emAltaNoGoogle({ posicao: 20, antes: 19, mudanca: 'caindo' })).toBe(false);
    expect(pontosDoGoogle({ posicao: 5, antes: 5, mudanca: 'igual' })).toBe(12);
    expect(pontosDoGoogle({ posicao: 80, antes: null, mudanca: null })).toBe(11);
  });

  it('escreve o sinal em português', () => {
    const [p] = lerGoogleShopping({ results: [linha({ title: 'Mop', rank: '7', previousRank: '15', relativeDemandChange: 'RISER' })] });
    expect(sinalDoGoogle(p)).toBe('7º mais vendido no Google Shopping em Casa e jardim, era 15º, procura subindo');
  });

  it('aceita a credencial em JSON ou base64 e assina o JWT', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const json = JSON.stringify({ client_email: 'radar@p.iam.gserviceaccount.com', private_key: pem });
    expect(credencialDoGoogle(json)?.client_email).toBe('radar@p.iam.gserviceaccount.com');
    expect(credencialDoGoogle(Buffer.from(json).toString('base64'))?.private_key).toBe(pem);
    expect(credencialDoGoogle(JSON.stringify({ client_email: 'x', private_key: pem.replace(/\n/g, '\\n') }))?.private_key).toBe(pem);
    expect(credencialDoGoogle('')).toBeNull();
    expect(credencialDoGoogle('qualquer coisa')).toBeNull();
    const jwt = jwtDaContaDeServico(credencialDoGoogle(json)!, 1_800_000_000);
    const [c, b, a] = jwt.split('.');
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toMatchObject({ iss: 'radar@p.iam.gserviceaccount.com', scope: 'https://www.googleapis.com/auth/content', exp: 1_800_003_600 });
    expect(crypto.createVerify('RSA-SHA256').update(`${c}.${b}`).verify(publicKey, Buffer.from(a, 'base64url'))).toBe(true);
  });

  it('cruza com a ideia pelo título e soma como mais uma fonte', () => {
    const tema: TemaNaFoto = {
      tema: 'organizador casa', aliexpress: [], categoriaMl: null, mlMaisVendidos: [], mlBuscas: [], erros: [],
      shopee: [
        { id: '1', titulo: 'Mop Giratório Flash Limpeza Balde', preco: 80, vendas: 1000, nota: 4.8, loja: 'L', link: null, imagem: null },
        { id: '2', titulo: 'Cabide Veludo Antideslizante', preco: 30, vendas: 1000, nota: 4.8, loja: 'L', link: null, imagem: null },
      ],
    };
    const google = lerGoogleShopping({ results: [linha({ title: 'Mop Giratório Flash Limpeza', rank: '7', previousRank: '15', relativeDemandChange: 'RISER' })] });
    const sem = ideiasDoTema(tema, undefined);
    const com = ideiasDoTema(tema, undefined, google);
    const mop = com.find((i) => i.titulo.startsWith('Mop'))!;
    expect(mop.google).toMatchObject({ posicao: 7, antes: 15, mudanca: 'subindo' });
    expect(mop.fontes).toBe(2);
    expect(mop.pontos).toBe(sem.find((i) => i.titulo.startsWith('Mop'))!.pontos + 17);
    expect(com.find((i) => i.titulo.startsWith('Cabide'))!.google).toBeNull();
  });
});
