"""
Recorta o produto da foto e monta uma imagem de estudio, tudo no proprio servidor (sem servico pago).
Uso: recorta_produto.py <foto> <estilo> <saida.png>      estilos: claro | escuro | laranja
O recorte usa o modelo aberto IS-Net (licenca Apache 2.0), em RECORTE_MODELO (padrao /opt/recorte/isnet.onnx).
Saida: PNG 1080x1080 com o produto grande, centralizado, sombra suave e fundo em degrade.
Sai com codigo 3 quando o recorte nao presta (quase tudo ou quase nada virou produto).
"""
import os, sys
import numpy as np
from PIL import Image, ImageFilter, ImageDraw

LADO = 1080
ESTILOS = {
    'claro':   ((250, 250, 252), (226, 229, 236)),
    'escuro':  ((58, 60, 68), (20, 21, 26)),
    'laranja': ((255, 150, 84), (232, 74, 16)),
}

def mascara(img):
    import onnxruntime as ort
    op = ort.SessionOptions(); op.intra_op_num_threads = int(os.environ.get('RECORTE_NUCLEOS', '4'))
    s = ort.InferenceSession(os.environ.get('RECORTE_MODELO', '/opt/recorte/isnet.onnx'), op, providers=['CPUExecutionProvider'])
    x = np.asarray(img.convert('RGB').resize((1024, 1024), Image.LANCZOS), dtype=np.float32) / 255.0
    x = ((x - 0.5) / 1.0).transpose(2, 0, 1)[None]
    y = s.run(None, {s.get_inputs()[0].name: x})[0][0, 0]
    y = (y - y.min()) / (y.max() - y.min() + 1e-8)
    return Image.fromarray((y * 255).astype(np.uint8)).resize(img.size, Image.LANCZOS)

def fundo(estilo):
    centro, borda = ESTILOS[estilo]
    yy, xx = np.mgrid[0:LADO, 0:LADO].astype(np.float32)
    d = np.clip(np.hypot(xx - LADO / 2, yy - LADO * 0.46) / (LADO * 0.78), 0, 1)[..., None]
    return Image.fromarray((np.array(centro) * (1 - d) + np.array(borda) * d).astype(np.uint8), 'RGB')

def main():
    foto, estilo, saida = sys.argv[1], sys.argv[2], sys.argv[3]
    if estilo not in ESTILOS: sys.exit('estilo desconhecido')
    img = Image.open(foto).convert('RGB')
    if max(img.size) > 1600: img.thumbnail((1600, 1600), Image.LANCZOS)
    m = mascara(img)
    a = np.asarray(m, dtype=np.float32) / 255.0
    parte = float((a > 0.5).mean())
    if parte < 0.03 or parte > 0.92:
        print(f'recorte ruim: {parte:.2f} da foto virou produto', file=sys.stderr); sys.exit(3)
    # bordas mais firmes e sem franja branca
    a = np.clip((a - 0.12) / 0.76, 0, 1)
    m = Image.fromarray((a * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(0.8))
    caixa = Image.fromarray(((a > 0.3) * 255).astype(np.uint8)).getbbox()
    prod = img.convert('RGBA'); prod.putalpha(m); prod = prod.crop(caixa)
    alvo = LADO * 0.80
    f = min(alvo / prod.width, alvo / prod.height)
    prod = prod.resize((max(1, round(prod.width * f)), max(1, round(prod.height * f))), Image.LANCZOS)
    tela = fundo(estilo).convert('RGBA')
    x, y = (LADO - prod.width) // 2, (LADO - prod.height) // 2 - 10
    # sombra de contato: elipse embaixo + sombra da silhueta, borradas
    sombra = Image.new('L', (LADO, LADO), 0)
    d = ImageDraw.Draw(sombra)
    base = y + prod.height
    d.ellipse([x + prod.width * 0.08, base - 26, x + prod.width * 0.92, base + 30], fill=150 if estilo != 'escuro' else 200)
    sombra = sombra.filter(ImageFilter.GaussianBlur(26))
    sil = Image.new('L', (LADO, LADO), 0); sil.paste(prod.getchannel('A').point(lambda v: v * 0.35), (x + 6, y + 14))
    sombra = Image.fromarray(np.maximum(np.asarray(sombra), np.asarray(sil.filter(ImageFilter.GaussianBlur(18)))))
    preto = Image.new('RGBA', (LADO, LADO), (0, 0, 0, 255)); preto.putalpha(sombra)
    tela = Image.alpha_composite(tela, preto)
    tela.alpha_composite(prod, (x, y))
    tela.convert('RGB').save(saida, 'PNG', optimize=True)
    print(f'ok {parte:.2f}')

if __name__ == '__main__':
    main()
