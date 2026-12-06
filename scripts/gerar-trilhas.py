"""
Gera as trilhas de fundo dos videos (assets/trilhas/*.m4a). Musica PROPRIA, sintetizada aqui:
nao usa amostra nem melodia de terceiros, entao nao ha direito autoral de ninguem (o ML recusa
clip com musica sem licenca). Rodar: python3 scripts/gerar-trilhas.py  (precisa de numpy e ffmpeg)
"""
import subprocess, sys, wave
import numpy as np

SR = 44100
DUR = 24.0  # o video tem 12 a 20 s; a trilha e cortada com fade no final

def nota(n):  # numero MIDI -> Hz
    return 440.0 * 2 ** ((n - 69) / 12)

def env(n, a, d, s, r, sustain_len):
    """ADSR em amostras."""
    a, d, r = int(a * SR), int(d * SR), int(r * SR)
    sl = max(0, int(sustain_len * SR) - a - d)
    e = np.concatenate([np.linspace(0, 1, a, endpoint=False), np.linspace(1, s, d, endpoint=False), np.full(sl, s), np.linspace(s, 0, r)])
    return e[:n] if len(e) >= n else np.pad(e, (0, n - len(e)))

def passa_baixa(x, k):
    """Filtro de um polo (k perto de 1 = mais abafado)."""
    y = np.empty_like(x); acc = 0.0
    for i in range(len(x)):
        acc = k * acc + (1 - k) * x[i]; y[i] = acc
    return y

def pluck(f, dur, brilho=0.55):
    n = int(dur * SR); t = np.arange(n) / SR
    x = sum(np.sin(2 * np.pi * f * h * t) * (brilho ** (h - 1)) / h for h in range(1, 7))
    return x * np.exp(-t * 7.0) * env(n, 0.004, 0.05, 0.6, 0.05, dur)

def pad(f, dur):
    n = int(dur * SR); t = np.arange(n) / SR
    x = sum(np.sin(2 * np.pi * f * (1 + d) * t + p) for d, p in [(-0.004, 0), (0, 1.3), (0.004, 2.1)]) / 3
    x += 0.3 * np.sin(2 * np.pi * 2 * f * t)
    return x * env(n, 0.35, 0.2, 0.8, 0.5, dur)

def baixo(f, dur):
    n = int(dur * SR); t = np.arange(n) / SR
    x = np.sin(2 * np.pi * f * t) + 0.35 * np.sin(2 * np.pi * 2 * f * t)
    return x * env(n, 0.01, 0.08, 0.7, 0.06, dur)

def bumbo():
    n = int(0.28 * SR); t = np.arange(n) / SR
    return np.sin(2 * np.pi * (48 * t + 60 * (1 - np.exp(-t * 28)) / 28)) * np.exp(-t * 13)

def chimbal(rng, forte=1.0):
    n = int(0.05 * SR); t = np.arange(n) / SR
    r = rng.standard_normal(n)
    return (r - passa_baixa(r, 0.6)) * np.exp(-t * 70) * 0.35 * forte

def palma(rng):
    n = int(0.16 * SR); t = np.arange(n) / SR
    r = rng.standard_normal(n)
    r = passa_baixa(r - passa_baixa(r, 0.85), 0.35)
    return r * np.exp(-t * 26) * 0.9

def por(mix, som, inicio, ganho=1.0):
    i = int(inicio * SR)
    if i >= len(mix): return
    som = som[: len(mix) - i]
    mix[i:i + len(som)] += som * ganho

def eco(x, tempo, ganho):
    d = int(tempo * SR); y = x.copy()
    y[d:] += x[:-d] * ganho; y[2 * d:] += x[:-2 * d] * ganho * 0.5
    return y

def compor(bpm, acordes, estilo, semente):
    rng = np.random.default_rng(semente)
    beat = 60.0 / bpm; compasso = 4 * beat
    n = int(DUR * SR)
    harm, ritmo = np.zeros(n), np.zeros(n)
    t0, k = 0.0, 0
    while t0 < DUR:
        raiz, notas = acordes[k % len(acordes)]
        intro = k == 0  # primeiro compasso mais leve
        # cama
        for nn in notas: por(harm, pad(nota(nn), compasso + 0.3), t0, 0.10 if estilo != 'suave' else 0.16)
        # baixo
        padrao_baixo = {'animada': [0, 1, 2, 2.5, 3], 'suave': [0, 2.5], 'moderna': [0, 0.75, 1.5, 2, 2.75, 3.5]}[estilo]
        if not intro:
            for b in padrao_baixo: por(harm, baixo(nota(raiz), beat * 0.45), t0 + b * beat, 0.30)
        # arpejo
        passo = {'animada': 0.5, 'suave': 1.0, 'moderna': 0.5}[estilo]
        seq = notas + [notas[1] + 12, notas[2], notas[0] + 12, notas[1]]
        j = 0; b = 0.0
        while b < 4:
            nn = seq[j % len(seq)] + (12 if estilo != 'suave' else 0)
            por(harm, pluck(nota(nn), beat * 0.9, 0.5 if estilo == 'suave' else 0.62), t0 + b * beat, 0.20 if not intro else 0.13)
            b += passo; j += 1
        # bateria
        if estilo != 'suave' and not intro:
            for b in ([0, 1, 2, 3] if estilo == 'animada' else [0, 1.5, 2.5]): por(ritmo, bumbo(), t0 + b * beat, 0.55)
            for b in [1, 3]: por(ritmo, palma(rng), t0 + b * beat, 0.22)
            for b in np.arange(0, 4, 0.5): por(ritmo, chimbal(rng, 1.0 if b % 1 else 0.6), t0 + b * beat, 0.5)
        elif estilo == 'suave' and not intro:
            for b in [0, 2]: por(ritmo, bumbo(), t0 + b * beat, 0.30)
            for b in [1, 3]: por(ritmo, chimbal(rng, 0.7), t0 + b * beat, 0.5)
        t0 += compasso; k += 1
    harm = passa_baixa(harm, 0.72 if estilo == 'suave' else 0.55)
    harm = eco(harm, beat * 0.75, 0.22)
    mix = harm + ritmo
    mix /= np.max(np.abs(mix)) + 1e-9
    mix = np.tanh(mix * 1.4) * 0.85
    mix[: int(0.03 * SR)] *= np.linspace(0, 1, int(0.03 * SR))
    return mix

# acordes: (raiz do baixo, [notas]) em MIDI
TRILHAS = {
    # Do maior: C - G - Am - F, alegre e direta
    'animada': (118, [(36, [60, 64, 67]), (43, [59, 62, 67]), (45, [57, 60, 64]), (41, [57, 60, 65])], 'animada', 1),
    # Fa maior: F - Am - Dm - Bb, calma
    'suave': (88, [(41, [57, 60, 65]), (45, [57, 60, 64]), (38, [57, 62, 65]), (34, [58, 62, 65])], 'suave', 2),
    # La menor: Am - F - C - G, mais tecnologica
    'moderna': (104, [(45, [57, 60, 64]), (41, [57, 60, 65]), (36, [55, 60, 64]), (43, [55, 59, 62])], 'moderna', 3),
}

if __name__ == '__main__':
    destino = sys.argv[1] if len(sys.argv) > 1 else 'assets/trilhas'
    for nome, (bpm, acordes, estilo, semente) in TRILHAS.items():
        x = compor(bpm, acordes, estilo, semente)
        wav = f'/tmp/trilha-{nome}.wav'
        with wave.open(wav, 'wb') as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR)
            w.writeframes((x * 32767).astype('<i2').tobytes())
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', wav, '-ac', '2', '-c:a', 'aac', '-b:a', '112k', f'{destino}/{nome}.m4a'], check=True)
        print(nome, 'ok')
