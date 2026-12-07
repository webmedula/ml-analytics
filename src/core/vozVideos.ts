import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { provedorAtivo } from '../assistant/provedores';
import { cortar, textoPermitido, type FichaDoVideo } from './videos';

/**
 * v79: NARRACAO dos videos dos anuncios.
 *
 * Duas partes:
 * 1. ROTEIRO: a IA que o painel ja usa (ANTHROPIC_API_KEY / OpenRouter) escreve, a partir do anuncio,
 *    o titulo curto, os textos de tela e uma FALA por cena (abertura, cada beneficio, final).
 *    Regras do clip do ML no pedido e conferidas depois: sem preco, promocao, frete, contato, "o melhor".
 * 2. VOZ: cada fala vira um MP3 num servico de voz. Tres aceitos:
 *      Kokoro (escolha dele em 2026-12-06: gratuito, licenca Apache, roda sem placa de video).
 *                    Vem DENTRO da imagem deste servico: o Dockerfile instala o kokoro-onnx num venv
 *                    em /opt/kokoro e baixa o modelo; scripts/kokoro_fala.py gera cada fala (~1 s por
 *                    frase em 4 nucleos, ~310 MB de memoria enquanto roda). Nao precisa de variavel.
 *                    Opcional: KOKORO_URL aponta para um Kokoro-FastAPI externo (formato da OpenAI).
 *      ELEVENLABS_API_KEY -> ElevenLabs (eleven_multilingual_v2), vozes da conta
 *      VOZ_OPENAI_API_KEY ou OPENAI_API_KEY -> OpenAI (gpt-4o-mini-tts), vozes fixas
 *    VOZ_PROVEDOR=kokoro|elevenlabs|openai escolhe quando houver mais de um.
 *
 * A legenda e a propria fala, dividida em trechos e distribuida pelo tempo do audio de cada cena.
 * NAO conferido contra os servicos reais (a rede daqui nao alcanca): /debug/videos/voz?key= testa.
 */

export type ProvedorDeVoz = 'kokoro' | 'elevenlabs' | 'openai';

const env = (n: string) => (process.env[n] || '').trim();
const chaveEleven = () => env('ELEVENLABS_API_KEY');
const chaveOpenAi = () => env('VOZ_OPENAI_API_KEY') || env('OPENAI_API_KEY');
/** Endereco do Kokoro, sem barra no fim e sem /v1 (aceita os dois jeitos de escrever). */
export function urlKokoro(v = env('KOKORO_URL')): string {
  const u = v.replace(/\/+$/, '').replace(/\/v1$/, '');
  return u && !/^https?:\/\//i.test(u) ? `http://${u}` : u;
}

/** Pasta do Kokoro embutido (modelo + venv) e o Python dele. KOKORO_PYTHON troca o interpretador (teste). */
const pastaKokoro = () => env('KOKORO_DIR') || '/opt/kokoro';
const pythonKokoro = () => env('KOKORO_PYTHON') || path.join(pastaKokoro(), 'venv', 'bin', 'python');
export function kokoroLocal(): boolean {
  return fs.existsSync(path.join(pastaKokoro(), 'kokoro.onnx')) && fs.existsSync(path.join(pastaKokoro(), 'voices.bin')) && fs.existsSync(pythonKokoro());
}
const temKokoro = () => Boolean(urlKokoro()) || kokoroLocal();

/** Uma fala pelo Kokoro embutido: o texto vai pela entrada padrao (nada de texto do usuario em argumento). */
function falarComKokoroLocal(texto: string, voz: string, destino: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = path.join(__dirname, '..', '..', 'scripts', 'kokoro_fala.py');
    const p = spawn(pythonKokoro(), [script, voz, String(Number(env('KOKORO_VELOCIDADE')) || 1.05), destino], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, KOKORO_DIR: pastaKokoro() } });
    let erro = '';
    p.stderr.on('data', (d) => { erro = (erro + d.toString()).slice(-2000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('error', (e) => { clearTimeout(timer); reject(new Error(`Nao consegui iniciar o Kokoro: ${e.message}`)); });
    p.on('close', (codigo) => {
      clearTimeout(timer);
      if (codigo === 0 && fs.existsSync(destino)) resolve();
      else reject(new Error(`O Kokoro falhou: ${erro.trim().split('\n').slice(-1)[0] || `codigo ${codigo}`}`));
    });
    p.stdin.end(texto, 'utf-8');
  });
}

/**
 * v83: vozes do Piper (outro projeto aberto), gravadas por brasileiros. Rodam no proprio servidor, ao lado
 * do Kokoro. Os modelos (dataset CC0, uso comercial liberado) ficam em PIPER_DIR/vozes (padrao /opt/piper).
 */
const pastaPiper = () => env('PIPER_DIR') || '/opt/piper';
const pythonPiper = () => env('PIPER_PYTHON') || path.join(pastaPiper(), 'venv', 'bin', 'python');
const VOZES_PIPER: Array<Voz & { arquivo: string }> = [
  { id: 'piper_faber', nome: 'Faber (masculina, brasileira)', arquivo: 'pt_BR-faber-medium.onnx' },
  { id: 'piper_cadu', nome: 'Cadu (masculina, brasileira)', arquivo: 'pt_BR-cadu-medium.onnx' },
  { id: 'piper_jeff', nome: 'Jeff (masculina, brasileira)', arquivo: 'pt_BR-jeff-medium.onnx' },
];
const modeloPiper = (arquivo: string) => path.join(pastaPiper(), 'vozes', arquivo);
export function vozesPiper(): Voz[] {
  if (!fs.existsSync(pythonPiper())) return [];
  return VOZES_PIPER.filter((v) => fs.existsSync(modeloPiper(v.arquivo)) && fs.existsSync(modeloPiper(v.arquivo) + '.json')).map(({ id, nome }) => ({ id, nome }));
}

/** Uma fala pelo Piper embutido; o texto vai pela entrada padrao. */
function falarComPiper(texto: string, voz: string, destino: string): Promise<void> {
  const v = VOZES_PIPER.find((x) => x.id === voz);
  if (!v) return Promise.reject(new Error('Voz do Piper desconhecida.'));
  return new Promise((resolve, reject) => {
    const p = spawn(pythonPiper(), ['-m', 'piper', '-m', modeloPiper(v.arquivo), '-f', destino], { stdio: ['pipe', 'ignore', 'pipe'] });
    let erro = '';
    p.stderr.on('data', (d) => { erro = (erro + d.toString()).slice(-2000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('error', (e) => { clearTimeout(timer); reject(new Error(`Nao consegui iniciar o Piper: ${e.message}`)); });
    p.on('close', (codigo) => {
      clearTimeout(timer);
      if (codigo === 0 && fs.existsSync(destino) && fs.statSync(destino).size > 1000) resolve();
      else reject(new Error(`O Piper falhou: ${erro.trim().split('\n').slice(-1)[0] || `codigo ${codigo}`}`));
    });
    p.stdin.end(texto.replace(/\s+/g, ' ').trim() + '\n', 'utf-8');
  });
}

/** v84: voz que ja vem escolhida. VOZ_PADRAO manda; sem ela, o Faber (escolha do Joao Paulo) quando esta instalado. */
export function vozPadrao(): string | null {
  const v = env('VOZ_PADRAO');
  if (v) return v;
  return provedorDeVoz() === 'kokoro' && !urlKokoro() && vozesPiper().some((x) => x.id === 'piper_faber') ? 'piper_faber' : null;
}

export function provedorDeVoz(): ProvedorDeVoz | null {
  const pedido = env('VOZ_PROVEDOR').toLowerCase();
  if (pedido === 'kokoro' && temKokoro()) return 'kokoro';
  if (pedido === 'elevenlabs' && chaveEleven()) return 'elevenlabs';
  if (pedido === 'openai' && chaveOpenAi()) return 'openai';
  if (temKokoro()) return 'kokoro';
  if (chaveEleven()) return 'elevenlabs';
  if (chaveOpenAi()) return 'openai';
  return null;
}

export interface Voz { id: string; nome: string; amostra?: string | null }

const VOZES_OPENAI: Voz[] = ['coral', 'nova', 'shimmer', 'sage', 'alloy', 'ash', 'echo', 'onyx', 'verse'].map((v) => ({ id: v, nome: v.charAt(0).toUpperCase() + v.slice(1) }));

/** Vozes brasileiras do Kokoro v1.0 (prefixo p = portugues do Brasil; f = feminina, m = masculina). */
const VOZES_KOKORO: Voz[] = [{ id: 'pf_dora', nome: 'Dora (feminina)' }, { id: 'pm_alex', nome: 'Alex (masculina)' }, { id: 'pm_santa', nome: 'Santa (masculina)' }];
export function nomeDaVozKokoro(id: string): string {
  return VOZES_KOKORO.find((v) => v.id === id)?.nome ?? id;
}

let cacheVozes: { quando: number; vozes: Voz[] } | null = null;

/** Vozes do servico configurado. Na ElevenLabs sao as da conta dele (inclui as padrao). */
export async function listarVozes(): Promise<Voz[]> {
  const p = provedorDeVoz();
  if (!p) return [];
  if (p === 'openai') return VOZES_OPENAI;
  if (p === 'kokoro' && !urlKokoro()) return [...VOZES_KOKORO, ...vozesPiper()];
  if (p === 'kokoro') {
    // Pergunta ao servico quais vozes ele tem e fica so com as brasileiras; se nao responder, usa a lista conhecida.
    if (cacheVozes && Date.now() - cacheVozes.quando < 10 * 60 * 1000) return cacheVozes.vozes;
    try {
      const res = await fetch(`${urlKokoro()}/v1/audio/voices`, { signal: AbortSignal.timeout(8000) });
      const corpo: any = await res.json();
      const ids: string[] = (Array.isArray(corpo?.voices) ? corpo.voices : []).map((v: any) => String(typeof v === 'string' ? v : v?.id ?? v?.name ?? '')).filter((v: string) => /^p[fm]_/.test(v));
      if (res.ok && ids.length) {
        cacheVozes = { quando: Date.now(), vozes: ids.map((id) => ({ id, nome: nomeDaVozKokoro(id) })) };
        return cacheVozes.vozes;
      }
    } catch { /* cai na lista conhecida */ }
    return VOZES_KOKORO;
  }
  if (cacheVozes && Date.now() - cacheVozes.quando < 10 * 60 * 1000) return cacheVozes.vozes;
  const res = await fetch('https://api.elevenlabs.io/v1/voices', { headers: { 'xi-api-key': chaveEleven() }, signal: AbortSignal.timeout(15000) });
  const corpo: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(mensagemDeErro(corpo) || `ElevenLabs respondeu ${res.status} ao listar as vozes.`);
  const vozes: Voz[] = (corpo?.voices ?? []).map((v: any) => ({ id: String(v.voice_id), nome: String(v.name || v.voice_id), amostra: v.preview_url ?? null }));
  cacheVozes = { quando: Date.now(), vozes };
  return vozes;
}

function mensagemDeErro(corpo: any): string {
  const d = corpo?.detail;
  return String(corpo?.error?.message || (typeof d === 'string' ? d : d?.message) || corpo?.message || '');
}

/** Gera o MP3 de uma fala. `voz` vazio = VOZ_PADRAO ou a primeira voz do servico. */
export async function sintetizar(texto: string, voz: string | undefined, destino: string): Promise<void> {
  const p = provedorDeVoz();
  if (!p) throw new Error('Nenhum servico de voz configurado (Kokoro, ELEVENLABS_API_KEY ou OPENAI_API_KEY).');
  let id = (voz || vozPadrao() || '').trim();
  if (!id) id = (await listarVozes())[0]?.id || '';
  if (!id || !/^[A-Za-z0-9_-]{2,64}$/.test(id)) throw new Error('Voz invalida ou nenhuma voz disponivel na conta.');
  if (p === 'kokoro' && !urlKokoro()) {
    if (vozesPiper().some((v) => v.id === id)) { await falarComPiper(texto, id, destino); return; }
    if (!/^p[fm]_[a-z]+$/.test(id)) id = 'pf_dora';
    await falarComKokoroLocal(texto, id, destino);
    return;
  }
  let res: Response;
  if (p === 'kokoro') {
    const velocidade = Number(env('KOKORO_VELOCIDADE')) || 1.05;
    try {
      res = await fetch(`${urlKokoro()}/v1/audio/speech`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'kokoro', voice: id, input: texto, response_format: 'mp3', speed: velocidade, stream: false }),
        signal: AbortSignal.timeout(120000), // sem placa de video a primeira frase demora mais
      });
    } catch (err: any) {
      throw new Error(`Nao consegui falar com o Kokoro em ${urlKokoro()} (${err?.cause?.code || err?.name || 'erro de rede'}). O servico esta no ar?`);
    }
  } else if (p === 'elevenlabs') {
    res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(id)}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': chaveEleven(), 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({ text: texto, model_id: env('ELEVENLABS_MODELO') || 'eleven_multilingual_v2' }),
      signal: AbortSignal.timeout(60000),
    });
  } else {
    res = await fetch('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { Authorization: `Bearer ${chaveOpenAi()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: env('VOZ_OPENAI_MODELO') || 'gpt-4o-mini-tts', voice: id, input: texto, response_format: 'mp3',
        instructions: 'Fale em português do Brasil, com sotaque brasileiro natural, em tom animado e simpático de locução de anúncio, em ritmo ágil.',
      }),
      signal: AbortSignal.timeout(60000),
    });
  }
  if (!res.ok) {
    const corpo: any = await res.json().catch(() => ({}));
    throw new Error(`O servico de voz (${p}) recusou (${res.status}): ${mensagemDeErro(corpo) || 'sem detalhe'}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 500) throw new Error('O servico de voz devolveu um audio vazio.');
  fs.writeFileSync(destino, buf);
}

/** Duracao (s) de um arquivo de audio, lida da saida do ffmpeg (sem depender do ffprobe). */
export function duracaoDoAudio(arquivo: string, ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg'): Promise<number> {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-hide_banner', '-i', arquivo, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let saida = '';
    p.stderr.on('data', (d) => { saida = (saida + d.toString()).slice(-8000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), 30000);
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', () => {
      clearTimeout(timer);
      const d = lerDuracao(saida);
      if (d == null) reject(new Error('Nao consegui medir a duracao do audio.'));
      else resolve(d);
    });
  });
}

/** Ultimo "time=HH:MM:SS.xx" da saida do ffmpeg (o tempo realmente decodificado). */
export function lerDuracao(saida: string): number | null {
  const todos = [...saida.matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g)];
  const m = todos[todos.length - 1];
  if (!m) return null;
  const s = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return Number.isFinite(s) && s > 0 ? Math.round(s * 100) / 100 : null;
}

// ------------------------------------------------------------------ roteiro pela IA

export interface RoteiroDeVideo {
  titulo: string;
  falaAbertura: string;
  cenas: Array<{ texto: string; fala: string }>;
  falaFinal: string;
}

const SISTEMA_ROTEIRO = `Voce escreve roteiros curtos de video vertical (clip) para anuncios do Mercado Livre, em portugues do Brasil, para uma loja chamada MCS Brasil.
Responda SOMENTE com um JSON, sem texto antes ou depois, neste formato:
{"titulo":"...","falaAbertura":"...","cenas":[{"texto":"...","fala":"..."}],"falaFinal":"..."}
Regras:
- "titulo": nome curto do produto, ate 38 caracteres, como um cliente diria (sem lista de palavras-chave, sem voltagem solta).
- "falaAbertura": uma frase falada que prende a atencao e diz o que e o produto, ate 90 caracteres.
- "cenas": de 3 a 4 itens. Cada um e UM beneficio real do produto, tirado do anuncio. "texto" aparece na tela: ate 38 caracteres, direto. "fala" e a frase dita pelo locutor sobre esse beneficio: ate 100 caracteres, natural, tom de vendedor simpatico.
- "falaFinal": convite curto para ver o anuncio, ate 70 caracteres.
- PROIBIDO (o Mercado Livre recusa o video): preco, valor, promocao, desconto, oferta, cupom, frete, entrega, envio, parcelamento, estoque, garantia, contato, telefone, redes sociais, links, "o melhor", "o unico", comparacao com concorrentes, promessas de resultado, e a palavra "compre".
- Fale como um vendedor simpatico explicando para o cliente por que aquilo ajuda no dia a dia; a "fala" NAO repete o "texto" da tela, ela completa.
- Lista de compatibilidade (varios carros, modelos, anos, aparelhos) vira UMA cena so, resumida ("Serve em Onix, Cobalt, Spin e Cruze"); nunca uma cena por modelo e nunca as excecoes ("menos a versao...").
- Nenhuma frase pode terminar cortada ou em palavra solta.
- Nao invente caracteristica que nao esteja no anuncio. Sem emojis. Escreva numeros de um jeito facil de falar.`;

/** Tira o JSON da resposta do modelo (as vezes vem com cerca de codigo ou uma frase em volta). */
export function lerRoteiro(texto: string): RoteiroDeVideo {
  const i = texto.indexOf('{');
  const j = texto.lastIndexOf('}');
  if (i < 0 || j <= i) throw new Error('A IA nao devolveu um roteiro.');
  let o: any;
  try { o = JSON.parse(texto.slice(i, j + 1)); } catch { throw new Error('A IA devolveu um roteiro que nao consegui ler.'); }
  const limpo = (s: unknown, max: number) => cortar(String(s ?? '').replace(/\s+/g, ' ').trim(), max);
  const fala = (s: unknown, max: number) => { const t = limpo(s, max); return textoPermitido(t) ? t : ''; };
  const cenas = (Array.isArray(o.cenas) ? o.cenas : [])
    .map((c: any) => ({ texto: limpo(c?.texto, 46), fala: fala(c?.fala, 120) }))
    .filter((c: { texto: string }) => c.texto.length >= 4 && textoPermitido(c.texto))
    .slice(0, 4);
  const titulo = limpo(o.titulo, 44);
  if (!titulo || !cenas.length) throw new Error('A IA devolveu um roteiro incompleto.');
  return { titulo, falaAbertura: fala(o.falaAbertura, 110), cenas, falaFinal: fala(o.falaFinal, 90) };
}

export function iaConfigurada(): boolean {
  try { return provedorAtivo().configurado(); } catch { return false; }
}

export async function escreverRoteiro(ficha: FichaDoVideo, descricao: string, atributos: Array<{ name?: string; value_name?: string | null }>): Promise<RoteiroDeVideo> {
  const provedor = provedorAtivo();
  if (!provedor.configurado()) throw new Error('A IA nao esta configurada neste painel.');
  const modelo = await provedor.resolverModelo();
  const ficha_ = atributos.filter((a) => a?.name && a.value_name).slice(0, 40).map((a) => `${a.name}: ${a.value_name}`).join('\n');
  const pedido = `ANUNCIO\nTitulo: ${ficha.titulo}\n\nFicha tecnica:\n${ficha_ || '(vazia)'}\n\nDescricao:\n${String(descricao || '(vazia)').slice(0, 3500)}`;
  const r = await provedor.conversar([provedor.mensagemDoUsuario(pedido)], modelo, SISTEMA_ROTEIRO);
  return lerRoteiro(r.texto);
}
