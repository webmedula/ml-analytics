import { describe, expect, it } from 'vitest';
import { lerDuracao, lerRoteiro, urlKokoro } from './vozVideos';

describe('voz dos videos', () => {
  it('aceita o endereco do Kokoro escrito de varios jeitos', () => {
    expect(urlKokoro('http://kokoro:8880/')).toBe('http://kokoro:8880');
    expect(urlKokoro('http://kokoro:8880/v1')).toBe('http://kokoro:8880');
    expect(urlKokoro('kokoro:8880')).toBe('http://kokoro:8880');
    expect(urlKokoro('')).toBe('');
  });

  it('le a duracao da saida do ffmpeg (o ultimo time=)', () => {
    expect(lerDuracao('size=N/A time=00:00:01.50 bitrate=N/A\rsize=N/A time=00:00:04.48 bitrate=N/A speed=900x')).toBe(4.48);
    expect(lerDuracao('nada aqui')).toBeNull();
  });

  it('le o roteiro mesmo com texto em volta e corta o que passa do limite', () => {
    const r = lerRoteiro('Aqui esta:\n```json\n{"titulo":"Lanterna Traseira LED","falaAbertura":"Conheça a lanterna.","cenas":[{"texto":"Bivolt: 12V e 24V","fala":"Funciona em doze e vinte e quatro volts."},{"texto":"ok","fala":"curto demais some"}],"falaFinal":"Veja os detalhes no anúncio."}\n```');
    expect(r.titulo).toBe('Lanterna Traseira LED');
    expect(r.cenas).toEqual([{ texto: 'Bivolt: 12V e 24V', fala: 'Funciona em doze e vinte e quatro volts.' }]);
    expect(r.falaFinal).toBe('Veja os detalhes no anúncio.');
  });

  it('tira do roteiro o que o clip do ML recusa', () => {
    const r = lerRoteiro('{"titulo":"Fita LED","falaAbertura":"Aproveite o frete grátis!","cenas":[{"texto":"50% de desconto","fala":"x"},{"texto":"60 LEDs por metro","fala":"Com preço imbatível."}],"falaFinal":"Veja no anúncio."}');
    expect(r.falaAbertura).toBe('');
    expect(r.cenas).toEqual([{ texto: '60 LEDs por metro', fala: '' }]);
  });

  it('roteiro sem JSON ou incompleto da erro claro', () => {
    expect(() => lerRoteiro('desculpe, nao consigo')).toThrow(/roteiro/);
    expect(() => lerRoteiro('{"titulo":"x","cenas":[]}')).toThrow(/incompleto/);
  });
});
