declare module 'libheif-js/libheif/libheif.js' {
  interface HeifImage { get_width(): number; get_height(): number; is_primary?(): boolean; display(target: { data: Uint8ClampedArray; width: number; height: number }, done: (data: unknown) => void): void }
  interface Libheif { HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] } }
  export default function createLibheif(): Libheif | Promise<Libheif>;
}
