import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getDocument, PDFWorker, type PDFDocumentLoadingTask, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import PdfWorker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker';
import { fileBytes } from './ChatMedia';
import { Loading } from './ui';

// Só desenha: nenhum script, formulário ou link do PDF é executado. As fontes e
// os decodificadores saem do próprio site.
const resources = new URL(__PDF_RESOURCES__, window.location.href).href;
const MAX_BYTES = 40 * 1024 * 1024;

function Page({ pdf, number, width, ratio }: { pdf: PDFDocumentProxy; number: number; width: number; ratio: number }) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(number === 1);
  const [shape, setShape] = useState(ratio);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const element = holder.current;
    if (!element) return;
    const observer = new IntersectionObserver(entries => setNear(entries[entries.length - 1].isIntersecting), { root: element.closest('.viewer-pdf'), rootMargin: '900px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // Só as páginas próximas ficam na memória.
  useEffect(() => {
    const target = canvas.current;
    if (!near || !target) return;
    let alive = true, task: RenderTask | null = null;
    void (async () => {
      try {
        const page = await pdf.getPage(number);
        const natural = page.getViewport({ scale: 1 });
        if (!alive) return;
        setShape(natural.height / natural.width);
        const density = Math.min(window.devicePixelRatio || 1, 2.5);
        const scale = Math.min(width * density / natural.width, Math.sqrt(16_000_000 / (natural.width * natural.height)));
        const viewport = page.getViewport({ scale });
        target.width = Math.floor(viewport.width); target.height = Math.floor(viewport.height);
        task = page.render({ canvas: target, viewport });
        await task.promise;
        if (alive) setFailed(false);
      } catch (error) { if (alive && (error as Error).name !== 'RenderingCancelledException') setFailed(true); }
    })();
    return () => { alive = false; task?.cancel(); target.width = 0; target.height = 0; };
  }, [near, pdf, number, width]);
  return <div className="viewer-page" ref={holder} style={{ width, height: Math.round(width * shape) }}>
    <canvas ref={canvas} aria-label={'Página ' + number} role="img" />{failed && <p className="viewer-page-fail">Não foi possível mostrar esta página.</p>}</div>;
}

export default function PdfView({ id, bytes, command, unavailable }: { id: string; bytes: number; command: { factor: number; turn: number }; unavailable: (text: string) => ReactNode }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy | null>(null);
  const [ratio, setRatio] = useState(1.414);
  const [problem, setProblem] = useState<'password' | 'failed' | null>(bytes > MAX_BYTES ? 'failed' : null);
  const [room, setRoom] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [current, setCurrent] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  const anchor = useRef<number | null>(null);
  useEffect(() => {
    if (bytes > MAX_BYTES) return;
    const controller = new AbortController();
    let task: PDFDocumentLoadingTask | null = null;
    let port: Worker | null = null;
    void (async () => {
      try {
        const data = new Uint8Array(await fileBytes(id, controller.signal));
        if (controller.signal.aborted) return;
        // Um Worker do próprio site por documento, encerrado ao fechar.
        port = new PdfWorker();
        task = getDocument({ data, worker: PDFWorker.create({ port }), cMapUrl: resources + 'cmaps/', standardFontDataUrl: resources + 'standard_fonts/', wasmUrl: resources + 'wasm/', useWasm: false,
          enableXfa: false, disableWorkerRendering: true, maxImageSize: 40_000_000, verbosity: 0 });
        task.onPassword = () => { setProblem('password'); void task?.destroy(); };
        const opened = await task.promise;
        const first = (await opened.getPage(1)).getViewport({ scale: 1 });
        if (controller.signal.aborted) return;
        setRatio(first.height / first.width); setPdf(opened);
      } catch { if (!controller.signal.aborted) setProblem(previous => previous ?? 'failed'); }
    })();
    return () => { controller.abort(); void (task?.destroy() ?? Promise.resolve()).catch(() => undefined).then(() => port?.terminate()); };
  }, [id, bytes]);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setRoom(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!command.turn) return;
    const element = box.current;
    // Mantém a mesma parte do documento na tela depois do zoom.
    if (element) anchor.current = (element.scrollTop + element.clientHeight / 2) / Math.max(1, element.scrollHeight);
    setZoom(previous => command.factor ? Math.max(1, Math.min(4, previous * command.factor)) : 1);
  }, [command]);
  useEffect(() => {
    const element = box.current;
    if (element && anchor.current !== null) { element.scrollTop = anchor.current * element.scrollHeight - element.clientHeight / 2; element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2; anchor.current = null; }
  }, [zoom]);
  const width = Math.round(Math.min(920, Math.max(200, room - 24)) * zoom);
  return <div className="viewer-stage pdf">
    <div className="viewer-pdf" ref={box} tabIndex={0} aria-label="Documento" onScroll={event => {
      const element = event.currentTarget, middle = element.scrollTop + element.clientHeight / 2;
      const pages = [...element.querySelectorAll<HTMLElement>('.viewer-page')];
      setCurrent(Math.max(1, pages.filter(page => page.offsetTop <= middle).length));
    }}>
      {problem ? unavailable(problem === 'password' ? 'Este PDF é protegido por senha. Baixe para abrir.' : 'Não foi possível abrir este PDF aqui.') :
        !pdf || !room ? <Loading>Abrindo PDF…</Loading> : Array.from({ length: pdf.numPages }, (_, page) => <Page key={page} pdf={pdf} number={page + 1} width={width} ratio={ratio} />)}
    </div>
    {pdf && !problem && pdf.numPages > 1 && <span className="viewer-pages" aria-live="off">Página {current} de {pdf.numPages}</span>}
  </div>;
}
