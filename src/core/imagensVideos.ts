/**
 * v97: imagens melhoradas a partir das fotos do anuncio, para usar como cena nos videos.
 *
 * SEM CUSTO (padrao): o proprio servidor recorta o produto da foto (modelo aberto IS-Net, Apache 2.0) e monta
 * uma imagem de estudio (fundo claro, escuro ou laranja, com sombra). Script scripts/recorta_produto.py,
 * rodando no Python do Kokoro. ~3 s por imagem, pico de ~1 GB de memoria. Funciona em foto limpa do
 * produto; em arte com texto o recorte sai ruim.
 *
 * PAGO (desligado, so com GEMINI_API_KEY; ele pediu para nao usar por enquanto, 2026-12-08):
 *
 * O produto da foto e mantido como e; a IA so troca o que esta em volta (cena de uso, ambiente, fundo de
 * estudio). Servico: Gemini (Google), modelo de imagem "Nano Banana". Chave em GEMINI_API_KEY. E pago por
 * imagem (por volta de US$ 0,034 em 1K, out/2026), por isso so roda quando ele clica, uma imagem por vez.
 * Arquivos em data/videos/imagens/<itemId>/<id>.png + meta.json. Imagens entram no video como "ia:<id>".
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { logger } from '../logger';
import { FichaDoVideo, pastaDasImagensIa, caminhoDaImagemIa } from './videos';

const env = (n: string) => (process.env[n] || '').trim();
const chave = () => env('GEMINI_API_KEY');
export const modeloDeImagem = () => env('IMAGEM_MODELO') || 'gemini-nano-banana-2.1';
const base = () => (env('GEMINI_URL') || 'https://generativelanguage.googleapis.com/v1').replace(/\/+$/, '');
/** Custo aproximado mostrado na aba (R$ por imagem). Ajustavel em IMAGEM_CUSTO_REAIS. */
export const custoPorImagem = () => Number(env('IMAGEM_CUSTO_REAIS').replace(',', '.')) || 0.2;
export const MAX_IMAGENS_POR_ANUNCIO = 12;

export function imagemIaConfigurada(): boolean { return Boolean(chave()); }

// ---- recorte no proprio servidor (sem custo)
const pythonRecorte = () => env('RECORTE_PYTHON') || path.join(env('KOKORO_DIR') || '/opt/kokoro', 'venv', 'bin', 'python');
const modeloRecorte = () => env('RECORTE_MODELO') || '/opt/recorte/isnet.onnx';
export function recorteLocal(): boolean { return fs.existsSync(pythonRecorte()) && fs.existsSync(modeloRecorte()); }

export type EstiloDeImagem = 'claro' | 'escuro' | 'laranja' | 'uso' | 'ambiente' | 'estudio';
const ESTILOS_LOCAIS: Array<{ id: EstiloDeImagem; nome: string; pago: boolean }> = [
  { id: 'escuro', nome: 'Estúdio escuro', pago: false },
  { id: 'claro', nome: 'Estúdio claro', pago: false },
  { id: 'laranja', nome: 'Fundo laranja MCS', pago: false },
];
const ESTILOS_PAGOS: Array<{ id: EstiloDeImagem; nome: string; pago: boolean }> = [
  { id: 'uso', nome: 'Produto em uso (IA do Google)', pago: true },
  { id: 'ambiente', nome: 'Produto num ambiente (IA do Google)', pago: true },
  { id: 'estudio', nome: 'Fundo limpo (IA do Google)', pago: true },
];
/** Estilos que este servidor consegue fazer agora. */
export function estilosDisponiveis(): Array<{ id: EstiloDeImagem; nome: string; pago: boolean }> {
  return [...(recorteLocal() ? ESTILOS_LOCAIS : []), ...(imagemIaConfigurada() ? ESTILOS_PAGOS : [])];
}

function recortar(origem: string, estilo: string, destino: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = path.join(__dirname, '..', '..', 'scripts', 'recorta_produto.py');
    const p = spawn(pythonRecorte(), [script, origem, estilo, destino], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, RECORTE_MODELO: modeloRecorte() } });
    let erro = '';
    p.stderr.on('data', (d) => { erro = (erro + d.toString()).slice(-2000); });
    const timer = setTimeout(() => p.kill('SIGKILL'), 90000);
    p.on('error', (e) => { clearTimeout(timer); reject(new Error(`Nao consegui iniciar o recorte: ${e.message}`)); });
    p.on('close', (codigo) => {
      clearTimeout(timer);
      if (codigo === 0 && fs.existsSync(destino)) resolve();
      else if (codigo === 3) reject(new Error('Nao consegui separar o produto do fundo nesta foto. Tente uma foto mais limpa, so com o produto.'));
      else reject(new Error(`O recorte falhou: ${erro.trim().split('\n').slice(-1)[0] || `codigo ${codigo}`}`));
    });
  });
}

const REGRAS = 'Keep the product from the photo EXACTLY as it is: same shape, colors, proportions, materials, printed labels and quantity of pieces. ' +
  'Do not redesign, embellish or add features to the product. Do not add any text, letters, numbers, logos, prices, badges, watermarks or borders. ' +
  'Photorealistic, natural lighting, sharp product, square composition with the product large and fully visible.';

/** O pedido que vai para o modelo. `extra` e o que ele escreveu na aba (opcional). */
export function montarPedidoDeImagem(estilo: 'uso' | 'ambiente' | 'estudio', titulo: string, extra = ''): string {
  const produto = `The product is sold in Brazil as: "${String(titulo || '').replace(/["\n]/g, ' ').slice(0, 120)}".`;
  const cena = estilo === 'uso'
    ? 'Create a realistic photo of this product being used or installed in the everyday situation it was made for, in a Brazilian setting. If a person appears, show only hands or the body from behind, never a face.'
    : estilo === 'ambiente'
      ? 'Create a realistic photo of this product placed in the environment where it is normally used (no people), like a professional lifestyle product photo.'
      : 'Create a clean studio product photo: remove the original background, any text and graphics around the product, and place the product on a seamless light neutral background with a soft natural shadow.';
  const pedido = String(extra || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${produto} ${cena} ${REGRAS}${pedido ? ` Extra request from the seller (in Portuguese): ${pedido}` : ''}`;
}

export interface ImagemIa { id: string; estilo: EstiloDeImagem; origem: string; criadoEm: string }

const caminhoMeta = (itemId: string) => path.join(pastaDasImagensIa(itemId), 'meta.json');
export function listarImagens(itemId: string): ImagemIa[] {
  try {
    const l = JSON.parse(fs.readFileSync(caminhoMeta(itemId), 'utf8')) as ImagemIa[];
    return (Array.isArray(l) ? l : []).filter((x) => fs.existsSync(caminhoDaImagemIa(itemId, x.id)));
  } catch { return []; }
}
function gravarMeta(itemId: string, l: ImagemIa[]): void {
  fs.mkdirSync(pastaDasImagensIa(itemId), { recursive: true });
  fs.writeFileSync(caminhoMeta(itemId), JSON.stringify(l, null, 2));
}
export function apagarImagem(itemId: string, id: string): void {
  const resto = listarImagens(itemId).filter((x) => x.id !== id);
  fs.rmSync(caminhoDaImagemIa(itemId, id), { force: true });
  gravarMeta(itemId, resto);
}

/** Acha a imagem na resposta do Gemini (o REST devolve inlineData; alguns exemplos mostram inline_data). */
export function lerImagemDaResposta(corpo: any): Buffer | null {
  for (const c of corpo?.candidates ?? []) {
    for (const p of c?.content?.parts ?? []) {
      const d = p?.inlineData?.data ?? p?.inline_data?.data;
      if (typeof d === 'string' && d.length > 1000) return Buffer.from(d, 'base64');
    }
  }
  return null;
}
function motivoSemImagem(corpo: any): string {
  const erro = corpo?.error?.message;
  if (erro) return String(erro).slice(0, 300);
  const bloqueio = corpo?.promptFeedback?.blockReason || corpo?.candidates?.[0]?.finishReason;
  const texto = (corpo?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text).filter(Boolean).join(' ').slice(0, 200);
  return [bloqueio && `motivo: ${bloqueio}`, texto].filter(Boolean).join(' · ') || 'o servico nao devolveu imagem';
}

/**
 * Gera UMA imagem a partir de uma foto do anuncio. `foto` tem que ser uma das fotos do proprio anuncio
 * (o servidor nao baixa endereco escolhido por quem pede).
 */
export async function gerarImagem(ficha: FichaDoVideo, foto: string, estilo: EstiloDeImagem, extra = ''): Promise<ImagemIa> {
  if (!ficha.fotos.includes(foto)) throw new Error('Escolha uma foto do proprio anuncio.');
  const escolhido = estilosDisponiveis().find((e) => e.id === estilo);
  if (!escolhido) throw new Error('Este estilo nao esta disponivel neste servidor.');
  const atuais = listarImagens(ficha.itemId);
  if (atuais.length >= MAX_IMAGENS_POR_ANUNCIO) throw new Error(`Este anuncio ja tem ${MAX_IMAGENS_POR_ANUNCIO} imagens criadas. Apague alguma antes de criar outra.`);

  const resFoto = await fetch(foto, { signal: AbortSignal.timeout(15000) });
  if (!resFoto.ok) throw new Error('Nao consegui baixar a foto do anuncio.');
  const bytes = Buffer.from(await resFoto.arrayBuffer());
  if (bytes.length < 1000 || bytes.length > 15_000_000) throw new Error('A foto do anuncio veio vazia ou grande demais.');
  const tipo = (resFoto.headers.get('content-type') || 'image/jpeg').split(';')[0];
  const id = Date.now().toString(36);
  const registrar = (): ImagemIa => {
    const nova: ImagemIa = { id, estilo, origem: foto, criadoEm: new Date().toISOString() };
    gravarMeta(ficha.itemId, [...atuais, nova]);
    return nova;
  };
  fs.mkdirSync(pastaDasImagensIa(ficha.itemId), { recursive: true });

  if (!escolhido.pago) {
    // sem custo: recorte + fundo de estudio, feito aqui mesmo
    const origem = path.join(pastaDasImagensIa(ficha.itemId), `origem-${id}`);
    fs.writeFileSync(origem, bytes);
    try { await recortar(origem, estilo, caminhoDaImagemIa(ficha.itemId, id)); } finally { fs.rmSync(origem, { force: true }); }
    return registrar();
  }

  const res = await fetch(`${base()}/models/${encodeURIComponent(modeloDeImagem())}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': chave(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ parts: [{ text: montarPedidoDeImagem(estilo as 'uso' | 'ambiente' | 'estudio', ficha.titulo, extra) }, { inline_data: { mime_type: tipo, data: bytes.toString('base64') } }] }],
      generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '1:1', imageSize: '1K' } },
    }),
    signal: AbortSignal.timeout(120000),
  });
  const corpo: any = await res.json().catch(() => ({}));
  const imagem = res.ok ? lerImagemDaResposta(corpo) : null;
  if (!imagem) {
    const motivo = motivoSemImagem(corpo);
    logger.warn(`[videos] imagem IA ${ficha.itemId}: HTTP ${res.status} ${motivo}`);
    throw new Error(`O Google nao gerou a imagem (${res.ok ? motivo : `HTTP ${res.status}: ${motivo}`}).`);
  }
  fs.writeFileSync(caminhoDaImagemIa(ficha.itemId, id), imagem);
  return registrar();
}
