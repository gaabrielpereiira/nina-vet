// Decide, sem tocar no arquivo, o que cada vídeo precisa para o WhatsApp aceitar.
// O WhatsApp só reproduz H.264 com áudio AAC, em até 16 MB, e os aparelhos
// Android não tocam H.264 "High" com quadros reordenados (B-frames).
import { MediaError, mediaLimits } from './media-prepare.ts';

export interface VideoFacts {
  bytes: number; seconds: number; width: number; height: number;
  codec: string | null; high: boolean; reordered: boolean; hdr: boolean;
  // `null`: sem áudio. `rate` em bits por segundo.
  audio: { codec: string | null; rate: number } | null;
}
export interface VideoPlan { mode: 'copy' | 'convert'; width: number; height: number; rate: number; copyAudio: boolean }

const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);
export function fitVideo(width: number, height: number, longest: number) {
  const scale = Math.min(1, longest / Math.max(width, height));
  return { width: even(width * scale), height: even(height * scale) };
}
const AUDIO_RATE = 96_000;
const steps = [{ above: 1_200_000, longest: 1280 }, { above: 600_000, longest: 960 }, { above: 280_000, longest: 640 }];
// `shrink` refaz a conta quando a primeira conversão saiu maior que o limite.
export function planVideo(facts: VideoFacts, shrink = 1): VideoPlan {
  if (!(facts.seconds > 0) || !facts.width || !facts.height) throw new MediaError('Não foi possível ler este vídeo.');
  const copyAudio = facts.audio?.codec === 'aac' && facts.audio.rate <= 200_000;
  if (facts.codec === 'avc' && !facts.hdr && !(facts.high && facts.reordered) && (!facts.audio || facts.audio.codec === 'aac') && facts.bytes <= mediaLimits.video) {
    return { mode: 'copy', width: facts.width, height: facts.height, rate: 0, copyAudio: true };
  }
  const audioRate = facts.audio ? copyAudio ? facts.audio.rate : AUDIO_RATE : 0;
  const budget = (mediaLimits.video * .9 * 8 / facts.seconds - audioRate) * shrink;
  const step = steps.find(item => budget >= item.above);
  if (!step) throw new MediaError('Este vídeo é longo demais para o WhatsApp. Corte para até 4 minutos e tente de novo.');
  return { mode: 'convert', ...fitVideo(facts.width, facts.height, step.longest), rate: Math.round(Math.min(budget, 2_500_000)), copyAudio };
}
