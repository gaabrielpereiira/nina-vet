// Conversão de vídeo e de gravações no navegador de quem envia. Carregado só
// quando há um vídeo ou uma gravação; o servidor nunca converte nada.
import { BlobSource, BufferTarget, Conversion, ConversionCanceledError, EncodedPacketSink, Input, MP4, Mp4OutputFormat, OggOutputFormat, Output, QTFF, Quality, WEBM,
  type ConversionOptions, type InputAudioTrack, type InputVideoTrack } from 'mediabunny';
import { incomplete, isComplete, MediaError, mediaLimits, type PrepareOptions } from './media-prepare.ts';
import { planVideo, type VideoFacts, type VideoPlan } from './media-plan.ts';

const unreadable = () => new MediaError('Não foi possível abrir este vídeo.');
const cannotConvert = () => new MediaError('Este navegador não consegue converter este vídeo. Use o Chrome ou o Edge atualizado, ou grave no iPhone em Ajustes › Câmera › Formatos › Mais compatível.');

// Os primeiros pacotes bastam: um codificador usa B-frames do começo ao fim.
async function reorders(track: InputVideoTrack) {
  let last = -Infinity, count = 0;
  for await (const packet of new EncodedPacketSink(track).packets(undefined, undefined, { metadataOnly: true })) {
    if (packet.timestamp < last) return true;
    last = packet.timestamp;
    if (++count >= 90) break;
  }
  return false;
}
async function pickAudio(input: Input) {
  const tracks = await input.getAudioTracks();
  const codecs = await Promise.all(tracks.map(track => track.getCodec()));
  // O iPhone grava também uma faixa de áudio espacial que só aparelhos Apple tocam.
  const aac = tracks[codecs.indexOf('aac')];
  const track = aac ?? tracks[codecs.findIndex(codec => codec !== null)];
  if (tracks.length && !track) throw new MediaError('O som deste vídeo está em um formato que não dá para converter.');
  return track ?? null;
}
async function facts(file: Blob, input: Input, video: InputVideoTrack, audio: InputAudioTrack | null): Promise<VideoFacts> {
  const profile = /^avc1\.([0-9a-f]{2})/i.exec(await video.getCodecParameterString() ?? '')?.[1];
  const codec = await video.getCodec();
  return {
    bytes: file.size, seconds: await input.computeDuration(), width: await video.getDisplayWidth(), height: await video.getDisplayHeight(),
    codec, high: profile !== undefined && parseInt(profile, 16) >= 100, reordered: codec === 'avc' && await reorders(video), hdr: await video.hasHighDynamicRange(),
    audio: audio && { codec: await audio.getCodec(), rate: (await audio.computePacketStats(300)).averageBitrate },
  };
}

async function run(input: Input, options: Pick<ConversionOptions, 'video' | 'audio' | 'copy'>, output: Output<Mp4OutputFormat | OggOutputFormat, BufferTarget>, type: string, { signal, progress }: PrepareOptions) {
  signal?.throwIfAborted();
  // Sem `tags`, a localização e os dados da câmera ficariam no arquivo convertido.
  const conversion = await Conversion.init({ input, output, tags: {}, showWarnings: false, ...options });
  if (!conversion.isValid || conversion.discardedTracks.some(item => item.reason !== 'discarded_by_user')) throw cannotConvert();
  conversion.onProgress = value => progress?.(value);
  const cancel = () => void conversion.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try { await conversion.execute(); }
  catch (error) { if (error instanceof ConversionCanceledError) signal?.throwIfAborted(); throw error; }
  finally { signal?.removeEventListener('abort', cancel); }
  if (!output.target.buffer) throw unreadable();
  return new Blob([output.target.buffer], { type });
}
const mp4 = () => new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });

function convert(input: Input, plan: VideoPlan, hdr: boolean, video: InputVideoTrack, audio: InputAudioTrack | null, options: PrepareOptions) {
  const canvas = hdr ? new OffscreenCanvas(plan.width, plan.height) : null;
  const context = canvas?.getContext('2d');
  return run(input, {
    copy: { shiftTolerance: Infinity },
    video: track => track.id !== video.id ? { discard: true } : {
      codec: 'avc', forceTranscode: true, width: plan.width, height: plan.height, fit: 'fill', frameRate: 30, quality: new Quality({ bitrate: plan.rate }), keyFrameInterval: 2, allowTransformationMetadata: false,
      // Passar pela tela traz o HDR do iPhone para cores comuns, em vez de lavadas.
      ...(canvas && context ? { process: sample => { sample.draw(context, 0, 0, plan.width, plan.height); return canvas; }, processedWidth: plan.width, processedHeight: plan.height } : {}),
    },
    audio: track => track.id !== audio?.id ? { discard: true } : plan.copyAudio ? {} : { codec: 'aac', numberOfChannels: 2, sampleRate: 48000, quality: new Quality({ bitrate: 96_000 }), forceTranscode: true },
  }, mp4(), 'video/mp4', options);
}

export async function prepareVideo(file: File, options: PrepareOptions): Promise<Blob> {
  const input = new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });
  try { return await prepare(file, input, options); }
  finally { input.dispose(); }
}
async function prepare(file: File, input: Input, options: PrepareOptions): Promise<Blob> {
  let video: InputVideoTrack | null, audio: InputAudioTrack | null, known: VideoFacts;
  if (!await isComplete(file)) throw incomplete();
  try {
    video = await input.getPrimaryVideoTrack();
    audio = video && await pickAudio(input);
    if (!video) throw unreadable();
    known = await facts(file, input, video, audio);
  } catch (error) { throw error instanceof MediaError ? error : unreadable(); }
  const plan = planVideo(known);
  const chosen = video;
  if (plan.mode === 'copy') {
    // Mesmo vídeo, sem perda: só a embalagem muda e os metadados saem.
    try {
      const blob = await run(input, {
        copy: { mode: 'forced', shiftTolerance: Infinity },
        video: track => track.id === chosen.id ? {} : { discard: true }, audio: track => track.id === audio?.id ? {} : { discard: true },
      }, mp4(), 'video/mp4', { signal: options.signal });
      if (blob.size <= mediaLimits.video) return blob;
    } catch (error) { options.signal?.throwIfAborted(); console.warn('media_copy_failed', (error as Error).name); }
  }
  try {
    const first = plan.mode === 'convert' ? plan : planVideo({ ...known, codec: null });
    const blob = await convert(input, first, known.hdr, chosen, audio, options);
    if (blob.size <= mediaLimits.video) return blob;
    const second = await convert(input, planVideo({ ...known, codec: null }, .8 * mediaLimits.video / blob.size), known.hdr, chosen, audio, options);
    if (second.size <= mediaLimits.video) return second;
  } catch (error) {
    options.signal?.throwIfAborted();
    throw error instanceof MediaError ? error : cannotConvert();
  }
  throw new MediaError('Mesmo reduzido, este vídeo passa do limite de 16 MB do WhatsApp. Corte e tente de novo.');
}

export async function webmToOgg(recording: Blob): Promise<Blob> {
  const input = new Input({ source: new BlobSource(recording), formats: [WEBM] });
  try {
    // O WhatsApp só toca OGG com um canal; gravação estéreo fica para o provedor converter.
    if (await (await input.getPrimaryAudioTrack())?.getNumberOfChannels() !== 1) throw unreadable();
    return await run(input, { copy: { mode: 'forced', shiftTolerance: Infinity } }, new Output({ format: new OggOutputFormat(), target: new BufferTarget() }), 'audio/ogg', {});
  } finally { input.dispose(); }
}
