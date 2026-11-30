import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Camera, Download, FileText, Mic, Pause, Play, Plus, Send, Trash2, Video, X } from 'lucide-react';
import { client } from './client';
import type { MediaAttachment } from './api-client';
import { AudioPlayer, stopAudio } from './ChatAudio';
import { viewable } from './chat-logic';
import { acceptDocuments, acceptMedia, durationLabel, sizeLabel, type MediaKind, type PreparedMedia, type VoiceRecording } from './media-prepare';

const labels: Record<string, string> = { image: 'Imagem', video: 'Vídeo', audio: 'Áudio', document: 'Documento' };

export function TypeIcon({ type }: { type: string | null }) {
  const Icon = type === 'image' ? Camera : type === 'video' ? Video : type === 'audio' ? Mic : type === 'document' ? FileText : null;
  return Icon ? <Icon className="chat-type-icon" size={14} aria-hidden="true" /> : null;
}
function DocumentCard({ name, bytes, href, open }: { name: string; bytes: number; href?: string; open?: () => void }) {
  const suffix = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1].toUpperCase();
  const body = <><span className="chat-doc-icon"><FileText size={22} aria-hidden="true" /></span>
    <span className="chat-doc-copy"><strong>{name}</strong><small>{[suffix, sizeLabel(bytes)].filter(Boolean).join(' · ')}</small></span></>;
  if (open && href) return <span className="chat-doc"><button type="button" className="chat-doc-open" onClick={open}>{body}<span className="sr-only">Abrir</span></button>
    <a className="chat-doc-save" href={href} aria-label={'Baixar ' + name} title="Baixar"><Download size={18} aria-hidden="true" /></a></span>;
  return href ? <a className="chat-doc" href={href}>{body}<Download size={18} aria-hidden="true" /><span className="sr-only">Baixar</span></a> : <span className="chat-doc">{body}</span>;
}
export async function fileBytes(id: string, signal?: AbortSignal) {
  const response = await fetch(client.fileUrl(id), { credentials: 'include', signal });
  if (!response.ok) throw new Error('FILE_' + response.status);
  return response.arrayBuffer();
}
export function ChatAttachment({ file, loaded, open }: { file: MediaAttachment; loaded: () => void; open: (id: string) => void }) {
  const [failed, setFailed] = useState(false);
  const url = client.fileUrl(file.id), download = client.fileUrl(file.id, true);
  const name = file.filename || labels[file.type] || 'Arquivo';
  const kind = viewable(file);
  if (!failed && kind === 'image' && file.type === 'image') return file.is_sticker ?
    <span className="chat-photo sticker"><img src={url} alt="Figurinha" crossOrigin="use-credentials" onLoad={loaded} onError={() => setFailed(true)} /></span> :
    <button type="button" className="chat-photo" onClick={() => open(file.id)} aria-label="Abrir foto"><img src={url} alt="" crossOrigin="use-credentials" onLoad={loaded} onError={() => setFailed(true)} /></button>;
  // O `#t` faz o iPhone mostrar o primeiro quadro em vez de uma tela preta.
  if (!failed && kind === 'video' && file.type === 'video') return <button type="button" className="chat-video" onClick={() => { stopAudio(); open(file.id); }} aria-label="Abrir vídeo">
    <video muted playsInline preload="metadata" src={url + '#t=0.1'} crossOrigin="use-credentials" onLoadedMetadata={loaded} onError={() => setFailed(true)} tabIndex={-1} aria-hidden="true" />
    <span className="chat-video-play"><Play size={26} aria-hidden="true" /></span></button>;
  if (!failed && file.type === 'audio' && file.mime.startsWith('audio/')) return <AudioPlayer source={url} id={file.id} bytes={file.bytes} load={() => fileBytes(file.id)} mime={file.mime} name={name} voice={file.voice} remote
    download={download} failed={() => setFailed(true)} />;
  return <DocumentCard name={name} bytes={file.bytes} href={download} open={kind && !failed && !file.is_sticker ? () => open(file.id) : undefined} />;
}
export function LocalMedia({ media, large = false, loaded }: { media: PreparedMedia; large?: boolean; loaded?: () => void }) {
  if (media.kind === 'image') return <span className="chat-photo"><img src={media.url} alt={large ? 'Prévia da imagem' : 'Imagem em envio'} onLoad={loaded} /></span>;
  if (media.kind === 'video') return <video className="chat-video-local" controls playsInline preload="metadata" src={media.url + '#t=0.1'} onLoadedMetadata={loaded} aria-label="Prévia do vídeo" />;
  if (media.kind === 'audio') return <AudioPlayer source={media.url} id={media.url} bytes={media.blob.size} load={() => media.blob.arrayBuffer()} mime={media.blob.type} name={media.name} voice={media.voice} />;
  return <DocumentCard name={media.name} bytes={media.blob.size} />;
}

export interface Preparation { kind: MediaKind; progress: number | null; left: number }
export function PreparingBar({ state, cancel }: { state: Preparation; cancel: () => void }) {
  const percent = state.progress === null ? null : Math.round(state.progress * 100);
  const label = (state.kind === 'video' ? 'Preparando vídeo' : 'Preparando arquivo') + (state.left ? ` (mais ${state.left} depois)` : '');
  return <div className="chat-preparing" role="status"><span className="chat-preparing-copy"><span>{label}{percent !== null ? ` · ${percent}%` : '…'}</span>
    <progress max={100} value={percent ?? undefined} aria-label={label} /></span>
    <button type="button" onClick={cancel}>Cancelar</button></div>;
}

export function MediaPreview({ items, name, busy, preparing, cancelPreparing, problem, add, remove, close, send }: { items: PreparedMedia[]; name: string; busy: boolean;
  preparing: Preparation | null; cancelPreparing: () => void; problem: string | null; add: (files: File[]) => void; remove: (index: number) => void; close: () => void; send: (caption: string) => void }) {
  const [index, setIndex] = useState(0);
  const [caption, setCaption] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const current = items[Math.min(index, items.length - 1)];
  const captioned = items.some(item => item.kind !== 'audio');
  useEffect(() => { (field.current ?? root.current)?.focus(); }, []);
  const keys = (event: KeyboardEvent) => {
    if (event.key === 'Escape') { event.stopPropagation(); close(); return; }
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.target !== field.current || window.matchMedia('(pointer: coarse)').matches) return;
    event.preventDefault();
    if (!busy) send(caption.trim());
  };
  return <div className="chat-media" role="dialog" aria-modal="true" aria-label={'Enviar para ' + name} ref={root} tabIndex={-1} onKeyDown={keys}>
    <header><button type="button" className="chat-icon" onClick={close} aria-label="Cancelar envio"><X size={22} aria-hidden="true" /></button><strong>Enviar para {name}</strong></header>
    <div className="chat-media-stage"><LocalMedia key={current.url} media={current} large /></div>
    <div className="chat-media-strip">{items.map((item, position) => <span key={item.url} className={'chat-media-thumb' + (item === current ? ' current' : '')}>
      <button type="button" onClick={() => setIndex(position)} aria-label={`Ver arquivo ${position + 1}`} aria-current={item === current}>{item.kind === 'image' ? <img src={item.url} alt="" /> : <TypeIcon type={item.kind} />}</button>
      {items.length > 1 && <button type="button" className="chat-media-remove" onClick={() => { remove(position); setIndex(value => Math.max(0, value > position ? value - 1 : value)); }} aria-label={`Remover arquivo ${position + 1}`}><X size={12} aria-hidden="true" /></button>}</span>)}
      <button type="button" className="chat-media-thumb add" onClick={() => picker.current?.click()} aria-label="Adicionar arquivos"><Plus size={20} aria-hidden="true" /></button>
      <input ref={picker} type="file" multiple hidden accept={acceptMedia + ',' + acceptDocuments} onChange={event => { add([...event.target.files ?? []]); event.target.value = ''; }} /></div>
    {problem && <p className="chat-media-problem" role="alert">{problem}</p>}
    {preparing && <PreparingBar state={preparing} cancel={cancelPreparing} />}
    <div className="chat-composer-row">{captioned ? <><label className="sr-only" htmlFor="chat-caption">Legenda</label>
      <textarea id="chat-caption" ref={field} rows={1} maxLength={1024} placeholder={items.length > 1 ? 'Legenda do primeiro arquivo' : 'Adicione uma legenda'} value={caption} onChange={event => setCaption(event.target.value)} /></> : <span className="chat-media-spacer" />}
      <button type="button" className="chat-send" disabled={busy} onClick={() => send(caption.trim())} aria-label={items.length > 1 ? `Enviar ${items.length} arquivos` : 'Enviar arquivo'}><Send size={19} aria-hidden="true" /></button></div>
  </div>;
}

export const MAX_VOICE_SECONDS = 600;
export function VoiceBar({ recording, busy, cancel, finish, fail }: { recording: VoiceRecording; busy: boolean; cancel: () => void; finish: () => void; fail: (message: string) => void }) {
  const [seconds, setSeconds] = useState(0);
  const [paused, setPaused] = useState(false);
  const [preview, setPreview] = useState<PreparedMedia | null>(null);
  const full = seconds >= MAX_VOICE_SECONDS;
  const url = preview?.url;
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const pause = async () => {
    setPaused(true);
    try { const media = await recording.pause(); if (alive.current) setPreview(media); else URL.revokeObjectURL(media.url); }
    catch { if (alive.current) fail('Não deu para montar a prévia, mas a gravação continua aqui.'); }
  };
  const hold = useRef(pause);
  hold.current = pause;
  useEffect(() => {
    if (paused) return;
    // No limite, a gravação para e espera: nada é enviado sem a pessoa pedir.
    const timer = setInterval(() => { const elapsed = recording.seconds(); setSeconds(elapsed); if (elapsed >= MAX_VOICE_SECONDS) void hold.current(); }, 200);
    return () => clearInterval(timer);
  }, [recording, paused]);
  const resume = () => { stopAudio(); setPreview(null); setPaused(false); recording.resume(); };
  return <div className="chat-composer-row chat-voice" role="group" aria-label="Gravação de voz">
    <button type="button" className="chat-icon danger" onClick={cancel} disabled={busy} aria-label="Descartar gravação"><Trash2 size={20} aria-hidden="true" /></button>
    {paused ? <>{preview ? <AudioPlayer key={preview.url} source={preview.url} id={preview.url} bytes={preview.blob.size} load={() => preview.blob.arrayBuffer()} mime={preview.blob.type} name="Prévia" voice /> :
      <span className="chat-voice-hint">Pausada em {durationLabel(seconds)}</span>}
      <button type="button" className="chat-icon danger" onClick={resume} disabled={busy || full} aria-label="Continuar gravando" title={full ? 'Limite de 10 minutos' : 'Continuar gravando'}><Mic size={20} aria-hidden="true" /></button></> :
      <><span className="chat-voice-dot" aria-hidden="true" /><span className="chat-voice-time" role="timer">{durationLabel(seconds)}</span><span className="chat-voice-hint">Gravando…</span>
        <button type="button" className="chat-icon" onClick={() => void pause()} disabled={busy} aria-label="Pausar e ouvir"><Pause size={20} aria-hidden="true" /></button></>}
    <button type="button" className="chat-send" onClick={() => { stopAudio(); finish(); }} disabled={busy} aria-label="Enviar gravação"><Send size={19} aria-hidden="true" /></button></div>;
}
export type { MediaKind };
