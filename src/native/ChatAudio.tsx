import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Download, Mic, Music, Pause, Play } from 'lucide-react';
import { audioShape, nextRate, rateLabel, WAVE_BARS, type AudioShape } from './audio-shape';
import { durationLabel } from './media-prepare';

// Só um áudio toca por vez e a velocidade escolhida vale para todos.
let playing: HTMLAudioElement | null = null;
export const stopAudio = () => playing?.pause();
let speed = 1;
const listeners = new Set<() => void>();
const speedStore = { subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; }, read: () => speed,
  set(value: number) { speed = value; if (playing) playing.playbackRate = value; listeners.forEach(listener => listener()); } };
const flat = Array.from({ length: WAVE_BARS }, () => .08);

export function AudioPlayer({ source, id, bytes, load, mime, name, voice, remote = false, download, failed }: {
  source: string; id: string; bytes: number; load: () => Promise<ArrayBuffer>; mime: string; name: string; voice: boolean; remote?: boolean; download?: string; failed?: () => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [shape, setShape] = useState<AudioShape | null | undefined>(undefined);
  const [active, setActive] = useState(false);
  const [time, setTime] = useState(0);
  const [known, setKnown] = useState(0);
  const measuring = useRef(false);
  const rate = useSyncExternalStore(speedStore.subscribe, speedStore.read);
  const loader = useRef(load);
  loader.current = load;

  // As ondas são calculadas quando o áudio aparece na tela.
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    let alive = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void audioShape(id, bytes, () => loader.current()).then(result => { if (alive) setShape(result); });
    }, { rootMargin: '200px' });
    observer.observe(element);
    return () => { alive = false; observer.disconnect(); };
  }, [id, bytes]);
  useEffect(() => { const element = audio.current; return () => { element?.pause(); if (playing === element) playing = null; }; }, []);

  const duration = known || shape?.duration || 0;
  const toggle = () => {
    const element = audio.current;
    if (!element) return;
    if (!element.paused) return element.pause();
    if (playing && playing !== element) playing.pause();
    playing = element;
    element.playbackRate = speed;
    element.play().catch(error => { if ((error as Error).name !== 'AbortError') failed?.(); });
  };
  // Gravações em WebM chegam sem duração. Ir ao fim obriga o navegador a medir.
  const measure = () => {
    const element = audio.current;
    if (!element) return;
    if (Number.isFinite(element.duration)) {
      if (element.duration > 0) setKnown(element.duration);
      if (measuring.current) { measuring.current = false; element.currentTime = 0; }
    } else if (!measuring.current) { measuring.current = true; element.currentTime = 1e7; }
  };
  const seek = (value: number) => { if (audio.current) audio.current.currentTime = value; setTime(value); };
  const progress = duration ? Math.min(1, time / duration) : 0;
  const label = voice ? 'mensagem de voz' : 'áudio';
  const peaks = shape?.peaks ?? flat;
  return <div className={'chat-player' + (active ? ' active' : '')} ref={root} role="group" aria-label={voice ? 'Mensagem de voz' : name}>
    <audio ref={audio} src={source} crossOrigin={remote ? 'use-credentials' : undefined} preload={!remote || mime === 'audio/webm' || shape === null ? 'metadata' : 'none'}
      onLoadedMetadata={measure} onDurationChange={measure} onError={failed} onPlay={() => setActive(true)} onPause={() => setActive(false)}
      onTimeUpdate={event => { if (!measuring.current) setTime(event.currentTarget.currentTime); }}
      onEnded={event => { if (measuring.current) return; setActive(false); event.currentTarget.currentTime = 0; setTime(0); }} />
    <button type="button" className="chat-player-toggle" onClick={toggle} aria-label={(active ? 'Pausar ' : 'Ouvir ') + label}>{active ? <Pause size={19} aria-hidden="true" /> : <Play size={19} aria-hidden="true" />}</button>
    <span className="chat-player-body">
      {!voice && <strong className="chat-player-name">{name}</strong>}
      <span className="chat-wave">
        <span className="chat-wave-bars" aria-hidden="true">{peaks.map((peak, bar) => <i key={bar} className={(bar + .5) / WAVE_BARS <= progress ? 'on' : ''} style={{ height: Math.round(peak * 100) + '%' }} />)}</span>
        <input type="range" min={0} max={duration || 1} step="any" value={Math.min(time, duration || 1)} disabled={!duration} onChange={event => seek(Number(event.target.value))}
          onKeyDown={event => { const jump = event.key === 'ArrowRight' ? 5 : event.key === 'ArrowLeft' ? -5 : 0; if (jump) { event.preventDefault(); event.stopPropagation(); seek(Math.max(0, Math.min(duration, time + jump))); } }}
          aria-label={'Posição do ' + (voice ? 'recado' : 'áudio')} aria-valuetext={`${durationLabel(time)} de ${durationLabel(duration)}`} />
      </span>
      <span className="chat-player-foot"><span className="chat-player-time">{duration ? durationLabel(active || time > 0 ? time : duration) : '–:––'}</span>
        {voice ? <Mic size={13} aria-hidden="true" /> : <Music size={13} aria-hidden="true" />}
        {download && <a href={download} aria-label={'Baixar ' + label} title="Baixar"><Download size={15} aria-hidden="true" /></a>}</span>
    </span>
    <button type="button" className="chat-player-rate" onClick={() => speedStore.set(nextRate(rate))} aria-label={`Velocidade ${rateLabel(rate)}. Trocar`}>{rateLabel(rate)}</button>
  </div>;
}
