import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config';
import { logger } from '../logger';
import { mlGet } from '../ml/mlClient';
import { getMlAuthStatus } from '../ml/mlOauthClient';
import { vendasPorAnuncioNoPeriodo, visitasPorAnuncioNoPeriodo } from '../db/banco';
import { hojeBrasilia, somarDias } from './operacao';

/**
 * v69 (layout v77): VIDEOS DOS ANUNCIOS — video curto vertical (9:16, ~15 s) feito das fotos e da ficha do anuncio.
 *
 * Modelo proprio com ffmpeg, sem custo por video:
 *   abertura  -> foto 1 com zoom lento + titulo em faixas laranja
 *   1 cena por beneficio (ate 4) -> foto seguinte com zoom + o beneficio em faixa branca
 *   final     -> fundo laranja, logo da MCS, titulo curto (e preco, so se pedir)
 *
 * Regras dos clips do ML (conferidas em 2026-12-05, global-selling.mercadolibre.com/help/requisitos-contenido-clips_25644):
 * - 10 a 60 s, vertical, minimo 360x640 -> sai 1080x1920, 12 a 20 s;
 * - NAO pode preco, promocao, desconto, cupom, frete, contato, links -> preco vem desligado e os
 *   beneficios passam por um filtro dessas palavras;
 * - texto fora da area do produto e do botao de compartilhar (parte de baixo e lado direito) -> todo
 *   texto fica na faixa de cima, a foto no meio e o rodape livre;
 * - "nao mostre imagens da pagina do produto": um video so de fotos do anuncio pode ser recusado.
 *   Por isso as fotos entram recortadas, com zoom e texto por cima; so o teste real diz se passa.
 * - Sem musica (direitos autorais); vai uma trilha muda para os players que exigem audio.
 *
 * A aba "Videos" do painel lista os anuncios que mais vendem, deixa editar titulo e beneficios,
 * gera, mostra o video, e marca "aprovado" e "publicado" (a data de publicacao serve para comparar
 * a conversao antes e depois).
 */

export const LARGURA = 1080;
export const ALTURA = 1920;
export const FPS = 30;
const TRANSICAO = 0.45;
/** Caminho do ffmpeg; FFMPEG_PATH troca o binario (teste com outra versao). */
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const LARANJA = '0xff5a1f';
/** v78: final em fundo escuro (o logo e laranja; em fundo laranja ele precisava de caixa branca). */
const FUNDO_FINAL = '0x17181c';

/** v78: trilhas proprias (scripts/gerar-trilhas.py), sem direito autoral de terceiros. */
export const TRILHAS = ['animada', 'suave', 'moderna'] as const;
export type Trilha = (typeof TRILHAS)[number] | 'nenhuma';
export function trilhaValida(t: unknown): Trilha {
  return (TRILHAS as readonly string[]).includes(String(t)) ? (t as Trilha) : t === 'nenhuma' ? 'nenhuma' : 'animada';
}

// ------------------------------------------------------------------ textos (puros)

const PROIBIDO_NO_CLIP = /r\$|\bpre[cç]o|promo|descont|cupo|frete|gr[aá]tis|oferta|parcel|juros|\bpix\b|boleto|whats|telefone|celular:|instagram|facebook|tiktok|@|https?:|www\.|\.com|garantia de menor|o melhor|melhor do|o [uú]nico|\bcompre\b|\bcompra\b|estoque|envio|entrega|nota fiscal|\bnf\b|cnpj|aproveite|\d+\s*%/i;

/** Tira marcadores, emojis e espacos repetidos do comeco/fim de uma linha. */
export function limparLinha(s: string): string {
  return s
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{200D}]/gu, ' ')
    .replace(/^\s*\d{1,2}[.)]\s+/, '')
    .replace(/^[\s\-–—•*·>»✓✔☑►▶#]+/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Corta no limite de caracteres sem partir palavra. */
export function cortar(s: string, max: number): string {
  const t = s.trim();
  if (t.length <= max) return t;
  const parte = t.slice(0, max + 1);
  const i = parte.lastIndexOf(' ');
  return (i > max * 0.5 ? parte.slice(0, i) : t.slice(0, max)).replace(/[\s,;:.\-–]+$/, '');
}

/** Pode ir num clip do ML? (sem preco, promocao, contato, superlativo sem prova...) */
export function textoPermitido(s: string): boolean {
  return !PROIBIDO_NO_CLIP.test(s);
}

/** Titulo do ML costuma ser uma lista de palavras-chave. Fica com o comeco, ate `max` caracteres. */
export function encurtarTitulo(titulo: string, max = 44): string {
  const t = limparLinha(String(titulo || '')).replace(/\s*[|/]\s*/g, ' ');
  return cortar(t, max);
}

/**
 * Quebra o texto em linhas de ate `max` caracteres, no maximo `maxLinhas`, com linhas de tamanho
 * parecido ("Bateria recarregavel / via USB" em vez de "Bateria recarregavel via / USB").
 */
export function quebrarLinhas(texto: string, max: number, maxLinhas = 3): string[] {
  const base = quebrarGuloso(texto, max, maxLinhas);
  if (base.length < 2 || base[base.length - 1].endsWith('…')) return base;
  const total = String(texto || '').trim().replace(/\s+/g, ' ').length;
  for (let alvo = Math.ceil(total / base.length); alvo < max; alvo++) {
    const t = quebrarGuloso(texto, alvo, maxLinhas);
    if (t.length === base.length && !t[t.length - 1].endsWith('…') && t.join(' ').length === base.join(' ').length) return t;
  }
  return base;
}

function quebrarGuloso(texto: string, max: number, maxLinhas: number): string[] {
  const palavras = String(texto || '').trim().split(/\s+/).filter(Boolean);
  const linhas: string[] = [];
  let atual = '';
  for (const p of palavras) {
    const tent = atual ? atual + ' ' + p : p;
    if (tent.length <= max || !atual) atual = tent.length > max ? cortar(tent, max) : tent;
    else {
      linhas.push(atual);
      atual = p.length > max ? cortar(p, max) : p;
    }
  }
  if (atual) linhas.push(atual);
  if (linhas.length > maxLinhas) {
    const cortadas = linhas.slice(0, maxLinhas);
    cortadas[maxLinhas - 1] = cortar(cortadas[maxLinhas - 1], max - 1) + '…';
    return cortadas;
  }
  return linhas;
}

/**
 * v81: corta sem deixar a frase pela metade. Se passa do limite e tem um aposto (" - ...", "(...)", ", ..."),
 * fica com a parte principal; e nunca termina em palavra solta ("Menos a", "com", "de").
 */
export function cortarFrase(s: string, max: number): string {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  if (t.length > max) {
    const m = /^(.{8,}?)(\s[-–—]\s|\s*\(|[;:]\s|,\s)/.exec(t);
    if (m && m[1].length <= max) t = m[1];
  }
  t = cortar(t, max);
  for (let i = 0; i < 4; i++) {
    const antes = t;
    t = t.replace(/[\s,;:\-–—(]+$/u, '').replace(/\s+(a|à|o|as|os|um|uma|de|da|do|das|dos|e|ou|com|sem|para|por|em|no|na|que|menos|mais|exceto|até|ate|ao)$/i, '');
    if (t === antes) break;
  }
  return t;
}

/**
 * v81: linhas de compatibilidade ("Chevrolet Onix de 2016 a 2024 - Menos a versao X") viram uma frase:
 * "Serve em Onix, Cobalt, Spin e Cruze". Precisa de 2 ou mais linhas no formato "<nome> AAAA a AAAA".
 */
export function agruparCompatibilidade(linhas: string[]): { frase: string; linhas: Set<string> } | null {
  const RE = /^(.{2,32}?)\s*[-–:,]?\s+(?:de\s+|desde\s+)?((?:19|20)\d{2})\s*(?:a|à|até|ate|-|–|\/)\s*((?:19|20)\d{2})\b/i;
  const achadas: Array<{ linha: string; nome: string }> = [];
  for (const l of linhas) {
    const m = RE.exec(l);
    if (m && /[A-Za-zÀ-ÿ]{2}/.test(m[1])) achadas.push({ linha: l, nome: m[1].replace(/\s+/g, ' ').trim() });
  }
  if (achadas.length < 2) return null;
  // marca repetida em todas ("Chevrolet Onix", "Chevrolet Cobalt") sai do nome
  const primeiras = new Set(achadas.map((a) => a.nome.split(' ')[0].toLowerCase()));
  const todasComDuas = achadas.every((a) => a.nome.split(' ').length >= 2);
  let nomes = achadas.map((a) => (primeiras.size === 1 && todasComDuas ? a.nome.split(' ').slice(1).join(' ') : a.nome));
  nomes = [...new Set(nomes)];
  const juntar = (n: string[], resto: boolean) => (resto ? n.join(', ') + ' e outros' : n.length > 1 ? n.slice(0, -1).join(', ') + ' e ' + n[n.length - 1] : n[0]);
  let frase = '';
  for (let k = nomes.length; k >= 1; k--) {
    frase = 'Serve em ' + juntar(nomes.slice(0, k), k < nomes.length);
    if (frase.length <= 46) break;
  }
  return { frase, linhas: new Set(achadas.map((a) => a.linha)) };
}

/** v78: atributos internos do ML que nao dizem nada ao cliente ("Tipo da embalagem do vendor", "Origem do dado..."). */
const ATRIBUTO_SEM_APELO = /embalagem|pacote|origem|dado|vendor|vendedor|validade|fabricante|c[oó]digo|sku|gtin|ean|ncm|fiscal|garantia|condi[cç][aã]o|caracter[ií]sticas do produto|registro|anvisa|inmetro|homologa|cat[aá]logo|n[uú]mero de pe[cç]a|part number|oem|marca|modelo|linha|unidades por|formato de venda|tipo de an[uú]ncio/i;
const ATRIBUTOS_IGNORADOS = new Set([
  'GTIN', 'SELLER_SKU', 'ITEM_CONDITION', 'BRAND', 'MODEL', 'LINE', 'MPN', 'ALPHANUMERIC_MODEL', 'PACKAGE_HEIGHT', 'PACKAGE_WIDTH',
  'PACKAGE_LENGTH', 'PACKAGE_WEIGHT', 'SHIPMENT_PACKING', 'HAZMAT_TRANSPORTABILITY', 'EXCLUSIVE_CHANNEL', 'EMPTY_GTIN_REASON',
  'PRODUCT_DATA_SOURCE', 'SALE_FORMAT', 'UNITS_PER_PACK', 'ORIGIN', 'IMPORT_DUTY', 'VALUE_ADDED_TAX', 'GIFTABLE', 'CUSTOM_PACKAGE',
]);

/**
 * Sugestao de 3 ou 4 beneficios: primeiro as linhas curtas da descricao (as listas com marcador
 * costumam ser os diferenciais), depois atributos da ficha ("Material: Aco inox"). Tudo passa pelo
 * filtro das regras do clip. E so sugestao: ele edita na aba antes de gerar.
 */
export function extrairBeneficios(descricao: string, atributos: Array<{ id?: string; name?: string; value_name?: string | null }> = [], max = 4): string[] {
  const out: string[] = [];
  const ja = new Set<string>();
  const add = (s: string) => {
    const c = cortarFrase(s, 46);
    const k = c.toLowerCase();
    if (c.length < 8 || ja.has(k) || !textoPermitido(c)) return;
    ja.add(k);
    out.push(c.charAt(0).toUpperCase() + c.slice(1));
  };

  const linhas = String(descricao || '').split(/\r?\n|(?<=\D[.!])\s+(?=[A-ZÁÉÍÓÚÂÊÔÃÕÇ])/);
  const comMarcador: string[] = [];
  const semMarcador: string[] = [];
  // v81: lista de carros/modelos ("Chevrolet Onix de 2016 a 2024 - ...") vira UM beneficio so
  const compat = agruparCompatibilidade(linhas.map(limparLinha));
  if (compat) add(compat.frase);
  for (const bruta of linhas) {
    if (compat && compat.linhas.has(limparLinha(bruta))) continue;
    const marcada = /^\s*([\-–—•*·>»✓✔☑►▶]|[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]|\d+[.)])/u.test(bruta);
    const l = limparLinha(bruta).replace(/[.;!]+$/, '');
    if (l.length < 10 || l.length > 70) continue;
    if (/:$/.test(l) || (l === l.toUpperCase() && /[A-Z]/.test(l) && l.length < 30)) continue; // cabecalho
    (marcada ? comMarcador : semMarcador).push(l);
  }
  for (const l of comMarcador) { if (out.length >= max) break; add(l); }
  for (const a of atributos) {
    if (out.length >= max) break;
    if (!a?.name || !a.value_name || ATRIBUTOS_IGNORADOS.has(String(a.id || ''))) continue;
    if (ATRIBUTO_SEM_APELO.test(a.name) || /^sem\s/i.test(a.value_name)) continue;
    const frase = fraseDoAtributo(a.name, a.value_name);
    if (frase) add(frase);
  }
  for (const l of semMarcador) { if (out.length >= max) break; add(l); }
  return out.slice(0, max);
}

/**
 * v77: atributo da ficha tecnica dito como gente fala.
 *   "Inclui controlador de cor: Sim"       -> "Já vem com controlador de cor"
 *   "É dimerizável: Sim"                   -> "Dimerizável"
 *   "Quantidade de LEDs por metro: 60"     -> "60 LEDs por metro"
 *   "Material: Alumínio"                   -> "Material: Alumínio"
 * Devolve null para "Não" e para valores que nao viram frase curta.
 */
export function fraseDoAtributo(nome: string, valor: string): string | null {
  const n = String(nome || '').trim();
  const v = String(valor || '').trim();
  if (!n || !v) return null;
  if (/^(não|nao|no)$/i.test(v)) return null;
  if (/^(sim|yes)$/i.test(v)) {
    if (n.length > 40) return null;
    let m = /^(inclui|incluem|vem com|acompanha)\s+(.+)$/i.exec(n);
    if (m) return 'Já vem com ' + m[2];
    m = /^(é|e|são)\s+(.+)$/i.exec(n);
    if (m) return m[2].charAt(0).toUpperCase() + m[2].slice(1);
    m = /^(tem|possui)\s+(.+)$/i.exec(n);
    if (m) return 'Com ' + m[2];
    return n;
  }
  if (v.length > 30) return null;
  const q = /^(quantidade|número|numero|total) de\s+(.+)$/i.exec(n);
  if (q && /^\d/.test(v)) return `${v} ${q[2]}`;
  return `${n}: ${v}`;
}

/**
 * v80: o mesmo texto, escrito do jeito que o locutor le. A legenda continua com o texto original.
 *   "Alcance de 200 m"  -> "Alcance de 200 metros"      "Material: Alumínio" -> "Material, Alumínio"
 *   "Kit c/ 2 un"       -> "Kit com 2 unidades"         "60x60 cm"           -> "60 por 60 centímetros"
 */
export function paraFalar(texto: string): string {
  const UNIDADES: Array<[string, string, string]> = [
    ['mah', 'miliampere-hora', 'miliamperes-hora'], ['mm', 'milímetro', 'milímetros'], ['cm', 'centímetro', 'centímetros'],
    ['km', 'quilômetro', 'quilômetros'], ['m', 'metro', 'metros'], ['kg', 'quilo', 'quilos'], ['g', 'grama', 'gramas'],
    ['ml', 'mililitro', 'mililitros'], ['l', 'litro', 'litros'], ['w', 'watt', 'watts'], ['v', 'volt', 'volts'],
    ['h', 'hora', 'horas'], ['un', 'unidade', 'unidades'], ['und', 'unidade', 'unidades'], ['pç', 'peça', 'peças'], ['pcs', 'peça', 'peças'],
  ];
  let t = String(texto || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/(\d)\s*[xX×]\s*(?=\d)/g, '$1 por ');
  t = t.replace(/(\d+(?:[.,]\d+)?)\s*([A-Za-zçÇ]+)(?![A-Za-zÀ-ÿ])/g, (tudo, num: string, un: string) => {
    const u = UNIDADES.find((x) => x[0] === un.toLowerCase());
    if (!u) return tudo;
    return `${num} ${/^(1|0?[.,]\d+|1[.,]0+)$/.test(num) && num.replace(/[.,]0+$/, '') === '1' ? u[1] : u[2]}`;
  });
  t = t.replace(/\bc\/\s*/gi, 'com ').replace(/\bp\/\s*/gi, 'para ').replace(/\s*\+\s*/g, ' mais ').replace(/\s*:\s+/g, ', ').replace(/\s*[|/]\s*/g, ', ');
  return t.replace(/\s+/g, ' ').trim();
}

/**
 * v80: falas prontas para quem nao escreveu nenhuma: [abertura, uma por beneficio, final].
 * Sao o proprio titulo e os proprios beneficios, para o video ja sair narrado.
 */
export function falasSugeridas(titulo: string, beneficios: string[]): string[] {
  const ponto = (s: string) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return !t || /[.!?]$/.test(t) ? t : t + '.'; };
  return [ponto(titulo), ...beneficios.map(ponto), 'Veja todos os detalhes no anúncio.'];
}

/**
 * v77: titulo para a abertura. O titulo do ML e uma lista de palavras de busca; aqui fica o comeco,
 * ate `max` caracteres, sem terminar em "+", "com", "de" nem em voltagem solta ("127 220v").
 */
export function tituloCurto(titulo: string, max = 40): string {
  let t = encurtarTitulo(titulo, max);
  for (let i = 0; i < 4; i++) {
    const antes = t;
    t = t.replace(/[\s+\-–,/|]+$/u, '')
      .replace(/\s+(com|de|da|do|e|para|em|c\/|p\/)$/i, '')
      .replace(/\s+(\d{2,3}\s*v?|\d{2,3}\s*\/?\s*\d{2,3}\s*v|bivolt)$/i, '');
    if (t === antes) break;
  }
  return t || encurtarTitulo(titulo, max);
}

export function fmtPreco(n: number): string {
  return 'R$ ' + n.toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// ------------------------------------------------------------------ roteiro e comando (puros)

export interface Cena {
  tipo: 'abertura' | 'beneficio' | 'final';
  duracao: number;
  /** indice da foto (abertura e beneficio) */
  foto?: number;
  linhas: string[];
  /** so no final */
  preco?: string | null;
  zoom: 'entra' | 'sai';
  /** v79: fala do locutor nesta cena e o audio ja gerado (com a duracao medida) */
  fala?: string;
  audio?: AudioDaCena | null;
}

export interface AudioDaCena { arquivo: string; duracao: number }

export interface PedidoDeVideo {
  titulo: string;
  beneficios: string[];
  /** Preco no final. Desligado por padrao: o clip do ML recusa preco. Para Shopee e redes pode ligar. */
  preco?: number | null;
  comPreco?: boolean;
  /** v78: trilha de fundo; padrao 'animada' */
  trilha?: Trilha;
  /** v79: falas do locutor, uma por cena: [abertura, ...beneficios, final]. Vazia = cena sem fala. */
  falas?: string[];
}

/** Folga depois da fala, antes de trocar de cena. */
const RESPIRO = 0.85;
/** Quando a fala comeca dentro da cena (depois da transicao). */
export const ATRASO_DA_FALA = 0.35;

/**
 * Monta as cenas. Sem narracao: 12 a 20 s. Com narracao (v79), cada cena dura o que a fala pedir
 * (o ML aceita de 10 a 60 s; com 6 cenas de fala curta fica perto de 25 s).
 * `audios` segue a ordem das cenas: [abertura, ...beneficios, final].
 */
export function montarRoteiro(p: PedidoDeVideo, nFotos: number, audios: Array<AudioDaCena | null> = []): Cena[] {
  const fotos = Math.max(1, nFotos);
  const beneficios = p.beneficios.map((b) => b.trim()).filter(Boolean).slice(0, 4);
  const cenas: Cena[] = [];
  cenas.push({ tipo: 'abertura', duracao: 3.6, foto: 0, linhas: quebrarLinhas(tituloCurto(p.titulo, 56), 20, 3), zoom: 'entra' });
  beneficios.forEach((b, i) => {
    cenas.push({ tipo: 'beneficio', duracao: 3.0, foto: (i + 1) % fotos, linhas: quebrarLinhas(b, 24, 3), zoom: i % 2 === 0 ? 'sai' : 'entra' });
  });
  const preco = p.comPreco && p.preco != null && p.preco > 0 ? fmtPreco(p.preco) : null;
  cenas.push({ tipo: 'final', duracao: 3.2, foto: 0, linhas: quebrarLinhas(tituloCurto(p.titulo, 40), 24, 2), preco, zoom: 'entra' });

  // v79: fala e audio de cada cena; a cena estica para caber a fala inteira.
  const falas = alinharFalas(p.falas, beneficios.length);
  cenas.forEach((c, i) => {
    const audio = audios[i] ?? null;
    if (!falas[i] || !audio) return;
    c.fala = falas[i];
    c.audio = audio;
    c.duracao = Math.max(c.duracao, Math.round((ATRASO_DA_FALA + audio.duracao + RESPIRO) * 100) / 100);
  });

  // Sem beneficios suficientes o video fica curto: estica as cenas ate 12 s.
  const total = duracaoTotal(cenas);
  if (total < 12) {
    const extra = (12 - total) / cenas.length;
    for (const c of cenas) c.duracao = Math.round((c.duracao + extra) * 100) / 100;
  }
  return cenas;
}

/**
 * Falas na ordem das cenas. `falas` vem como [abertura, ...uma por beneficio digitado, final]; o
 * final e sempre o ultimo item, mesmo com menos beneficios que falas.
 */
export function alinharFalas(falas: string[] | undefined, nBeneficios: number): string[] {
  const f = (falas || []).map((x) => String(x || '').replace(/\s+/g, ' ').trim());
  if (!f.length) return [];
  const final = f.length >= 2 ? f[f.length - 1] : '';
  const meio = f.slice(1, Math.max(1, f.length - 1)).slice(0, nBeneficios);
  while (meio.length < nBeneficios) meio.push('');
  return [f[0] || '', ...meio, final];
}

/** Segundo em que cada cena comeca no video pronto (as transicoes sobrepoem as cenas). */
export function iniciosDasCenas(cenas: Cena[]): number[] {
  const out: number[] = [];
  let t = 0;
  for (const c of cenas) { out.push(Math.round(t * 1000) / 1000); t += c.duracao - TRANSICAO; }
  return out;
}

/**
 * v79: LEGENDA. A fala e dividida em trechos de ate 2 linhas e cada trecho fica na tela por um
 * tempo proporcional ao seu tamanho, dentro da duracao do audio. Tempos relativos ao comeco da cena.
 */
export function trechosDaLegenda(fala: string, duracaoAudio: number, larguraLinha = 30): Array<{ linhas: string[]; de: number; ate: number }> {
  const linhas = quebrarLinhas(fala, larguraLinha, 99);
  const blocos: string[][] = [];
  for (let i = 0; i < linhas.length; i += 2) blocos.push(linhas.slice(i, i + 2));
  const total = blocos.reduce((s, b) => s + b.join(' ').length, 0) || 1;
  let t = ATRASO_DA_FALA;
  return blocos.map((b, i) => {
    const d = (b.join(' ').length / total) * duracaoAudio;
    const de = Math.round(t * 100) / 100;
    t += d;
    const ate = Math.round((i === blocos.length - 1 ? t + 0.35 : t) * 100) / 100;
    return { linhas: b, de, ate };
  });
}

export function duracaoTotal(cenas: Cena[]): number {
  const soma = cenas.reduce((s, c) => s + c.duracao, 0);
  return Math.round((soma - TRANSICAO * Math.max(0, cenas.length - 1)) * 100) / 100;
}

interface Arquivos {
  fotos: string[];
  logo: string;
  fonteTitulo: string;
  fonteTexto: string;
  /** cria um arquivo de texto (para o drawtext) e devolve o caminho */
  texto: (conteudo: string) => string;
}

/** Caminho dentro de um filtro do ffmpeg: barra normal e sem ':' sem escape. */
function caminhoFiltro(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

/** Texto com entrada suave (aparece e sobe 24 px) a partir de `inicio` segundos da cena. */
function drawtext(a: Arquivos, linha: string, o: { fonte: string; tamanho: number; y: number; cor: string; caixa: string; inicio: number }): string {
  const ent = `min(1\\,max(0\\,(t-${o.inicio})/0.35))`;
  return `drawtext=fontfile='${caminhoFiltro(o.fonte)}':textfile='${caminhoFiltro(a.texto(linha))}':expansion=none` +
    `:fontsize=${o.tamanho}:fontcolor=${o.cor}:box=1:boxcolor=${o.caixa}:boxborderw=18` +
    `:x=(w-text_w)/2:y=${o.y}+24*(1-${ent}):alpha=${ent}`;
}

/** v79: linhas da legenda de uma cena (caixa escura, letra branca), logo abaixo da foto. */
function legendaDaCena(a: Arquivos, c: Cena, y: number): string[] {
  if (!c.fala || !c.audio) return [];
  const out: string[] = [];
  for (const t of trechosDaLegenda(c.fala, c.audio.duracao)) {
    t.linhas.forEach((l, k) => {
      out.push(`drawtext=fontfile='${caminhoFiltro(a.fonteTexto)}':textfile='${caminhoFiltro(a.texto(l))}':expansion=none` +
        `:fontsize=50:fontcolor=white:box=1:boxcolor=black@0.72:boxborderw=14:x=(w-text_w)/2:y=${y + k * 80}` +
        `:enable='between(t\\,${t.de}\\,${t.ate})'`);
    });
  }
  return out;
}

/**
 * v78: logo vazado (sem caixa branca). Para ler em fundo claro e escuro, vai com uma sombra escura
 * difusa atras: a mesma forma do logo, em preto, borrada. A saida tem 40 px de folga em cada lado.
 */
function logoVazado(entrada: string, saida: string, largura: number, sombra: number): string {
  return `[${entrada}]scale=${largura}:-1,pad=iw+80:ih+80:40:40:color=black@0,split=2[${saida}a][${saida}b];` +
    `[${saida}a]colorchannelmixer=rr=0:rg=0:rb=0:gr=0:gg=0:gb=0:br=0:bg=0:bb=0:aa=${sombra},boxblur=14:2[${saida}s];` +
    `[${saida}s][${saida}b]overlay=format=auto[${saida}]`;
}

/** Bloco de linhas empilhadas, centralizado verticalmente em `centroY`. */
function blocoDeTexto(a: Arquivos, linhas: string[], o: { fonte: string; tamanho: number; centroY: number; cor: string; caixa: string; inicio: number }): string[] {
  const passo = Math.round(o.tamanho * 1.62);
  const topo = Math.round(o.centroY - (linhas.length * passo) / 2);
  return linhas.map((l, i) => drawtext(a, l, { ...o, y: topo + i * passo, inicio: Math.round((o.inicio + i * 0.12) * 100) / 100 }));
}

/**
 * Filtro completo do ffmpeg. Entradas, na ordem: uma imagem por cena com foto (-loop 1), o logo, e
 * uma cor laranja para o final (lavfi). Saida [v].
 */
export function montarFiltro(cenas: Cena[], a: Arquivos): { filtro: string; entradasDeFoto: Array<{ arquivo: string; duracao: number }> } {
  const partes: string[] = [];
  const entradasDeFoto: Array<{ arquivo: string; duracao: number }> = [];
  const nFotosCena = cenas.length; // v77: o final tambem usa uma foto
  const idxLogo = nFotosCena;
  const idxCor = nFotosCena + 1;
  const nLogos = cenas.length; // uma copia do logo por cena
  partes.push(`[${idxLogo}:v]format=rgba,split=${nLogos}${Array.from({ length: nLogos }, (_, i) => `[lg${i}]`).join('')}`);

  // v77: foto maior (1040 de 1080) e mais alta; texto e logo no topo, rodape livre para os botoes do ML.
  const CARTAO = 1040;
  const CARTAO_Y = 500;
  const TEXTO_Y = 315;
  let entrada = 0;
  cenas.forEach((c, i) => {
    const frames = Math.round(c.duracao * FPS);
    const arquivo = a.fotos[c.foto ?? 0] ?? a.fotos[0];
    entradasDeFoto.push({ arquivo, duracao: c.duracao });
    const k = entrada++;
    if (c.tipo === 'final') {
      // final: fundo laranja, logo, a foto principal num cartao, o nome do produto e o convite
      const FOTO = 760;
      partes.push(`[${idxCor}:v]trim=duration=${c.duracao},setpts=PTS-STARTPTS[fd${i}]`);
      partes.push(logoVazado(`lg${i}`, `lgf${i}`, 620, 0.35));
      partes.push(`[${k}:v]format=rgb24,scale=${FOTO}:${FOTO}:force_original_aspect_ratio=decrease,pad=${FOTO + 40}:${FOTO + 40}:(ow-iw)/2:(oh-ih)/2:white,` +
        `scale=${(FOTO + 40) * 2}:${(FOTO + 40) * 2},zoompan=z='1+0.06*on/${frames}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${FOTO + 40}x${FOTO + 40}:fps=${FPS}[ff${i}]`);
      let cadeia = `[fd${i}][lgf${i}]overlay=x=(W-w)/2:y=120:shortest=1[fl${i}];[fl${i}][ff${i}]overlay=x=(W-w)/2:y=420:shortest=1`;
      const textos = blocoDeTexto(a, c.linhas, { fonte: a.fonteTitulo, tamanho: 60, centroY: 1345, cor: 'white', caixa: `${FUNDO_FINAL}@0`, inicio: 0.3 });
      textos.push(c.preco
        ? drawtext(a, c.preco, { fonte: a.fonteTitulo, tamanho: 92, y: 1480, cor: '0x1d1d1f', caixa: 'white', inicio: 0.7 })
        : drawtext(a, 'Veja mais no anúncio', { fonte: a.fonteTexto, tamanho: 48, y: 1500, cor: 'white', caixa: LARANJA, inicio: 0.7 }));
      textos.push(...legendaDaCena(a, c, 1640));
      cadeia += ',' + textos.join(',');
      partes.push(`${cadeia},trim=duration=${c.duracao},fps=${FPS},format=yuv420p,setsar=1[c${i}]`);
      return;
    }
    const z = c.zoom === 'entra' ? `1+0.12*on/${frames}` : `1.12-0.12*on/${frames}`;
    partes.push(`[${k}:v]format=rgb24,split=2[bs${i}][fs${i}]`);
    // fundo: a propria foto cobrindo a tela, bem desfocada e um pouco escurecida
    partes.push(`[bs${i}]scale=${LARGURA / 4}:${ALTURA / 4}:force_original_aspect_ratio=increase,crop=${LARGURA / 4}:${ALTURA / 4},boxblur=12:3,eq=brightness=-0.06:saturation=1.2,scale=${LARGURA}:${ALTURA},setsar=1[bg${i}]`);
    // cartao: foto inteira num quadrado branco, com zoom lento (zoompan em 3x para nao tremer)
    partes.push(`[fs${i}]scale=${CARTAO}:${CARTAO}:force_original_aspect_ratio=decrease,pad=${CARTAO}:${CARTAO}:(ow-iw)/2:(oh-ih)/2:white,` +
      `scale=${CARTAO * 3}:${CARTAO * 3},zoompan=z='${z}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${CARTAO}x${CARTAO}:fps=${FPS}[fz${i}]`);
    partes.push(logoVazado(`lg${i}`, `lgs${i}`, 320, 0.6));
    let cadeia = `[bg${i}][fz${i}]overlay=x=(W-w)/2:y=${CARTAO_Y}:shortest=1[cf${i}];[cf${i}][lgs${i}]overlay=x=(W-w)/2:y=22`;
    const textos = c.tipo === 'abertura'
      ? blocoDeTexto(a, c.linhas, { fonte: a.fonteTitulo, tamanho: 62, centroY: TEXTO_Y, cor: 'white', caixa: LARANJA, inicio: 0.3 })
      : blocoDeTexto(a, c.linhas, { fonte: a.fonteTexto, tamanho: 60, centroY: TEXTO_Y, cor: '0x1d1d1f', caixa: 'white', inicio: 0.25 });
    textos.push(...legendaDaCena(a, c, CARTAO_Y + CARTAO + 36));
    cadeia += ',' + textos.join(',');
    partes.push(`${cadeia},trim=duration=${c.duracao},fps=${FPS},format=yuv420p,setsar=1[c${i}]`);
  });

  // costura com transicoes
  const efeitos = ['fade', 'slideleft', 'smoothup', 'slideleft', 'fade', 'smoothup'];
  let anterior = 'c0';
  let comprimento = cenas[0].duracao;
  for (let i = 1; i < cenas.length; i++) {
    const saida = i === cenas.length - 1 ? 'v' : `x${i}`;
    const offset = Math.round((comprimento - TRANSICAO) * 1000) / 1000;
    partes.push(`[${anterior}][c${i}]xfade=transition=${efeitos[(i - 1) % efeitos.length]}:duration=${TRANSICAO}:offset=${offset}[${saida}]`);
    comprimento = comprimento + cenas[i].duracao - TRANSICAO;
    anterior = saida;
  }
  if (cenas.length === 1) partes.push('[c0]null[v]');
  return { filtro: partes.join(';\n'), entradasDeFoto };
}

// ------------------------------------------------------------------ ficha do anuncio (ML)

export interface FichaDoVideo {
  itemId: string;
  titulo: string;
  /** v77: titulo ja encurtado para a abertura */
  tituloSugerido: string;
  preco: number | null;
  permalink: string | null;
  status: string | null;
  fotos: string[];
  beneficiosSugeridos: string[];
  /** ja tem video no anuncio (campo video_id antigo do ML) */
  videoNoAnuncio: string | null;
}

export async function lerFicha(itemId: string): Promise<FichaDoVideo> {
  return (await lerAnuncioCompleto(itemId)).ficha;
}

/** v79: a ficha + a descricao e os atributos crus (a IA do roteiro le os tres). */
export async function lerAnuncioCompleto(itemId: string): Promise<{ ficha: FichaDoVideo; descricao: string; atributos: Array<{ id?: string; name?: string; value_name?: string | null }> }> {
  const item = await mlGet<any>(`/items/${encodeURIComponent(itemId)}`);
  const desc = await mlGet<any>(`/items/${encodeURIComponent(itemId)}/description`).catch(() => null);
  const fotos = (Array.isArray(item?.pictures) ? item.pictures : [])
    .map((p: any) => String(p?.secure_url || p?.url || ''))
    .filter((u: string) => /^https?:\/\//.test(u))
    .slice(0, 12);
  const descricao = String(desc?.plain_text || desc?.text || '');
  const atributos = Array.isArray(item?.attributes) ? item.attributes : [];
  const ficha: FichaDoVideo = {
    itemId: String(item?.id || itemId),
    titulo: String(item?.title || ''),
    tituloSugerido: tituloCurto(String(item?.title || ''), 40),
    preco: Number.isFinite(Number(item?.price)) ? Number(item.price) : null,
    permalink: item?.permalink ?? null,
    status: item?.status ?? null,
    fotos,
    beneficiosSugeridos: extrairBeneficios(descricao, atributos),
    videoNoAnuncio: item?.video_id ?? null,
  };
  return { ficha, descricao, atributos };
}

// ------------------------------------------------------------------ estado (data/videos)

export type SituacaoDoVideo = 'gerando' | 'pronto' | 'erro' | 'aprovado' | 'publicado';

export interface RegistroDeVideo {
  itemId: string;
  situacao: SituacaoDoVideo;
  titulo: string;
  beneficios: string[];
  comPreco: boolean;
  trilha?: Trilha;
  /** v79: falas do locutor [abertura, ...beneficios, final] e a voz escolhida; sem falas = sem narracao */
  falas?: string[];
  voz?: string;
  /** aviso quando a narracao foi pedida mas nao saiu (o video sai sem voz) */
  avisoVoz?: string;
  /** v77: fotos escolhidas na aba (enderecos do proprio anuncio), na ordem; vazio = as primeiras */
  fotos?: string[];
  duracao?: number;
  bytes?: number;
  geradoEm?: string;
  aprovadoEm?: string;
  /** data (AAAA-MM-DD) em que ele marcou como publicado; base do antes/depois */
  publicadoEm?: string;
  onde?: string;
  erro?: string;
}

function pastaVideos(): string {
  const p = path.join(config.dataDir, 'videos');
  fs.mkdirSync(p, { recursive: true });
  return p;
}
function caminhoEstado(): string { return path.join(pastaVideos(), 'estado.json'); }
/** v97: imagens criadas por IA para o video (ver imagensVideos.ts). No pedido do video elas vem como "ia:<id>". */
export function pastaDasImagensIa(itemId: string): string { return path.join(pastaVideos(), 'imagens', itemId.replace(/[^A-Za-z0-9_-]/g, '')); }
export function caminhoDaImagemIa(itemId: string, id: string): string { return path.join(pastaDasImagensIa(itemId), `${id.replace(/[^a-z0-9]/g, '')}.png`); }
const RE_IMAGEM_IA = /^ia:[a-z0-9]{4,16}$/;
function caminhoRoteiros(): string { return path.join(pastaVideos(), 'roteiros.json'); }
/** v81: roteiro da IA guardado por anuncio, para nao pedir (e pagar) de novo a cada vez que a aba abre. */
export function lerRoteiroGuardado<T = unknown>(itemId: string): T | null {
  try { return (JSON.parse(fs.readFileSync(caminhoRoteiros(), 'utf8'))[itemId]?.roteiro as T) ?? null; } catch { return null; }
}
export function guardarRoteiro(itemId: string, roteiro: unknown): void {
  let tudo: Record<string, unknown> = {};
  try { tudo = JSON.parse(fs.readFileSync(caminhoRoteiros(), 'utf8')); } catch { /* primeiro */ }
  tudo[itemId] = { roteiro, em: new Date().toISOString() };
  fs.mkdirSync(pastaVideos(), { recursive: true });
  fs.writeFileSync(caminhoRoteiros(), JSON.stringify(tudo));
}
export function caminhoDoVideo(itemId: string): string { return path.join(pastaVideos(), `${itemId.replace(/[^A-Za-z0-9_-]/g, '')}.mp4`); }

export function lerEstado(): Record<string, RegistroDeVideo> {
  try { return JSON.parse(fs.readFileSync(caminhoEstado(), 'utf-8')); } catch { return {}; }
}
function gravarRegistro(r: RegistroDeVideo): void {
  const e = lerEstado();
  e[r.itemId] = r;
  const tmp = caminhoEstado() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(e, null, 2), 'utf-8');
  fs.renameSync(tmp, caminhoEstado());
}

export function marcarSituacao(itemId: string, situacao: 'aprovado' | 'publicado' | 'pronto', onde?: string): RegistroDeVideo {
  const r = lerEstado()[itemId];
  if (!r) throw new Error('Esse anuncio ainda nao tem video.');
  if (r.situacao === 'gerando' || r.situacao === 'erro') throw new Error('O video nao esta pronto.');
  const agora = new Date().toISOString();
  const novo: RegistroDeVideo = { ...r, situacao };
  if (situacao === 'aprovado') novo.aprovadoEm = agora;
  if (situacao === 'publicado') { novo.publicadoEm = hojeBrasilia(); novo.onde = onde || r.onde || 'Mercado Livre'; novo.aprovadoEm = r.aprovadoEm || agora; }
  if (situacao === 'pronto') { delete novo.aprovadoEm; delete novo.publicadoEm; delete novo.onde; }
  gravarRegistro(novo);
  return novo;
}

// ------------------------------------------------------------------ geracao

function pastaAssets(): string {
  // dist/core -> raiz do projeto; src/core (tsx/vitest) -> raiz tambem
  return path.join(__dirname, '..', '..');
}

function rodar(cmd: string, args: string[], limiteMs: number): Promise<{ codigo: number; saida: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let saida = '';
    p.stderr.on('data', (d) => { saida = (saida + d.toString()).slice(-6000); });
    const timer = setTimeout(() => { p.kill('SIGKILL'); }, limiteMs);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (codigo) => { clearTimeout(timer); resolve({ codigo: codigo ?? -1, saida }); });
  });
}

async function baixarFoto(url: string, destino: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok || !/^image\//.test(res.headers.get('content-type') || 'image/')) return false;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1000 || buf.length > 15_000_000) return false;
    fs.writeFileSync(destino, buf);
    return true;
  } catch {
    return false;
  }
}

/**
 * Gera o MP4 a partir de arquivos de foto locais (usado pela geracao real e pelo teste).
 * Devolve a duracao do video.
 */
export async function renderizarVideo(fotos: string[], pedido: PedidoDeVideo, saida: string, audios: Array<AudioDaCena | null> = []): Promise<{ duracao: number }> {
  if (!fotos.length) throw new Error('Anuncio sem fotos.');
  const raiz = pastaAssets();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'video-'));
  try {
    let n = 0;
    const arquivos: Arquivos = {
      fotos,
      logo: path.join(raiz, 'public', 'logo.png'),
      fonteTitulo: path.join(raiz, 'assets', 'fontes-video', 'Bricolage-700.ttf'),
      fonteTexto: path.join(raiz, 'assets', 'fontes-video', 'DMSans-700.ttf'),
      texto: (conteudo) => {
        const f = path.join(tmp, `t${n++}.txt`);
        fs.writeFileSync(f, conteudo, 'utf-8');
        return f;
      },
    };
    const cenas = montarRoteiro(pedido, fotos.length, audios);
    const { filtro, entradasDeFoto } = montarFiltro(cenas, arquivos);
    const total = duracaoTotal(cenas);
    const final = cenas.find((c) => c.tipo === 'final');
    const args = ['-hide_banner', '-y'];
    for (const e of entradasDeFoto) args.push('-loop', '1', '-framerate', String(FPS), '-t', String(e.duracao), '-i', e.arquivo);
    args.push('-loop', '1', '-framerate', String(FPS), '-t', String(total), '-i', arquivos.logo);
    args.push('-f', 'lavfi', '-i', `color=c=${FUNDO_FINAL}:s=${LARGURA}x${ALTURA}:r=${FPS}:d=${final?.duracao ?? 3}`);
    const trilha = trilhaValida(pedido.trilha);
    const arquivoTrilha = path.join(raiz, 'assets', 'trilhas', `${trilha}.m4a`);
    const comTrilha = trilha !== 'nenhuma' && fs.existsSync(arquivoTrilha);
    if (comTrilha) args.push('-stream_loop', '-1', '-i', arquivoTrilha); // v79: repete se o video passar da trilha
    else args.push('-f', 'lavfi', '-t', String(total), '-i', 'anullsrc=r=44100:cl=stereo');
    const idxAudio = entradasDeFoto.length + 2;
    // v76: o filtro vai direto no argumento. `-filter_complex_script` saiu do ffmpeg 8 (o do Alpine em
    // producao), e `-/filter_complex` nao existe no 6; o argumento direto funciona em todos.
    // trilha: volume de fundo, entrada curta e saida suave no fim do video.
    // v79: com narracao, a trilha baixa e cada fala entra no comeco da sua cena.
    const inicios = iniciosDasCenas(cenas);
    const falas = cenas.map((c, k) => (c.audio ? { arquivo: c.audio.arquivo, em: inicios[k] + ATRASO_DA_FALA } : null)).filter((x): x is { arquivo: string; em: number } => !!x);
    falas.forEach((f) => args.push('-i', f.arquivo));
    const volTrilha = falas.length ? 0.22 : 0.7;
    const fimFade = `afade=t=out:st=${Math.max(0, total - 1.6).toFixed(2)}:d=1.6`;
    let filtroAudio = comTrilha
      ? `;[${idxAudio}:a]atrim=duration=${total},volume=${volTrilha},afade=t=in:st=0:d=0.3,${fimFade}[fundo]`
      : `;[${idxAudio}:a]anull[fundo]`;
    falas.forEach((f, k) => {
      filtroAudio += `;[${idxAudio + 1 + k}:a]aresample=44100,aformat=channel_layouts=stereo,volume=1.5,adelay=${Math.round(f.em * 1000)}:all=1[fala${k}]`;
    });
    filtroAudio += falas.length
      ? `;[fundo]${falas.map((_, k) => `[fala${k}]`).join('')}amix=inputs=${falas.length + 1}:duration=first:normalize=0,alimiter=limit=0.95[a]`
      : ';[fundo]anull[a]';
    args.push('-filter_complex', filtro + filtroAudio, '-map', '[v]', '-map', '[a]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', String(FPS),
      '-c:a', 'aac', '-b:a', '128k', '-t', String(total), '-movflags', '+faststart', saida);
    const r = await rodar(FFMPEG, args, 4 * 60 * 1000);
    if (r.codigo !== 0) {
      logger.warn(`[videos] ffmpeg falhou: ${r.saida.slice(-1500)}`);
      throw new Error('O gerador de video falhou: ' + (r.saida.trim().split('\n').slice(-2).join(' ') || `codigo ${r.codigo}`));
    }
    return { duracao: total };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

let fila: Promise<void> = Promise.resolve();
/** v82: videos que ESTE processo esta gerando ou tem na fila. */
const emAndamento = new Set<string>();
const INTERROMPIDO = 'A geração foi interrompida porque o servidor reiniciou (por exemplo, num deploy). Clique em "Gerar vídeo" de novo.';

/**
 * v82: a fila vive na memoria. Se o servidor reinicia no meio, o registro ficava "gerando" para sempre
 * e nem dava para pedir de novo. Aqui, "gerando" que nao e deste processo vira erro com explicacao.
 */
export function soltarPresos(): number {
  const e = lerEstado();
  let n = 0;
  for (const r of Object.values(e)) {
    if (r.situacao === 'gerando' && !emAndamento.has(r.itemId)) { gravarRegistro({ ...r, situacao: 'erro', erro: INTERROMPIDO }); n++; }
  }
  if (n) logger.warn(`[videos] ${n} video(s) estavam presos em "gerando" e foram liberados.`);
  return n;
}

/** Coloca o video na fila (um por vez) e devolve o registro com situacao "gerando". */
export function pedirVideo(itemId: string, pedido: { titulo: string; beneficios: string[]; comPreco?: boolean; fotos?: string[]; trilha?: string; falas?: string[]; voz?: string }): RegistroDeVideo {
  const titulo = String(pedido.titulo || '').trim();
  if (!titulo) throw new Error('Falta o titulo.');
  const beneficios = (pedido.beneficios || []).map((b) => cortar(String(b || ''), 60)).filter(Boolean).slice(0, 4);
  soltarPresos();
  const anterior = lerEstado()[itemId];
  if (anterior?.situacao === 'gerando') return anterior;
  const fotos = (pedido.fotos || []).map(String).filter((u) => /^https:\/\//.test(u) || RE_IMAGEM_IA.test(u)).slice(0, 6);
  // falas: [abertura, uma por beneficio digitado (na mesma ordem), final]; cada uma ate 160 caracteres
  const falas = (pedido.falas || []).slice(0, 6).map((f) => cortar(String(f || '').replace(/\s+/g, ' ').trim(), 160));
  const comFala = falas.some(Boolean);
  const reg: RegistroDeVideo = {
    itemId, situacao: 'gerando', titulo, beneficios, comPreco: !!pedido.comPreco, trilha: trilhaValida(pedido.trilha),
    ...(fotos.length ? { fotos } : {}),
    ...(comFala ? { falas, voz: String(pedido.voz || '').slice(0, 64) } : {}),
  };
  emAndamento.add(itemId);
  gravarRegistro(reg);
  fila = fila.then(() => gerarAgora(itemId, reg)).catch(() => undefined).finally(() => { emAndamento.delete(itemId); });
  return reg;
}

async function gerarAgora(itemId: string, reg: RegistroDeVideo): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fotos-'));
  try {
    const ficha = await lerFicha(itemId);
    const locais: string[] = [];
    // So baixa enderecos que estao no proprio anuncio (o pedido nao escolhe para onde o servidor liga).
    const ehIa = (u: string) => RE_IMAGEM_IA.test(u) && fs.existsSync(caminhoDaImagemIa(itemId, u.slice(3)));
    const escolhidas = (reg.fotos || []).filter((u) => ficha.fotos.includes(u) || ehIa(u));
    for (const [i, u] of (escolhidas.length ? escolhidas : ficha.fotos).slice(0, 5).entries()) {
      const destino = path.join(tmp, `f${i}`);
      if (ehIa(u)) { fs.copyFileSync(caminhoDaImagemIa(itemId, u.slice(3)), destino); locais.push(destino); }
      else if (await baixarFoto(u, destino)) locais.push(destino);
    }
    if (!locais.length) throw new Error('Nao consegui baixar as fotos do anuncio.');
    const saida = caminhoDoVideo(itemId);
    const temp = saida + '.tmp.mp4';
    // v79: narracao. Uma fala por cena vira um MP3; se o servico de voz falhar, o video sai sem voz e avisa.
    const audios: Array<AudioDaCena | null> = [];
    let avisoVoz: string | undefined;
    const falas = alinharFalas(reg.falas, reg.beneficios.length);
    if (falas.some(Boolean)) {
      try {
        const voz = await import('./vozVideos');
        for (const [i, fala] of falas.entries()) {
          if (!fala) { audios.push(null); continue; }
          const arq = path.join(tmp, `fala${i}.wav`) // o Kokoro grava WAV; os outros mandam MP3 (o ffmpeg le pelo conteudo);
          await voz.sintetizar(paraFalar(fala), reg.voz, arq);
          audios.push({ arquivo: arq, duracao: await voz.duracaoDoAudio(arq) });
        }
      } catch (err: any) {
        avisoVoz = `Saiu sem narracao: ${err?.message || err}`;
        logger.warn(`[videos] ${itemId}: ${avisoVoz}`);
        audios.length = 0;
      }
    }
    const { duracao } = await renderizarVideo(locais, { titulo: reg.titulo, beneficios: reg.beneficios, preco: ficha.preco, comPreco: reg.comPreco, trilha: reg.trilha, falas: reg.falas }, temp, audios);
    fs.renameSync(temp, saida);
    gravarRegistro({ ...reg, ...(avisoVoz ? { avisoVoz } : {}), situacao: 'pronto', duracao, bytes: fs.statSync(saida).size, geradoEm: new Date().toISOString() });
  } catch (err: any) {
    logger.warn(`[videos] ${itemId}: ${err?.message || err}`);
    gravarRegistro({ ...reg, situacao: 'erro', erro: String(err?.message || err) });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ lista da aba

export interface LinhaDeVideo {
  itemId: string;
  titulo: string | null;
  unidades30: number;
  bruto30: number;
  video: RegistroDeVideo | null;
  /** conversao 14 dias antes x 14 dias depois de publicar (so com publicadoEm) */
  efeito: { antes: Conversao; depois: Conversao; diasDepois: number } | null;
}
interface Conversao { visitas: number; vendas: number; conversao: number | null }

function conversao(itemId: string, de: string, ate: string): Conversao {
  const visitas = visitasPorAnuncioNoPeriodo(de, ate).get(itemId) ?? 0;
  const vendas = vendasPorAnuncioNoPeriodo(de, ate).find((v) => v.item_id === itemId)?.pedidos ?? 0;
  return { visitas, vendas, conversao: visitas > 0 ? Math.round((vendas / visitas) * 10000) / 100 : null };
}

/** Antes/depois com janelas iguais: ate 14 dias depois de publicar (o que ja passou) contra o mesmo tanto antes. */
export function efeitoDoVideo(itemId: string, publicadoEm: string, hoje = hojeBrasilia()): LinhaDeVideo['efeito'] {
  const ontem = somarDias(hoje, -1);
  const inicioDepois = somarDias(publicadoEm, 1);
  if (inicioDepois > ontem) return { antes: conversao(itemId, somarDias(publicadoEm, -14), somarDias(publicadoEm, -1)), depois: { visitas: 0, vendas: 0, conversao: null }, diasDepois: 0 };
  const fimDepois = somarDias(inicioDepois, 13) < ontem ? somarDias(inicioDepois, 13) : ontem;
  const dias = Math.round((Date.parse(fimDepois) - Date.parse(inicioDepois)) / 86400000) + 1;
  return {
    antes: conversao(itemId, somarDias(publicadoEm, -dias), somarDias(publicadoEm, -1)),
    depois: conversao(itemId, inicioDepois, fimDepois),
    diasDepois: dias,
  };
}

/** Os `limite` anuncios que mais venderam em 30 dias (do banco local), com o video de cada um. */
export function listarParaVideos(limite = 20, hoje = hojeBrasilia()): { anuncios: LinhaDeVideo[]; mlConectado: boolean; ffmpeg: boolean } {
  const ate = somarDias(hoje, -1);
  const de = somarDias(hoje, -30);
  soltarPresos();
  const estado = lerEstado();
  const vendas = vendasPorAnuncioNoPeriodo(de, ate).sort((a, b) => b.unidades - a.unidades || b.bruto - a.bruto);
  const ids = new Set<string>();
  const linhas: LinhaDeVideo[] = [];
  for (const v of vendas.slice(0, limite)) {
    ids.add(v.item_id);
    linhas.push({ itemId: v.item_id, titulo: v.titulo, unidades30: v.unidades, bruto30: Math.round(v.bruto * 100) / 100, video: estado[v.item_id] ?? null, efeito: null });
  }
  // anuncios com video que sairam do top continuam na lista
  for (const r of Object.values(estado)) {
    if (ids.has(r.itemId)) continue;
    const v = vendas.find((x) => x.item_id === r.itemId);
    linhas.push({ itemId: r.itemId, titulo: v?.titulo ?? r.titulo, unidades30: v?.unidades ?? 0, bruto30: Math.round((v?.bruto ?? 0) * 100) / 100, video: r, efeito: null });
  }
  for (const l of linhas) if (l.video?.publicadoEm) l.efeito = efeitoDoVideo(l.itemId, l.video.publicadoEm, hoje);
  return { anuncios: linhas, mlConectado: getMlAuthStatus().authenticated, ffmpeg: ffmpegDisponivel };
}

let ffmpegDisponivel = false;
/** Confere uma vez, na subida, se o ffmpeg existe na imagem. */
export async function conferirFfmpeg(): Promise<boolean> {
  try {
    const r = await rodar(FFMPEG, ['-hide_banner', '-version'], 10000);
    ffmpegDisponivel = r.codigo === 0;
  } catch {
    ffmpegDisponivel = false;
  }
  return ffmpegDisponivel;
}
