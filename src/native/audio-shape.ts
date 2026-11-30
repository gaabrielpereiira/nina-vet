// Duração e desenho das ondas de um áudio, calculados no navegador. Um arquivo
// por vez e em baixa resolução: 10 minutos ocupam cerca de 19 MB por instantes.
export interface AudioShape { duration: number; peaks: number[] }
export const WAVE_BARS = 42;
const MAX_BYTES = 4 * 1024 * 1024;

export function peaksOf(samples: Float32Array, bars = WAVE_BARS): number[] {
  const size = samples.length / bars;
  const levels = Array.from({ length: bars }, (_, bar) => {
    const start = Math.floor(bar * size), end = Math.max(start + 1, Math.floor((bar + 1) * size));
    const step = Math.max(1, Math.floor((end - start) / 400));
    let sum = 0, count = 0;
    for (let at = start; at < end && at < samples.length; at += step) { sum += samples[at] * samples[at]; count++; }
    return count ? Math.sqrt(sum / count) : 0;
  });
  const loudest = Math.max(...levels);
  // Silêncio não vira barulho: abaixo disso as barras ficam no mínimo.
  return levels.map(level => loudest < .004 ? .08 : Math.max(.08, Math.sqrt(level / loudest)));
}

const cache = new Map<string, Promise<AudioShape | null>>();
let queue: Promise<unknown> = Promise.resolve();
async function analyse(load: () => Promise<ArrayBuffer>): Promise<AudioShape | null> {
  if (typeof OfflineAudioContext === 'undefined') return null;
  const bytes = await load();
  try {
    const audio = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(bytes);
    return audio.duration > 0 ? { duration: audio.duration, peaks: peaksOf(audio.getChannelData(0)) } : null;
  } catch { return null; } // Formato que este navegador não decodifica: fica sem ondas.
}
export function audioShape(key: string, bytes: number, load: () => Promise<ArrayBuffer>): Promise<AudioShape | null> {
  if (bytes > MAX_BYTES) return Promise.resolve(null);
  const known = cache.get(key);
  if (known) return known;
  const next = queue.then(() => analyse(load));
  queue = next.catch(() => undefined);
  // Falha de rede não fica guardada: a próxima abertura tenta de novo.
  const stored = next.catch(() => { cache.delete(key); return null; });
  cache.set(key, stored);
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  return stored;
}

export const rates = [1, 1.5, 2] as const;
export const nextRate = (rate: number) => rates[(rates.indexOf(rate as typeof rates[number]) + 1) % rates.length];
export const rateLabel = (rate: number) => rate.toLocaleString('pt-BR') + '×';

// Conta só o tempo gravando; pausas não entram.
export function createStopwatch(now: () => number = () => Date.now()) {
  let total = 0, since: number | null = null;
  return {
    start() { since ??= now(); },
    stop() { if (since !== null) { total += now() - since; since = null; } },
    seconds: () => (total + (since === null ? 0 : now() - since)) / 1000,
  };
}
