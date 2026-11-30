import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clampView, restView, viewable, viewerItems, zoomView } from '../src/native/chat-logic.ts';
import { audioShape, createStopwatch, nextRate, peaksOf, rateLabel, WAVE_BARS } from '../src/native/audio-shape.ts';
import { isComplete, isHeic, MediaError, mediaLimits } from '../src/native/media-prepare.ts';
import { fitVideo, planVideo } from '../src/native/media-plan.ts';

const file = (id, mime, extra = {}) => ({ id, position: 0, type: mime.split('/')[0], is_sticker: false, voice: false, mime, bytes: 10, filename: null, ...extra });
const message = (id, attachments, extra = {}) => ({ id, conversation_id: 'c', type: 'image', from_type: 'user', content: null, status: 'sent', sent_at: '2026-11-24T10:00:00Z', created_at: '', attachments, ...extra });

test('viewer: photos, videos and PDFs in reading order; stickers, audio and Office files never open', () => {
  const list = [message('3', [file('c', 'application/pdf', { type: 'document' }), file('d', 'video/mp4')], { content: 'Segue', from_type: 'human' }),
    message('2', [file('s', 'image/webp', { is_sticker: true }), file('a', 'audio/ogg'), file('x', 'application/msword')]), message('1', [file('b', 'image/jpeg')]), message('0')];
  const items = viewerItems(list, item => item.from_type);
  assert.deepEqual(items.map(item => [item.file.id, item.kind, item.author, item.caption]), [['b', 'image', 'user', ''], ['c', 'pdf', 'human', 'Segue'], ['d', 'video', 'human', 'Segue']]);
  for (const mime of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'constructor', '__proto__', '']) assert.equal(viewable(file('z', mime)), null, mime);
});

test('viewer: zoom keeps the point under the cursor, respects limits and never loses the photo', () => {
  const stage = { width: 800, height: 600 }, photo = { width: 400, height: 600 };
  const point = { x: 100, y: -50 }, zoomed = zoomView(restView, 3, point, stage, photo);
  assert.equal(zoomed.scale, 3);
  // The point that was under the cursor is still there.
  assert.ok(Math.abs((point.x - zoomed.x) / zoomed.scale - point.x) < 1e-9 && Math.abs((point.y - zoomed.y) / zoomed.scale - point.y) < 1e-9);
  assert.equal(zoomView(zoomed, 100, point, stage, photo).scale, 6);
  assert.deepEqual(zoomView(zoomed, .01, point, stage, photo), restView);
  assert.deepEqual(clampView({ scale: 2, x: 9999, y: -9999 }, stage, photo), { scale: 2, x: 0, y: -300 });
  assert.deepEqual(clampView({ scale: 1, x: 50, y: 50 }, stage, photo), restView);
});

test('audio: waves follow the sound, silence stays flat and pauses do not count as recording', () => {
  const rate = 8000, samples = new Float32Array(rate * 2);
  for (let i = rate; i < samples.length; i++) samples[i] = Math.sin(i / 5) * .6;
  const peaks = peaksOf(samples);
  assert.equal(peaks.length, WAVE_BARS);
  assert.ok(peaks.slice(0, 20).every(level => level === .08) && peaks.slice(22).every(level => level > .9 && level <= 1));
  assert.ok(peaksOf(new Float32Array(500)).every(level => level === .08));
  assert.ok(peaksOf(new Float32Array(0)).every(level => level === .08));
  assert.equal(peaksOf(new Float32Array([.5, -.5])).length, WAVE_BARS);
  assert.deepEqual([nextRate(1), nextRate(1.5), nextRate(2), nextRate(7)], [1.5, 2, 1, 1]);
  assert.equal(rateLabel(1.5), '1,5×');
  let now = 0;
  const watch = createStopwatch(() => now);
  watch.start(); now = 3000; watch.stop(); now = 60000; assert.equal(watch.seconds(), 3);
  watch.start(); watch.start(); now = 62000; assert.equal(watch.seconds(), 5);
  watch.stop(); watch.stop(); now = 99000; assert.equal(watch.seconds(), 5);
});

test('audio: files are analysed one at a time, once, and a network failure can be retried', async () => {
  let running = 0, most = 0;
  globalThis.OfflineAudioContext = class { async decodeAudioData(bytes) {
    running++; most = Math.max(most, running); await new Promise(resolve => setTimeout(resolve, 5)); running--;
    if (bytes.byteLength === 1) throw new Error('format');
    return { duration: bytes.byteLength, getChannelData: () => new Float32Array([.1, .9]) };
  } };
  try {
    let loads = 0, broken = true;
    const load = size => async () => { loads++; return new ArrayBuffer(size); };
    const shapes = await Promise.all([audioShape('a', 5, load(5)), audioShape('b', 6, load(6)), audioShape('a', 5, load(5)), audioShape('x', 1, load(1))]);
    assert.deepEqual(shapes.map(shape => shape?.duration ?? null), [5, 6, 5, null]);
    assert.deepEqual([most, loads], [1, 3]);
    assert.equal(await audioShape('big', 50 * 1048576, load(9)), null);
    assert.equal(loads, 3);
    const flaky = async () => { if (broken) throw new Error('offline'); return new ArrayBuffer(8); };
    assert.equal(await audioShape('n', 8, flaky), null);
    broken = false;
    assert.equal((await audioShape('n', 8, flaky)).duration, 8);
  } finally { delete globalThis.OfflineAudioContext; }
});

test('iPhone files: HEIC is recognised by content and interrupted copies are refused', async () => {
  const header = brand => new Uint8Array([0, 0, 0, 24, ...Buffer.from('ftyp' + brand)]);
  for (const brand of ['heic', 'heix', 'hevc', 'mif1', 'msf1']) assert.ok(isHeic(header(brand)), brand);
  for (const brand of ['isom', 'qt  ', 'avif']) assert.ok(!isHeic(header(brand)), brand);
  assert.ok(!isHeic(new Uint8Array(0)) && !isHeic(Buffer.from('heicheicheic')));
  const box = (type, size, large) => { const bytes = Buffer.alloc(large ? 16 + size : 8 + size); bytes.write(type, 4, 'latin1'); if (large) { bytes.writeUInt32BE(1, 0); bytes.writeBigUInt64BE(BigInt(16 + size), 8); } else bytes.writeUInt32BE(8 + size, 0); return bytes; };
  const whole = Buffer.concat([box('ftyp', 16), box('meta', 40), box('mdat', 500, true)]);
  assert.equal(await isComplete(new Blob([whole])), true);
  assert.equal(await isComplete(new Blob([whole.subarray(0, 300)])), false);
  assert.equal(await isComplete(new Blob([whole.subarray(0, whole.length - 1)])), false);
  // Trailing padding and "until the end" boxes are valid; a tiny size must not loop.
  assert.equal(await isComplete(new Blob([whole, Buffer.alloc(3)])), true);
  assert.equal(await isComplete(new Blob([box('ftyp', 16), Buffer.from([0, 0, 0, 0, ...Buffer.from('mdat'), 1, 2, 3])])), true);
  assert.equal(await isComplete(new Blob([box('ftyp', 16), Buffer.from([0, 0, 0, 2, ...Buffer.from('xxxx'), 1, 2, 3])])), true);
});

test('video: only what WhatsApp already plays is kept; the rest fits 16 MB or is refused before converting', () => {
  const base = { bytes: 4e6, seconds: 20, width: 1920, height: 1080, codec: 'avc', high: false, reordered: false, hdr: false, audio: { codec: 'aac', rate: 128000 } };
  const plan = change => planVideo({ ...base, ...change });
  for (const same of [{}, { high: true }, { reordered: true }, { audio: null }]) assert.equal(plan(same).mode, 'copy');
  for (const change of [{ codec: 'hevc' }, { codec: null }, { hdr: true }, { high: true, reordered: true }, { bytes: 17 * 1048576 }, { audio: { codec: 'pcm-s16', rate: 1536000 } }]) assert.equal(plan(change).mode, 'convert');
  assert.deepEqual([plan({ codec: 'hevc' }).width, plan({ codec: 'hevc' }).height], [1280, 720]);
  assert.deepEqual(fitVideo(1080, 1920, 1280), { width: 720, height: 1280 });
  assert.deepEqual(fitVideo(639, 359, 1280), { width: 640, height: 360 });
  assert.equal(plan({ codec: 'hevc', audio: { codec: 'opus', rate: 64000 } }).copyAudio, false);
  for (const seconds of [1, 30, 60, 90, 150, 240, 290]) {
    const { rate, width, height, copyAudio } = plan({ codec: 'hevc', seconds });
    assert.ok(copyAudio && width % 2 === 0 && height % 2 === 0 && Number.isInteger(rate) && rate <= 2_500_000);
    assert.ok((rate + base.audio.rate) * seconds / 8 <= mediaLimits.video * .91, String(seconds));
  }
  assert.ok(plan({ codec: 'hevc', seconds: 250 }).width < plan({ codec: 'hevc', seconds: 60 }).width);
  assert.ok(planVideo({ ...base, codec: 'hevc', seconds: 90 }, .7).rate < plan({ codec: 'hevc', seconds: 90 }).rate);
  // The message promises 4 minutes even with the heaviest audio that is copied.
  assert.equal(plan({ codec: 'hevc', seconds: 240, audio: { codec: 'aac', rate: 200000 } }).mode, 'convert');
  for (const change of [{ codec: 'hevc', seconds: 900 }, { seconds: 0 }, { seconds: NaN }, { seconds: Infinity, codec: 'hevc' }, { width: 0 }]) assert.throws(() => plan(change), MediaError);
});

test('voice: a Chrome recording becomes a mono OGG with its duration; stereo is left for the provider', async () => {
  const { BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, Input, OGG, Output, WebMOutputFormat } = await import('mediabunny');
  const { webmToOgg } = await import('../src/native/media-video.ts');
  const record = async channels => {
    const output = new Output({ format: new WebMOutputFormat(), target: new BufferTarget() }), source = new EncodedAudioPacketSource('opus');
    const description = new Uint8Array([...Buffer.from('OpusHead'), 1, channels, 56, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]);
    output.addAudioTrack(source);
    await output.start();
    for (let i = 0; i < 100; i++) await source.add(new EncodedPacket(new Uint8Array([0xfc, 1, 2, i]), 'key', i * .02, .02), { decoderConfig: { codec: 'opus', numberOfChannels: channels, sampleRate: 48000, description } });
    await output.finalize();
    return new Blob([output.target.buffer], { type: 'audio/webm' });
  };
  const ogg = await webmToOgg(await record(1));
  const bytes = Buffer.from(await ogg.arrayBuffer());
  assert.equal(ogg.type, 'audio/ogg');
  assert.ok(bytes.subarray(0, 4).toString() === 'OggS' && bytes.subarray(0, 128).includes('OpusHead'));
  const input = new Input({ source: new BlobSource(ogg), formats: [OGG] });
  const track = await input.getPrimaryAudioTrack();
  assert.deepEqual([await track.getCodec(), await track.getNumberOfChannels()], ['opus', 1]);
  assert.ok(Math.abs(await input.computeDuration() - 2) < .1);
  await assert.rejects(webmToOgg(await record(2)), MediaError);
  await assert.rejects(webmToOgg(new Blob([new Uint8Array(400)])));
  const { inspectUpload } = await import('../server/src/outbound-media.mjs');
  assert.deepEqual([inspectUpload(bytes, 'gravacao.ogg', true).mime, inspectUpload(bytes, 'gravacao.ogg', true).voice], ['audio/ogg', true]);
});

test('video: a compatible clip is kept frame by frame and loses the metadata that could reveal a place', async () => {
  const { ALL_FORMATS, BlobSource, BufferTarget, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource, Input, MovOutputFormat, Output } = await import('mediabunny');
  const { prepareVideo } = await import('../src/native/media-video.ts');
  const film = async (profile, order) => {
    const output = new Output({ format: new MovOutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() }), source = new EncodedVideoPacketSource('avc');
    output.addVideoTrack(source, { rotation: 90 });
    output.setMetadataTags({ title: 'SEGREDO-TITULO', comment: 'GPS -30.1234-051.4321', artist: 'SEGREDO-CAMERA' });
    await output.start();
    const sps = [0x67, profile, 0, 0x1f, 0xac, 0xd9, 0x40, 0x50, 0x05, 0xbb], pps = [0x68, 0xeb, 0xe3, 0xcb];
    const description = new Uint8Array([1, profile, 0, 0x1f, 0xff, 0xe1, 0, sps.length, ...sps, 1, 0, pps.length, ...pps]);
    const decoderConfig = { codec: `avc1.${profile.toString(16)}001f`, codedWidth: 640, codedHeight: 360, description };
    for (const [index, at] of order.entries()) await source.add(new EncodedPacket(new Uint8Array([0, 0, 0, 3, index ? 0x41 : 0x65, 0x9a, index]), index ? 'delta' : 'key', at / 30, 1 / 30), { decoderConfig });
    await output.finalize();
    return new File([output.target.buffer], 'IMG_0001.MOV', { type: 'video/quicktime' });
  };
  const steady = Array.from({ length: 30 }, (_, index) => index);
  const original = await film(0x42, steady);
  assert.ok(Buffer.from(await original.arrayBuffer()).includes('SEGREDO-TITULO'));
  const result = await prepareVideo(original, {});
  const bytes = Buffer.from(await result.arrayBuffer());
  assert.equal(result.type, 'video/mp4');
  assert.equal(bytes.toString('latin1', 4, 8), 'ftyp');
  assert.notEqual(bytes.toString('latin1', 8, 12), 'qt  ');
  for (const secret of ['SEGREDO', '-30.1234', 'GPS']) assert.ok(!bytes.includes(secret), secret);
  const input = new Input({ source: new BlobSource(result), formats: ALL_FORMATS }), track = await input.getPrimaryVideoTrack();
  let frames = 0;
  for await (const packet of new EncodedPacketSink(track).packets()) { assert.equal(packet.data[6], frames); frames++; }
  assert.deepEqual([frames, await track.getRotation(), await track.getDisplayWidth(), await track.getDisplayHeight()], [30, 90, 360, 640]);
  // Node has no video encoder: reaching the conversion proves the clip was not kept as is.
  await assert.rejects(prepareVideo(await film(0x64, [0, 2, 1, 4, 3, 6, 5, 8, 7]), {}), /converter/);
  assert.equal((await prepareVideo(await film(0x64, steady), {})).type, 'video/mp4');
  const whole = await original.arrayBuffer();
  await assert.rejects(prepareVideo(new File([whole.slice(0, whole.byteLength - 40)], 'a.mov'), {}), /incompleto/);
  await assert.rejects(prepareVideo(new File([new Uint8Array(900)], 'a.mov'), {}), /abrir/);
  await assert.rejects(prepareVideo(original, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});

test('publication: conversions and the PDF reader need no eval, WebAssembly or third-party origin', () => {
  const headers = readFileSync(new URL('../deploy/security-headers.conf', import.meta.url), 'utf8');
  const policy = /Content-Security-Policy "([^"]+)"/.exec(headers)[1];
  const rule = name => policy.split(';').map(part => part.trim()).find(part => part.startsWith(name + ' '))?.slice(name.length + 1);
  assert.equal(rule('script-src'), "'self'");
  assert.equal(rule('style-src'), "'self'");
  assert.equal(rule('object-src'), "'none'");
  assert.equal(rule('connect-src'), "'self' https://api.nina.sharkassessoria.tech");
  assert.ok(!/unsafe|\*|worker-src|frame-src/.test(policy));
  const { dependencies } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const name of ['pdfjs-dist', 'mediabunny', 'libheif-js']) assert.match(dependencies[name], /^\d+\.\d+\.\d+$/, name);
});
