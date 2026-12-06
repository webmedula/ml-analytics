"""
Voz do Kokoro (modelo aberto, licenca Apache 2.0) rodando no proprio servidor, sem placa de video.
Uso: kokoro_fala.py <voz> <velocidade> <saida.wav>   (o texto vem pela entrada padrao, em UTF-8)
Arquivos do modelo em KOKORO_DIR (padrao /opt/kokoro): kokoro.onnx e voices.bin (baixados no Dockerfile).
Vozes brasileiras: pf_dora, pm_alex, pm_santa.
"""
import os, sys

def main():
    voz, velocidade, saida = sys.argv[1], float(sys.argv[2]), sys.argv[3]
    texto = sys.stdin.read().strip()
    if not texto:
        sys.exit('texto vazio')
    pasta = os.environ.get('KOKORO_DIR', '/opt/kokoro')
    import soundfile as sf
    from kokoro_onnx import Kokoro
    k = Kokoro(os.path.join(pasta, 'kokoro.onnx'), os.path.join(pasta, 'voices.bin'))
    amostras, taxa = k.create(texto, voice=voz, speed=velocidade, lang='pt-br')
    sf.write(saida, amostras, taxa)

if __name__ == '__main__':
    main()
