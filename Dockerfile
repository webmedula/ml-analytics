# Node 24: e onde node:sqlite existe sem flag experimental. A alternativa (better-sqlite3) exige
# compilacao nativa dentro da alpine, com toolchain nas duas etapas do build.
#
# Chegamos a suspeitar desta linha quando quatro versoes seguidas nao subiam. Nao era ela: o deploy
# passa por GitHub Actions -> ghcr.io, e o EasyPanel estava servindo uma imagem antiga. A v28
# construiu e rodou nesta base sem nenhum problema.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# v79: a etapa final passa de Alpine para Debian (trixie). Motivo: a voz dos videos (Kokoro, modelo
# aberto) roda em Python com onnxruntime, que so tem pacote pronto para glibc. O ffmpeg vem do
# Debian (7.x). O Node e o mesmo 24 (node:sqlite sem flag).
FROM node:24-trixie-slim
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
# Kokoro: biblioteca num venv proprio + os dois arquivos do modelo (int8, ~92 MB, e as vozes, ~28 MB).
# Se o download falhar o build falha aqui, em vez de subir um painel com a narracao quebrada.
RUN python3 -m venv /opt/kokoro/venv \
 && /opt/kokoro/venv/bin/pip install --no-cache-dir kokoro-onnx==0.6.1 soundfile==0.14.0 \
 && curl -fL --retry 3 -o /opt/kokoro/kokoro.onnx https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.int8.onnx \
 && curl -fL --retry 3 -o /opt/kokoro/voices.bin https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin
# v83: vozes do Piper gravadas por brasileiros (faber, cadu, jeff; dataset CC0), como opcao ao lado do Kokoro.
# Cada modelo tem ~61 MB. O pacote vem do mesmo lugar que a comunidade usa (sherpa-onnx, no GitHub); daqui
# so saem o .onnx e o .onnx.json. O Piper roda como programa separado (python -m piper), em venv proprio.
RUN apt-get update && apt-get install -y --no-install-recommends bzip2 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/piper/venv \
 && /opt/piper/venv/bin/pip install --no-cache-dir piper-tts==1.9.0 \
 && mkdir -p /opt/piper/vozes \
 && for v in faber cadu jeff; do \
      curl -fL --retry 3 -o /tmp/v.tar.bz2 https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-pt_BR-$v-medium.tar.bz2 \
      && tar -xjf /tmp/v.tar.bz2 -C /opt/piper/vozes --strip-components=1 vits-piper-pt_BR-$v-medium/pt_BR-$v-medium.onnx vits-piper-pt_BR-$v-medium/pt_BR-$v-medium.onnx.json \
      && rm /tmp/v.tar.bz2 || exit 1; \
    done \
 && echo "Teste de voz." | /opt/piper/venv/bin/python -m piper -m /opt/piper/vozes/pt_BR-faber-medium.onnx -f /tmp/t.wav && rm /tmp/t.wav
# v97: recorte do produto no proprio servidor (sem servico pago), para as imagens de estudio dos videos.
# Modelo aberto IS-Net (Apache 2.0, ~179 MB), rodando no Python do Kokoro (ja tem onnxruntime e numpy).
RUN /opt/kokoro/venv/bin/pip install --no-cache-dir pillow==13.0.0 \
 && mkdir -p /opt/recorte \
 && curl -fL --retry 3 -o /opt/recorte/isnet.onnx https://github.com/danielgatis/rembg/releases/download/v0.0.0/isnet-general-use.onnx \
 && /opt/kokoro/venv/bin/python -c "import onnxruntime as o, PIL; o.InferenceSession('/opt/recorte/isnet.onnx', providers=['CPUExecutionProvider'])"
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY public ./public
COPY assets ./assets
COPY scripts ./scripts
VOLUME ["/app/data"]
EXPOSE 3010
CMD ["node", "dist/index.js"]
