// Foto HEIC do iPhone em navegadores que não a abrem. O decodificador roda em
// segundo plano, só com o arquivo recebido, e é descartado depois de cada foto.
import { incomplete, isComplete, MediaError } from './media-prepare.ts';

export type HeicResult = { width: number; height: number; pixels: ArrayBuffer } | { failed: true };
const failure = () => new MediaError('Não foi possível abrir esta foto do iPhone. Envie em JPG.');

// O iPhone grava em Display P3; sem avisar, as cores sairiam desbotadas.
async function toBitmap({ width, height, pixels }: Exclude<HeicResult, { failed: true }>, wide: boolean) {
  const data = new Uint8ClampedArray(pixels);
  if (wide) { try { return await createImageBitmap(new ImageData(data, width, height, { colorSpace: 'display-p3' })); } catch { /* navegador sem P3 */ } }
  return createImageBitmap(new ImageData(data, width, height));
}
export async function decodeHeic(file: Blob, signal?: AbortSignal): Promise<ImageBitmap> {
  if (!await isComplete(file)) throw incomplete();
  const bytes = await file.arrayBuffer();
  const wide = new TextDecoder('latin1').decode(bytes.slice(0, 64 * 1024)).replaceAll('\0', '').includes('Display P3');
  signal?.throwIfAborted();
  const worker = new Worker(new URL('./heic-worker.ts', import.meta.url), { type: 'module' });
  try {
    const result = await new Promise<HeicResult>((resolve, reject) => {
      const limit = setTimeout(() => reject(failure()), 90_000);
      signal?.addEventListener('abort', () => { clearTimeout(limit); reject(signal.reason); }, { once: true });
      worker.onmessage = event => { clearTimeout(limit); resolve(event.data as HeicResult); };
      worker.onerror = () => { clearTimeout(limit); reject(failure()); };
      worker.postMessage(bytes, [bytes]);
    });
    if ('failed' in result) throw failure();
    return await toBitmap(result, wide);
  } finally { worker.terminate(); }
}
