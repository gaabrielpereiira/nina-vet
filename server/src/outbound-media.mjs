// Decides what an uploaded file really is from its bytes. The browser's MIME type
// is never trusted and the name only matters for formats without a signature.
import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';

const MB = 1024 * 1024;
const limits = { image: 5 * MB, video: 16 * MB, audio: 16 * MB, document: 20 * MB };
export const MAX_UPLOAD_BYTES = 20 * MB;
const labels = { image: 'A imagem pode', video: 'O vídeo pode', audio: 'O áudio pode', document: 'O documento pode' };
const unsupported = message => new ApiError(415, 'MEDIA_UNSUPPORTED', message ?? 'Este tipo de arquivo não pode ser enviado pelo WhatsApp.');
const office = {
  docx: ['word/', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  xlsx: ['xl/', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  pptx: ['ppt/', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
};
const legacyOffice = { doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint' };
const starts = (bytes, ...values) => values.every((value, i) => bytes[i] === value);
const ascii = (bytes, from, to) => bytes.toString('latin1', from, to);

// Sample entry of every track: moov > trak > mdia > minf > stbl > stsd.
function sampleEntries(bytes, start = 0, end = bytes.length, found = [], depth = 0) {
  for (let at = start; at + 8 <= end;) {
    let size = bytes.readUInt32BE(at), head = 8;
    const type = ascii(bytes, at + 4, at + 8);
    if (size === 1 && at + 16 <= end) { size = Number(bytes.readBigUInt64BE(at + 8)); head = 16; }
    else if (size === 0) size = end - at;
    if (size < head || at + size > end) break;
    if (depth < 5 && ['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(type)) sampleEntries(bytes, at + head, at + size, found, depth + 1);
    else if (type === 'stsd' && size >= head + 16) found.push(ascii(bytes, at + head + 12, at + head + 16));
    at += size;
  }
  return found;
}
// WhatsApp only plays H.264. The browser converts; this stops old tabs and direct calls.
const unplayable = ['hvc1', 'hev1', 'dvh1', 'dvhe', 'av01', 'vp08', 'vp09', 'ap4h', 'apch', 'apcn', 'apcs', 'mjpa', 'mjpb'];
function plainText(bytes) {
  if (bytes.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}
function detect(bytes, extension, voice) {
  if (starts(bytes, 0xff, 0xd8, 0xff)) return ['image', 'image/jpeg', 'jpg'];
  if (starts(bytes, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return ['image', 'image/png', 'png'];
  if (ascii(bytes, 0, 5) === '%PDF-') return ['document', 'application/pdf', 'pdf'];
  if (ascii(bytes, 0, 4) === 'OggS' && bytes.subarray(0, 128).includes('OpusHead')) return ['audio', 'audio/ogg', 'ogg'];
  if (ascii(bytes, 0, 5) === '#!AMR') return ['audio', 'audio/amr', 'amr'];
  if (ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (voice || brand === 'M4A ' || brand === 'M4B ') return ['audio', 'audio/mp4', 'm4a'];
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif'].includes(brand)) throw unsupported('Esta foto precisa ser convertida. Recarregue a página e envie de novo.');
    if (brand === 'qt  ' || sampleEntries(bytes).some(entry => unplayable.includes(entry))) throw unsupported('Este vídeo precisa ser convertido. Recarregue a página e envie de novo.');
    if (brand.startsWith('3g')) return ['video', 'video/3gpp', '3gp'];
    return ['video', 'video/mp4', 'mp4'];
  }
  // Browser recordings only; the provider converts them to a WhatsApp voice note.
  if (voice && starts(bytes, 0x1a, 0x45, 0xdf, 0xa3)) return ['audio', 'audio/webm', 'webm'];
  if (extension === 'aac' && bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) return ['audio', 'audio/aac', 'aac'];
  if (extension === 'mp3' && (ascii(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0))) return ['audio', 'audio/mpeg', 'mp3'];
  if (Object.hasOwn(office, extension) && starts(bytes, 0x50, 0x4b, 0x03, 0x04)) {
    const [folder, mime] = office[extension];
    if (bytes.includes('[Content_Types].xml') && bytes.includes(folder) && !bytes.includes('vbaProject.bin')) return ['document', mime, extension];
  }
  if (Object.hasOwn(legacyOffice, extension) && starts(bytes, 0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)) return ['document', legacyOffice[extension], extension];
  if (extension === 'txt' && plainText(bytes)) return ['document', 'text/plain', 'txt'];
  if (['RIFF', 'GIF8'].includes(ascii(bytes, 0, 4))) throw unsupported('Envie a imagem em JPG ou PNG, ou o áudio em MP3.');
  throw unsupported();
}

export function inspectUpload(bytes, originalName, voice) {
  if (!bytes.length) throw unsupported('O arquivo está vazio.');
  const raw = String(originalName ?? '').normalize('NFC');
  const extension = /\.([A-Za-z0-9]{1,5})$/.exec(raw)?.[1].toLowerCase() ?? '';
  const [kind, mime, suffix] = detect(bytes, extension, voice);
  if (voice && kind !== 'audio') throw unsupported();
  if (bytes.length > limits[kind]) throw new ApiError(413, 'MEDIA_TOO_LARGE', `${labels[kind]} ter até ${limits[kind] / MB} MB.`);
  const base = raw.replace(/\.[A-Za-z0-9]{1,5}$/, '').replace(/[\x00-\x1f\x7f\\/:*?"<>|‎‏‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  const generic = { image: 'imagem', video: 'video', audio: 'audio', document: 'documento' }[kind];
  // Only documents keep their name; camera and recorder names never leave the clinic.
  const name = (kind === 'document' && base.replaceAll('.', '') ? base : generic) + '.' + suffix;
  return { kind, mime, name, voice: voice === true, sha256: createHash('sha256').update(bytes).digest('hex') };
}
export const mediaFingerprint = (file, caption) => createHash('sha256')
  .update(['media', file.kind, file.mime, file.name, file.sha256, file.voice ? 'voice' : 'file', caption].join('\n')).digest('hex');
