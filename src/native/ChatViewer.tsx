import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ChevronLeft, ChevronRight, Download, X, ZoomIn, ZoomOut } from 'lucide-react';
import { client } from './client';
import { stopAudio } from './ChatAudio';
import { clampView, restView, zoomView, type View, type ViewerItem } from './chat-logic';
import { dateLabel, Loading } from './ui';

const PdfView = lazy(() => import('./PdfView'));
const STEP = 1.5;

function Unavailable({ text, id }: { text: string; id: string }) {
  return <div className="viewer-fail" role="alert"><p>{text}</p><a className="button primary" href={client.fileUrl(id, true)}><Download size={16} aria-hidden="true" /> Baixar arquivo</a></div>;
}

function ImageStage({ item, command, zoomed, step }: { item: ViewerItem; command: { factor: number; turn: number }; zoomed: (value: boolean) => void; step: (by: number) => void }) {
  const [view, setView] = useState<View>(restView);
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [smooth, setSmooth] = useState(true);
  const stage = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const size = useCallback(() => ({ stage: { width: stage.current?.clientWidth ?? 1, height: stage.current?.clientHeight ?? 1 },
    content: { width: image.current?.offsetWidth ?? 1, height: image.current?.offsetHeight ?? 1 } }), []);
  const point = useCallback((x: number, y: number) => {
    const box = stage.current!.getBoundingClientRect();
    return { x: x - box.left - box.width / 2, y: y - box.top - box.height / 2 };
  }, []);
  const zoom = useCallback((factor: number, at = { x: 0, y: 0 }) => setView(previous => { const { stage, content } = size(); return zoomView(previous, factor, at, stage, content); }), [size]);
  useEffect(() => { zoomed(view.scale > 1); }, [view.scale, zoomed]);
  useEffect(() => { if (command.turn) { setSmooth(true); if (command.factor) zoom(command.factor); else setView(restView); } }, [command, zoom]);
  // O React registra a roda como passiva e deixaria a página rolar junto.
  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => { event.preventDefault(); setSmooth(false); zoom(Math.exp(-Math.max(-60, Math.min(60, event.deltaY)) * .006), point(event.clientX, event.clientY)); };
    element.addEventListener('wheel', wheel, { passive: false });
    const resized = new ResizeObserver(() => setView(previous => { const { stage, content } = size(); return clampView(previous, stage, content); }));
    resized.observe(element);
    return () => { element.removeEventListener('wheel', wheel); resized.disconnect(); };
  }, [zoom, point, size]);

  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    setSmooth(false);
    gesture.current = pointers.current.size === 1 ? { x: event.clientX, y: event.clientY, moved: false } : null;
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const before = pointers.current.get(event.pointerId);
    if (!before) return;
    const now = { x: event.clientX, y: event.clientY };
    const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
    pointers.current.set(event.pointerId, now);
    if (other) {
      const spread = (a: { x: number; y: number }) => Math.hypot(a.x - other.x, a.y - other.y);
      const factor = spread(now) / Math.max(1, spread(before));
      zoom(factor, point((now.x + other.x) / 2, (now.y + other.y) / 2));
      return;
    }
    if (gesture.current && Math.hypot(now.x - gesture.current.x, now.y - gesture.current.y) > 6) gesture.current.moved = true;
    setView(previous => { const { stage, content } = size(); return previous.scale > 1 ? clampView({ ...previous, x: previous.x + now.x - before.x, y: previous.y + now.y - before.y }, stage, content) : previous; });
  };
  const up = (event: PointerEvent<HTMLDivElement>) => {
    const start = gesture.current;
    pointers.current.delete(event.pointerId);
    gesture.current = null;
    if (!start || event.type === 'pointercancel' || event.pointerType === 'mouse' || view.scale > 1) return;
    const across = event.clientX - start.x, along = Math.abs(event.clientY - start.y);
    if (Math.abs(across) > 60 && along < 70) step(across < 0 ? 1 : -1);
  };
  return <div className={'viewer-stage image' + (view.scale > 1 ? ' zoomed' : '')} ref={stage} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
    onDoubleClick={event => { setSmooth(true); if (view.scale > 1) setView(restView); else zoom(2.5, point(event.clientX, event.clientY)); }}>
    {state === 'failed' ? <Unavailable text="Não foi possível abrir esta foto aqui." id={item.file.id} /> : <>
      {state === 'loading' && <Loading>Abrindo foto…</Loading>}
      <img ref={image} className={state === 'loading' ? 'pending' : ''} src={client.fileUrl(item.file.id)} crossOrigin="use-credentials" alt={'Foto enviada por ' + item.author} draggable={false}
        style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})`, transition: smooth ? 'transform .18s ease-out' : 'none' }}
        onLoad={() => setState('ready')} onError={() => setState('failed')} /></>}
  </div>;
}
function VideoStage({ item }: { item: ViewerItem }) {
  const [failed, setFailed] = useState(false);
  return <div className="viewer-stage">{failed ? <Unavailable text="Não foi possível abrir este vídeo aqui." id={item.file.id} /> :
    <video controls autoPlay playsInline src={client.fileUrl(item.file.id)} crossOrigin="use-credentials" onError={() => setFailed(true)} aria-label={'Vídeo enviado por ' + item.author} />}</div>;
}

// Usa <dialog> para prender o foco e deixar o restante da tela inerte.
export function ChatViewer({ items, index, go, close }: { items: ViewerItem[]; index: number; go: (id: string) => void; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [zoomed, setZoomed] = useState(false);
  const [command, setCommand] = useState({ factor: 0, turn: 0 });
  const item = items[index];
  const step = useCallback((by: number) => { const next = items[index + by]; if (next) go(next.file.id); }, [items, index, go]);
  useLayoutEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement as HTMLElement | null;
    stopAudio();
    if (element && !element.open) element.showModal();
    return () => { element?.close(); if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  useEffect(() => { setZoomed(false); setCommand({ factor: 0, turn: 0 }); }, [item.file.id]);
  const zoom = (factor: number) => setCommand(previous => ({ factor, turn: previous.turn + 1 }));
  const zoomable = item.kind !== 'video';
  const keys = (event: KeyboardEvent) => {
    if (event.target instanceof HTMLVideoElement || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'ArrowLeft') step(-1); else if (event.key === 'ArrowRight') step(1);
    else if (zoomable && (event.key === '+' || event.key === '=')) zoom(STEP); else if (zoomable && event.key === '-') zoom(1 / STEP); else if (zoomable && event.key === '0') zoom(0);
    else return;
    event.preventDefault();
  };
  return <dialog className={'viewer' + (zoomed ? ' is-zoomed' : '')} ref={dialog} aria-label={`Arquivo ${index + 1} de ${items.length}`} onCancel={event => { event.preventDefault(); close(); }} onKeyDown={keys}>
    <header className="viewer-head">
      <span className="viewer-who"><strong>{item.kind === 'pdf' ? item.file.filename || 'Documento.pdf' : item.author}</strong>
        <small>{item.kind === 'pdf' ? item.author + ' · ' : ''}<time dateTime={item.sentAt}>{dateLabel(item.sentAt, true)}</time></small></span>
      {items.length > 1 && <span className="viewer-count">{index + 1} de {items.length}</span>}
      {zoomable && <><button type="button" onClick={() => zoom(1 / STEP)} aria-label="Diminuir"><ZoomOut size={21} aria-hidden="true" /></button>
        <button type="button" onClick={() => zoom(STEP)} aria-label="Aumentar"><ZoomIn size={21} aria-hidden="true" /></button></>}
      <a href={client.fileUrl(item.file.id, true)} aria-label="Baixar" title="Baixar"><Download size={20} aria-hidden="true" /></a>
      <button type="button" onClick={close} aria-label="Fechar"><X size={23} aria-hidden="true" /></button>
    </header>
    <div className="viewer-body">
      {item.kind === 'image' ? <ImageStage key={item.file.id} item={item} command={command} zoomed={setZoomed} step={step} /> :
        item.kind === 'video' ? <VideoStage key={item.file.id} item={item} /> :
          <Suspense fallback={<div className="viewer-stage"><Loading>Abrindo PDF…</Loading></div>}><PdfView key={item.file.id} id={item.file.id} bytes={item.file.bytes} command={command}
            unavailable={text => <Unavailable text={text} id={item.file.id} />} /></Suspense>}
      {index > 0 && <button type="button" className="viewer-side left" onClick={() => step(-1)} aria-label="Anterior"><ChevronLeft size={28} aria-hidden="true" /></button>}
      {index < items.length - 1 && <button type="button" className="viewer-side right" onClick={() => step(1)} aria-label="Próxima"><ChevronRight size={28} aria-hidden="true" /></button>}
    </div>
    {item.caption && item.kind !== 'pdf' && <p className="viewer-caption">{item.caption}</p>}
  </dialog>;
}
