// Confere e prepara arquivos no navegador antes do envio. O servidor repete a
// conferência pelo conteúdo; aqui é para avisar cedo e proteger a privacidade.
import { createStopwatch } from './audio-shape.ts';

export type MediaKind = 'image' | 'video' | 'audio' | 'document';
export interface PreparedMedia { blob: Blob; name: string; kind: MediaKind; voice: boolean; url: string }
export class MediaError extends Error {}

const MB = 1024 * 1024;
export const mediaLimits: Record<MediaKind, number> = { image: 5 * MB, video: 16 * MB, audio: 16 * MB, document: 20 * MB };
export const MAX_FILES = 10;
// No iPhone e no iPad, pedir HEIC ou MOV explicitamente impede a conversão que o
// próprio aparelho faz; nos computadores, sem isso o arquivo nem aparece na janela.
const appleTouch = typeof navigator !== 'undefined' && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1));
export const acceptMedia = appleTouch ? 'image/*,video/*' : 'image/*,.heic,.heif,video/mp4,video/3gpp,video/quicktime,.mov';
export const acceptDocuments = '.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.txt,.mp3,.ogg,.m4a,.aac,.amr';
const kinds: Record<MediaKind, string[]> = {
  image: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'heic', 'heif', 'hif', 'avif'], video: ['mp4', 'm4v', 'mov', '3gp'],
  audio: ['mp3', 'ogg', 'm4a', 'aac', 'amr'], document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt'],
};
const extension = (name: string) => /\.([a-z0-9]{1,5})$/i.exec(name)?.[1].toLowerCase() ?? '';
export function classify(name: string, type: string): MediaKind {
  const suffix = extension(name);
  const byName = (Object.keys(kinds) as MediaKind[]).find(kind => kinds[kind].includes(suffix));
  if (byName) return byName;
  // Uma imagem colada costuma vir sem nome útil.
  if (type.startsWith('image/') && type !== 'image/svg+xml') return 'image';
  if (['video/mp4', 'video/quicktime', 'video/3gpp'].includes(type)) return 'video';
  throw new MediaError(`“${name || 'Arquivo'}” não é um tipo aceito pelo WhatsApp.`);
}
export function fitWithin(width: number, height: number, maximum: number) {
  const scale = Math.min(1, maximum / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}
export const sizeLabel = (bytes: number) => bytes >= MB ? (bytes / MB).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + ' MB' : Math.max(1, Math.round(bytes / 1024)).toLocaleString('pt-BR') + ' KB';
export function durationLabel(seconds: number) { return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`; }

async function encode(bitmap: ImageBitmap, maximum: number, quality: number) {
  const { width, height } = fitWithin(bitmap.width, bitmap.height, maximum);
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new MediaError('Não foi possível preparar a imagem.');
  context.fillStyle = '#fff'; context.fillRect(0, 0, width, height);
  context.drawImage(bitmap, 0, 0, width, height);
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new MediaError('Não foi possível preparar a imagem.')), 'image/jpeg', quality));
}
// Redesenhar a foto remove localização (GPS) e dados da câmera. Um print em PNG
// pequeno segue como está, para o texto de exames continuar nítido.
const heicBrands = ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'];
export const isHeic = (header: Uint8Array) => {
  const text = String.fromCharCode(...header.subarray(4, 12));
  return text.startsWith('ftyp') && heicBrands.includes(text.slice(4));
};
// Uma cópia interrompida ainda abre, mas com pedaços faltando. Cada bloco de um
// HEIC, MOV ou MP4 declara o próprio tamanho; se um passa do fim, falta arquivo.
export async function isComplete(file: Blob) {
  let at = 0;
  while (at + 8 <= file.size) {
    const view = new DataView(await file.slice(at, at + 16).arrayBuffer());
    const short = view.getUint32(0);
    const size = short === 1 && view.byteLength === 16 ? Number(view.getBigUint64(8)) : short === 0 ? file.size - at : short;
    if (size < 8) break;
    at += size;
  }
  return at <= file.size;
}
export const incomplete = () => new MediaError('Este arquivo está incompleto. Copie de novo do celular e tente outra vez.');
async function openImage(file: File, signal?: AbortSignal) {
  // O Safari abre HEIC sozinho; os demais navegadores usam o decodificador próprio.
  try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
  catch { if (!isHeic(new Uint8Array(await file.slice(0, 12).arrayBuffer()))) throw new MediaError('Não foi possível abrir esta imagem. Envie em JPG ou PNG.'); }
  return (await import('./media-heic')).decodeHeic(file, signal);
}
async function prepareImage(file: File, signal?: AbortSignal) {
  if (file.type === 'image/png' && file.size <= mediaLimits.image) return file;
  const bitmap = await openImage(file, signal);
  try {
    for (const [maximum, quality] of [[2560, .9], [2048, .85], [1600, .8], [1280, .7]]) {
      const blob = await encode(bitmap, maximum, quality);
      if (blob.size <= mediaLimits.image) return blob;
    }
    throw new MediaError('A imagem é grande demais, mesmo reduzida.');
  } finally { bitmap.close(); }
}
export interface PrepareOptions { signal?: AbortSignal; progress?: (value: number) => void }
export async function prepareFile(file: File, { signal, progress }: PrepareOptions = {}): Promise<PreparedMedia> {
  const kind = classify(file.name, file.type);
  if (!file.size) throw new MediaError(`“${file.name}” está vazio.`);
  const blob = kind === 'image' ? await prepareImage(file, signal) :
    kind === 'video' ? await (await import('./media-video')).prepareVideo(file, { signal, progress }) : file;
  signal?.throwIfAborted();
  if (blob.size > mediaLimits[kind]) throw new MediaError(`“${file.name}” passa do limite de ${sizeLabel(mediaLimits[kind])}.`);
  const base = file.name.replace(/\.[a-z0-9]{1,5}$/i, '');
  const name = blob === file ? file.name || 'imagem.png' : (base || kind) + (kind === 'video' ? '.mp4' : '.jpg');
  return { blob, name, kind, voice: false, url: URL.createObjectURL(blob) };
}

const voiceTypes = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/mp4'];
export const canRecord = () => typeof MediaRecorder !== 'undefined' && !!navigator.mediaDevices?.getUserMedia;
// O Chrome grava WebM, sem duração e fora do padrão do WhatsApp. O som (Opus) é o
// mesmo: só a embalagem muda para OGG. Se falhar, vai a gravação original, que o
// provedor sabe converter.
async function packVoice(parts: Blob[], recorded: string): Promise<PreparedMedia> {
  let blob = new Blob(parts, { type: recorded });
  if (!blob.size) throw new MediaError('A gravação ficou vazia. Tente de novo.');
  if (recorded === 'audio/webm') {
    try { blob = await (await import('./media-video')).webmToOgg(blob); } catch { /* segue a gravação original */ }
  }
  if (blob.size > mediaLimits.audio) throw new MediaError('A gravação ficou longa demais.');
  const name = 'gravacao.' + (blob.type.includes('ogg') ? 'ogg' : blob.type.includes('mp4') ? 'm4a' : 'webm');
  return { blob, name, kind: 'audio', voice: true, url: URL.createObjectURL(blob) };
}
export interface VoiceRecording {
  seconds: () => number; finish: () => Promise<PreparedMedia>; cancel: () => void;
  pause: () => Promise<PreparedMedia>; resume: () => void;
}
// O microfone só fica aberto durante a gravação e é liberado em qualquer saída.
export async function startVoice(): Promise<VoiceRecording> {
  let stream: MediaStream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } }); }
  catch { throw new MediaError('Permita o uso do microfone no navegador para gravar.'); }
  const release = () => stream.getTracks().forEach(track => track.stop());
  const listen = (open: boolean) => stream.getTracks().forEach(track => { track.enabled = open; });
  try {
    const mimeType = voiceTypes.find(type => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 32000 });
    const parts: Blob[] = [];
    const watch = createStopwatch();
    recorder.ondataavailable = event => { if (event.data.size) parts.push(event.data); };
    recorder.start(1000);
    watch.start();
    const recorded = () => (recorder.mimeType || mimeType || 'audio/webm').split(';')[0];
    void import('./media-video').catch(() => undefined);
    return {
      seconds: watch.seconds,
      // Em pausa, o microfone não capta nada e dá para ouvir o que já foi gravado.
      pause: async () => {
        if (recorder.state === 'recording') { recorder.pause(); watch.stop(); listen(false); }
        await new Promise<void>(resolve => {
          if (recorder.state !== 'paused') return resolve();
          const limit = setTimeout(resolve, 1500);
          recorder.addEventListener('dataavailable', () => { clearTimeout(limit); resolve(); }, { once: true });
          recorder.requestData();
        });
        return packVoice([...parts], recorded());
      },
      resume: () => { if (recorder.state === 'paused') { listen(true); recorder.resume(); watch.start(); } },
      finish: () => new Promise((resolve, reject) => {
        const done = () => { watch.stop(); release(); packVoice(parts, recorded()).then(resolve, reject); };
        if (recorder.state === 'inactive') return done();
        recorder.onstop = done;
        recorder.onerror = () => { release(); reject(new MediaError('Não foi possível gravar.')); };
        recorder.stop();
      }),
      cancel: () => { recorder.ondataavailable = null; recorder.onstop = null; if (recorder.state !== 'inactive') recorder.stop(); release(); },
    };
  } catch (error) { release(); throw error instanceof MediaError ? error : new MediaError('Este navegador não consegue gravar áudio.'); }
}
