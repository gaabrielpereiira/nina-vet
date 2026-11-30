import createLibheif from 'libheif-js/libheif/libheif.js';
import type { HeicResult } from './media-heic';

const MAX_PIXELS = 60_000_000;
const scope = self as unknown as { onmessage: ((event: MessageEvent<ArrayBuffer>) => void) | null; postMessage: (message: HeicResult, transfer?: Transferable[]) => void };
scope.onmessage = async event => {
  try {
    const library = await createLibheif();
    const images = new library.HeifDecoder().decode(new Uint8Array(event.data));
    const image = images.find(item => item.is_primary?.()) ?? images[0];
    const width = image.get_width(), height = image.get_height();
    if (!(width > 0 && height > 0 && width * height <= MAX_PIXELS)) throw new Error('SIZE');
    const target = { data: new Uint8ClampedArray(width * height * 4).fill(255), width, height };
    await new Promise<void>((resolve, reject) => image.display(target, done => done ? resolve() : reject(new Error('DECODE'))));
    scope.postMessage({ width, height, pixels: target.data.buffer }, [target.data.buffer]);
  } catch { scope.postMessage({ failed: true }); }
};
