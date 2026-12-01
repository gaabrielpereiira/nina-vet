import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { AlertCircle, Archive, ArchiveRestore, ArrowDown, ArrowLeft, Bot, Check, CheckCheck, Clock, FileText, Image, Info, Mic, MoreVertical, Paperclip, RotateCw, Send, Smile, UserCheck, Users, X } from 'lucide-react';
import { client } from './client';
import type { Message } from './api-client';
import { afterAttendance, appendOlder, attendanceActions, attendanceLabel, avatarTone, buildTimeline, composerState, displayName, firstUnreadId, mergeThread, richText, timeLabel, viewerItems,
  type AttendanceAction, type LoadedThread, type OutboxItem } from './chat-logic';
import { inboxChanged } from './ChatSession';
import { stopAudio } from './ChatAudio';
import { ChatAttachment, LocalMedia, MediaPreview, PreparingBar, VoiceBar, type Preparation } from './ChatMedia';
import { ChatViewer } from './ChatViewer';
import { acceptDocuments, acceptMedia, canRecord, classify, MAX_FILES, prepareFile, startVoice, type PreparedMedia, type VoiceRecording } from './media-prepare';
import { dateLabel, ErrorNotice, Loading } from './ui';

export const messageTypes: Record<string, string> = { audio: 'Áudio', image: 'Imagem', video: 'Vídeo', document: 'Documento' };
const teamAuthors: Record<string, string> = { human: 'Equipe', nina: 'Nina', external: 'WhatsApp' };
const deliveryLabels: Record<string, string> = { sent: 'Enviada', delivered: 'Entregue', read: 'Lida', failed: 'Falha na entrega', processing: 'Processando' };
const emojis = '😊 😀 😂 😍 🥰 😉 🙂 😢 😅 🤔 👍 👏 🙏 💪 ❤️ 💚 🐾 🐶 🐱 🐰 🦜 🐢 🦴 🩺 💊 💉 🏥 🚑 📅 ⏰ 📍 📞 📎 ✅ ❗ ⭐ 🎉 ☀️ 🌙 👋'.split(' ');
export const errorText = (error: unknown) => error instanceof Error ? error.message : 'Não foi possível carregar a conversa.';

export function useVisiblePoll(load: (signal: AbortSignal) => Promise<void>, revision: number, interval: number) {
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let busy = false;
    const refresh = async () => {
      if (busy || controller.signal.aborted || document.visibilityState === 'hidden') return;
      clearTimeout(timer);
      busy = true;
      try { await load(controller.signal); }
      finally {
        busy = false;
        if (!controller.signal.aborted) timer = setTimeout(refresh, interval);
      }
    };
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => { controller.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [load, revision, interval]);
}

export function Avatar({ name, large = false }: { name: string; large?: boolean }) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(part => Array.from(part)[0]).join('').toUpperCase();
  return <span className={`chat-avatar tone-${avatarTone(name)}` + (large ? ' large' : '')} aria-hidden="true">{/\p{L}/u.test(initials) ? initials : 'WA'}</span>;
}
export function Ticks({ status, title }: { status: string; title?: string }) {
  const label = title ?? deliveryLabels[status];
  if (!label) return null;
  const icon = status === 'failed' ? <AlertCircle size={14} /> : status === 'processing' ? <Clock size={13} /> :
    status === 'sent' ? <Check size={15} /> : <CheckCheck size={15} />;
  return <span className={'chat-ticks ' + status} role="img" aria-label={label} title={label}>{icon}</span>;
}
function RichText({ text }: { text: string }) {
  return <p className="chat-text">{richText(text).map((token, index) => token.kind === 'link' ?
    <a key={index} href={token.value} target="_blank" rel="noreferrer noopener">{token.value}</a> : token.kind === 'bold' ? <strong key={index}>{token.value}</strong> :
      token.kind === 'italic' ? <em key={index}>{token.value}</em> : token.kind === 'strike' ? <s key={index}>{token.value}</s> :
        token.kind === 'code' ? <code key={index}>{token.value}</code> : token.value)}</p>;
}
const authorLabel = (message: Message) => message.author || teamAuthors[message.from_type] || 'Equipe';
function Bubble({ message, first, loaded, open }: { message: Message; first: boolean; loaded: () => void; open: (id: string) => void }) {
  const inbound = message.from_type === 'user';
  return <li className={'chat-bubble ' + (inbound ? 'in' : 'out') + (first ? ' first' : '')}>
    <span className="sr-only">{inbound ? 'Tutor' : authorLabel(message)}:</span>
    {!inbound && first && <span className="chat-author" aria-hidden="true">{authorLabel(message)}</span>}
    {message.attachments?.map(file => <ChatAttachment key={`${file.position}:${file.id}`} file={file} loaded={loaded} open={open} />)}
    {message.content ? <RichText text={message.content} /> : !message.attachments?.length ? <p className="chat-text muted">{messageTypes[message.type] || 'Mensagem'}</p> : null}
    <span className="chat-meta"><time dateTime={message.sent_at} title={dateLabel(message.sent_at, true)}>{timeLabel(message.sent_at)}</time>{!inbound && <Ticks status={message.status} />}</span>
  </li>;
}
function OutboxBubble({ item, retry, discard, loaded }: { item: OutboxItem; retry: () => void; discard: () => void; loaded: () => void }) {
  const waiting = item.status === 'queued' || item.status === 'sending';
  const problem = item.status === 'failed' ? item.error || 'Não foi possível enviar.' :
    item.status === 'rejected' ? 'O WhatsApp recusou esta mensagem.' :
      item.status === 'uncertain' ? 'Sem confirmação de envio. Confira no WhatsApp antes de repetir.' : null;
  return <li className={'chat-bubble out first' + (problem ? ' problem' : '') + (waiting && item.media ? ' uploading' : '')}>
    {item.media && <LocalMedia media={item.media} loaded={loaded} />}
    {item.text && <RichText text={item.text} />}
    <span className="chat-meta"><time dateTime={item.createdAt}>{timeLabel(item.createdAt)}</time>
      {waiting ? <span className="chat-ticks" role="img" aria-label="Enviando" title="Enviando"><Clock size={13} /></span> : <Ticks status={problem ? 'failed' : 'sent'} title={item.status === 'uncertain' ? 'Sem confirmação' : problem ? 'Não enviada' : undefined} />}</span>
    {problem && <div className="chat-problem" role="alert"><span>{problem}</span>
      {item.status !== 'uncertain' && !item.final && <button type="button" onClick={retry}><RotateCw size={13} aria-hidden="true" /> Tentar de novo</button>}
      <button type="button" onClick={discard}><X size={13} aria-hidden="true" /> Descartar</button></div>}
  </li>;
}

function Composer({ name, drafts, id, hint, busy, send, media, addFiles, sendVoice, fail }: { name: string; drafts: MutableRefObject<Map<string, string>>; id: string;
  hint: string | null; busy: boolean; send: (text: string) => Promise<boolean>; media: boolean; addFiles: (files: File[]) => void;
  sendVoice: (media: PreparedMedia) => Promise<boolean>; fail: (message: string | null) => void }) {
  const [draft, setDraft] = useState(() => drafts.current.get(id) ?? '');
  const [picker, setPicker] = useState(false);
  const [attach, setAttach] = useState(false);
  const [recording, setRecording] = useState<VoiceRecording | null>(null);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const photos = useRef<HTMLInputElement>(null);
  const documents = useRef<HTMLInputElement>(null);
  const active = useRef<VoiceRecording | null>(null);
  const mounted = useRef(true);
  // Sair da conversa encerra a gravação e libera o microfone.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; active.current?.cancel(); active.current = null; }; }, []);
  const record = async () => {
    if (voiceBusy) return;
    setVoiceBusy(true); fail(null); setPicker(false); setAttach(false); stopAudio();
    try {
      const started = await startVoice();
      if (!mounted.current) return started.cancel();
      active.current = started; setRecording(started);
    } catch (error) { fail(errorText(error)); }
    finally { if (mounted.current) setVoiceBusy(false); }
  };
  const stopVoice = () => { active.current = null; setRecording(null); };
  const finishVoice = async () => {
    if (!recording || voiceBusy) return;
    setVoiceBusy(true);
    try {
      const voice = await recording.finish();
      active.current = null;
      if (!await sendVoice(voice)) URL.revokeObjectURL(voice.url);
    } catch (error) { fail(errorText(error)); }
    finally { if (mounted.current) { stopVoice(); setVoiceBusy(false); } }
  };
  const field = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLFormElement>(null);
  const change = (value: string) => { setDraft(value); if (value) drafts.current.set(id, value); else drafts.current.delete(id); };
  useLayoutEffect(() => {
    const area = field.current;
    if (!area) return;
    area.style.height = 'auto';
    area.style.height = Math.min(area.scrollHeight + 2, 148) + 'px';
  }, [draft]);
  useEffect(() => { if (window.matchMedia('(pointer: fine)').matches) field.current?.focus(); }, [id]);
  useEffect(() => {
    if (!picker && !attach) return;
    const close = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) { setPicker(false); setAttach(false); } };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [picker, attach]);
  const submit = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    if (await send(text)) { change(''); setPicker(false); field.current?.focus(); }
  };
  const keys = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') { setPicker(false); setAttach(false); }
    // No teclado do celular, Enter continua quebrando a linha.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || window.matchMedia('(pointer: coarse)').matches) return;
    event.preventDefault();
    void submit();
  };
  const insert = (emoji: string) => {
    const area = field.current;
    const start = area?.selectionStart ?? draft.length, end = area?.selectionEnd ?? draft.length;
    if (draft.length + emoji.length > 4000) return;
    change(draft.slice(0, start) + emoji + draft.slice(end));
    requestAnimationFrame(() => { area?.focus(); area?.setSelectionRange(start + emoji.length, start + emoji.length); });
  };
  return <form ref={box} className="chat-composer" onSubmit={event => { event.preventDefault(); void submit(); }}>
    {picker && <div className="chat-emojis" role="group" aria-label="Emojis">{emojis.map(emoji => <button key={emoji} type="button" onClick={() => insert(emoji)}>{emoji}</button>)}</div>}
    {hint && <p className="chat-composer-hint">{hint}</p>}
    {attach && <div className="chat-attach" role="group" aria-label="Anexar">
      <button type="button" onClick={() => photos.current?.click()}><Image size={19} aria-hidden="true" /> Fotos e vídeos</button>
      <button type="button" onClick={() => documents.current?.click()}><FileText size={19} aria-hidden="true" /> Documento ou áudio</button></div>}
    {[[photos, acceptMedia], [documents, acceptDocuments]].map(([input, accept]) => <input key={accept as string} ref={input as typeof photos} type="file" multiple hidden accept={accept as string}
      onChange={event => { setAttach(false); addFiles([...event.target.files ?? []]); event.target.value = ''; }} />)}
    {recording ? <VoiceBar recording={recording} busy={voiceBusy || busy} cancel={() => { stopAudio(); recording.cancel(); stopVoice(); }} finish={() => void finishVoice()} fail={fail} /> : <div className="chat-composer-row">
      <button type="button" className="chat-icon" aria-label="Emojis" aria-expanded={picker} onClick={() => { setPicker(open => !open); setAttach(false); }}><Smile size={22} aria-hidden="true" /></button>
      {media && <button type="button" className="chat-icon" aria-label="Anexar arquivo" aria-expanded={attach} onClick={() => { setAttach(open => !open); setPicker(false); }}><Paperclip size={21} aria-hidden="true" /></button>}
      <label className="sr-only" htmlFor="chat-draft">Mensagem para {name}</label>
      <textarea id="chat-draft" ref={field} rows={1} maxLength={4000} placeholder="Digite uma mensagem" value={draft} onChange={event => change(event.target.value)} onKeyDown={keys}
        onPaste={event => { const files = [...event.clipboardData.files]; if (media && files.length) { event.preventDefault(); addFiles(files); } }} />
      {media && !draft.trim() && canRecord() ? <button type="button" className="chat-send" aria-label="Gravar mensagem de voz" disabled={busy || voiceBusy} onClick={() => void record()}><Mic size={20} aria-hidden="true" /></button> :
        <button type="submit" className="chat-send" aria-label="Enviar mensagem" disabled={!draft.trim() || busy}><Send size={19} aria-hidden="true" /></button>}
    </div>}
  </form>;
}

const menuItems: Record<AttendanceAction, { label: string; icon: ReactNode }> = {
  human: { label: 'Assumir a conversa', icon: <UserCheck size={18} aria-hidden="true" /> },
  queue: { label: 'Devolver à fila da equipe', icon: <Users size={18} aria-hidden="true" /> },
  nina: { label: 'Devolver para a Nina', icon: <Bot size={18} aria-hidden="true" /> },
  archive: { label: 'Arquivar conversa', icon: <Archive size={18} aria-hidden="true" /> },
  unarchive: { label: 'Desarquivar', icon: <ArchiveRestore size={18} aria-hidden="true" /> },
};
// Atendimento e arquivo da conversa, num menu do topo.
function AttendanceMenu({ actions, ninaOn, busy, pick }: { actions: AttendanceAction[]; ninaOn: boolean | null; busy: boolean; pick: (action: AttendanceAction) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLButtonElement>('[role=menuitem]')?.focus();
    const outside = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    const items = [...(box.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); toggle.current?.focus(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus(); }
    else if (event.key === 'Tab') setOpen(false);
  };
  if (!actions.length) return null;
  return <div className="chat-menu" ref={box} onKeyDown={keys}>
    <button ref={toggle} type="button" className="chat-icon" aria-haspopup="menu" aria-expanded={open} aria-label="Atendimento e arquivo" title="Atendimento e arquivo"
      disabled={busy} onClick={() => setOpen(value => !value)}><MoreVertical size={21} aria-hidden="true" /></button>
    {open && <div className="chat-menu-list" role="menu" aria-label="Atendimento e arquivo">{actions.map(action =>
      <button key={action} type="button" role="menuitem" onClick={() => { setOpen(false); toggle.current?.focus(); pick(action); }}>
        {menuItems[action].icon}<span>{menuItems[action].label}
          {action === 'nina' && !ninaOn && <small>A Nina está desligada: a conversa fica sem resposta até alguém assumir.</small>}</span></button>)}</div>}
  </div>;
}

export function ChatThread({ id, writable, media, unread, drafts, outbox, send, retry, discard, confirm, panelOpen, togglePanel }: {
  id: string; writable: boolean; media: boolean; unread: number; drafts: MutableRefObject<Map<string, string>>; outbox: OutboxItem[];
  send: (text: string, media?: PreparedMedia) => void; retry: (operationId: string) => void; discard: (operationId: string) => void;
  confirm: (messages: Message[]) => void; panelOpen: boolean; togglePanel: () => void;
}) {
  const [thread, setThread] = useState<LoadedThread | null>(null);
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'owner' | 'history' | null>(null);
  // Com a migração 0013: assumir, devolver e arquivar, e se a Nina está ligada.
  const [access, setAccess] = useState<{ attendance: boolean; ninaOn: boolean | null }>({ attendance: false, ninaOn: null });
  const archived = useRef(false);
  archived.current = Boolean(thread?.conversation.archived_at);
  const [away, setAway] = useState(false);
  const [pending, setPending] = useState<PreparedMedia[]>([]);
  const [preparing, setPreparing] = useState<Preparation | null>(null);
  const preparation = useRef<AbortController | null>(null);
  const [dropping, setDropping] = useState(false);
  const waiting = useRef<PreparedMedia[]>([]);
  waiting.current = pending;
  useEffect(() => () => { preparation.current?.abort(); waiting.current.forEach(item => URL.revokeObjectURL(item.url)); }, []);
  const [arrived, setArrived] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [unreadId, setUnreadId] = useState<string | null>(null);
  const opened = useRef(false);
  const unreadAtOpen = useRef(unread);
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const previousHeight = useRef<number>();
  const newestSeen = useRef<string>();
  const reading = useRef<string>();
  const request = useRef<AbortController>();
  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const page = await client.inboxThread(id, null, signal);
      if (signal.aborted) return;
      if (!opened.current) { opened.current = true; setUnreadId(firstUnreadId(page.data, unreadAtOpen.current)); }
      setThread(previous => mergeThread(previous, page));
      setAccess({ attendance: page.attendance === true, ninaOn: page.nina_on ?? null });
      setLoadError(null); setNow(Date.now());
    } catch (error) { if (!signal.aborted) setLoadError(errorText(error)); }
  }, [id]);
  useVisiblePoll(load, revision, 3000);
  useEffect(() => () => request.current?.abort(), []);
  const messages = useMemo(() => thread?.messages ?? [], [thread]);
  const newest = messages[0];
  useEffect(() => { if (messages.length) confirm(messages); }, [messages, confirm]);

  const markRead = useCallback((message: Message | undefined) => {
    // Conversa arquivada é só leitura: a posição de leitura não muda.
    if (!message || archived.current || reading.current === message.id || document.visibilityState === 'hidden') return;
    reading.current = message.id;
    client.readInbox(id, message.id, new AbortController().signal).then(inboxChanged)
      .catch(() => { if (reading.current === message.id) reading.current = undefined; });
  }, [id]);
  useEffect(() => { if (pinned.current && newest?.from_type === 'user') markRead(newest); }, [newest, markRead]);

  const outboxSize = outbox.length;
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box) return;
    if (previousHeight.current !== undefined) {
      box.scrollTop += box.scrollHeight - previousHeight.current;
      previousHeight.current = undefined;
    } else if (pinned.current) box.scrollTop = box.scrollHeight;
    else if (newest && newestSeen.current && newest.id !== newestSeen.current) {
      const index = messages.findIndex(message => message.id === newestSeen.current);
      setArrived(count => count + messages.slice(0, index < 0 ? 1 : index).filter(message => message.from_type === 'user').length);
    }
    newestSeen.current = newest?.id;
  }, [messages, newest, outboxSize]);
  const toBottom = () => {
    const box = scroller.current;
    pinned.current = true; setAway(false); setArrived(0);
    if (box) box.scrollTop = box.scrollHeight;
    if (newest?.from_type === 'user') markRead(newest);
  };
  async function run(kind: NonNullable<typeof busy>, action: (signal: AbortSignal) => Promise<void>) {
    if (request.current) return false;
    const controller = new AbortController(); request.current = controller;
    setBusy(kind); setActionError(null);
    try { await action(controller.signal); return !controller.signal.aborted; }
    catch (error) { if (!controller.signal.aborted) setActionError(errorText(error)); return false; }
    finally { request.current = undefined; if (!controller.signal.aborted) setBusy(null); }
  }
  const loadOlder = () => {
    if (!thread?.next) return;
    void run('history', async signal => {
      const page = await client.inboxThread(id, thread.next, signal);
      if (signal.aborted) return;
      previousHeight.current = scroller.current?.scrollHeight;
      setThread(previous => previous && appendOlder(previous, page));
    });
  };
  const assign = (action: 'assume' | 'release') => run('owner', async signal => {
    await client.assignInbox(id, action, signal);
    if (signal.aborted) return;
    setThread(previous => previous && { ...previous, conversation: { ...previous.conversation,
      assigned_to_me: action === 'assume', assignee: action === 'assume' ? previous.conversation.assignee ?? 'Você' : null } });
    setRevision(n => n + 1); inboxChanged();
  });
  const manage = (action: AttendanceAction) => run('owner', async signal => {
    if (action === 'archive' || action === 'unarchive') await client.archiveInbox(id, action === 'archive', signal);
    else await client.attendInbox(id, action, signal);
    if (signal.aborted) return;
    setThread(previous => previous && { ...previous, conversation: afterAttendance(previous.conversation, action) });
    setRevision(n => n + 1); inboxChanged();
  });
  const timeline = useMemo(() => buildTimeline(messages, unreadId), [messages, unreadId]);
  // Fotos carregam depois do texto; quem está no fim continua no fim.
  const settle = useCallback(() => { const box = scroller.current; if (box && pinned.current) box.scrollTop = box.scrollHeight; }, []);
  const addFiles = async (files: File[]) => {
    if (!files.length) return;
    if (preparation.current) return setActionError('Aguarde terminar de preparar o arquivo atual.');
    const controller = preparation.current = new AbortController();
    const { signal } = controller;
    setActionError(null); stopAudio();
    const room = MAX_FILES - waiting.current.length;
    const problems = files.length > room ? [`Envie até ${MAX_FILES} arquivos por vez.`] : [];
    const chosen = files.slice(0, room);
    for (const [position, file] of chosen.entries()) {
      if (signal.aborted) break;
      try {
        setPreparing({ kind: classify(file.name, file.type), progress: null, left: chosen.length - position - 1 });
        const item = await prepareFile(file, { signal, progress: value => { if (!signal.aborted) setPreparing(previous => previous && { ...previous, progress: value }); } });
        if (signal.aborted) URL.revokeObjectURL(item.url); else setPending(list => [...list, item]);
      } catch (error) {
        if (signal.aborted) break;
        const text = errorText(error);
        problems.push(chosen.length > 1 && !text.includes(file.name) ? `${file.name}: ${text}` : text);
      }
    }
    // Quem cancelou pode já ter começado outra preparação.
    if (preparation.current !== controller) return;
    preparation.current = null;
    setPreparing(null);
    if (problems.length) setActionError([...new Set(problems)].join(' '));
  };
  const cancelPreparing = () => { if (!preparation.current) return; preparation.current.abort(); preparation.current = null; setPreparing(null); setActionError(null); };

  // A mídia aberta fica no endereço: o botão voltar do celular fecha o visor.
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const contactName = thread ? displayName(thread.conversation.name) : '';
  const gallery = useMemo(() => viewerItems(messages, message => message.from_type === 'user' ? contactName : authorLabel(message)), [messages, contactName]);
  const shown = gallery.findIndex(item => item.file.id === params.get('midia'));
  const place = (file: string | null) => `/conversas?conversa=${id}` + (file ? `&midia=${file}` : '');
  const openMedia = (file: string) => navigate(place(file), { state: { viewer: true } });
  const goMedia = (file: string) => navigate(place(file), { replace: true, state: location.state });
  const closeMedia = () => (location.state as { viewer?: boolean } | null)?.viewer ? navigate(-1) : navigate(place(null), { replace: true });

  if (!thread) return <section className="chat-thread">
    <header className="chat-head"><Link className="chat-icon chat-back" to="/conversas" aria-label="Voltar às conversas"><ArrowLeft size={21} aria-hidden="true" /></Link></header>
    <div className="chat-scroll">{loadError ? <ErrorNotice message={loadError} retry={() => setRevision(n => n + 1)} /> : <Loading>Carregando conversa…</Loading>}</div>
  </section>;
  const contact = thread.conversation;
  const state = composerState(contact, writable, now);
  const label = attendanceLabel(contact, access.ninaOn);
  const actions = access.attendance ? attendanceActions(contact) : [];
  const closedHint = state === 'archived' ? `Conversa arquivada${contact.archived_by ? ' por ' + contact.archived_by : ''}${contact.archived_at ? ' em ' + dateLabel(contact.archived_at, true) : ''}. Desarquive para responder.` :
    state === 'readonly' ? 'Modo de consulta. O envio pela Nina ainda não está liberado.' : state === 'blocked' ? 'Este contato está bloqueado.' :
    state === 'other' ? `${contact.assignee} está atendendo esta conversa.` :
      state === 'closed' ? 'A janela de 24 horas do WhatsApp encerrou. Dá para responder quando o tutor mandar uma nova mensagem.' : null;
  const dispatch = async (...items: [text: string, media?: PreparedMedia][]) => {
    if (state === 'assume' && !await assign('assume')) return false;
    pinned.current = true; setAway(false); setUnreadId(null);
    for (const [text, file] of items) send(text, file);
    return true;
  };
  const canAttach = media && (state === 'ready' || state === 'assume');
  const sendPending = async (caption: string) => {
    const target = pending.find(item => item.kind !== 'audio');
    // A fila de envio passa a ser dona dos arquivos e libera as prévias.
    if (await dispatch(...pending.map(item => [item === target ? caption : '', item] as [string, PreparedMedia]))) setPending([]);
  };
  // Se não der para assumir a conversa, a gravação fica na prévia em vez de se perder.
  const sendVoice = async (voice: PreparedMedia) => { if (!await dispatch(['', voice])) setPending(list => [...list, voice]); return true; };
  const dropZone = canAttach ? {
    onDragEnter: (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDropping(true); } },
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false); },
    onDrop: (event: DragEvent) => { event.preventDefault(); setDropping(false); void addFiles([...event.dataTransfer.files]); },
  } : {};
  return <section className="chat-thread" aria-label={'Conversa com ' + displayName(contact.name)} {...dropZone}>
    <header className="chat-head">
      <Link className="chat-icon chat-back" to="/conversas" aria-label="Voltar às conversas"><ArrowLeft size={21} aria-hidden="true" /></Link>
      <button type="button" className="chat-person" onClick={togglePanel} aria-expanded={panelOpen}>
        <Avatar name={contact.name} /><span><strong>{displayName(contact.name)}</strong>
          <small className={'chat-attendance ' + label.tone}>{label.text}</small></span></button>
      {access.attendance ? <>
        {actions.includes('human') && <button className="button primary" disabled={busy !== null} onClick={() => void manage('human')}><UserCheck size={16} aria-hidden="true" /> Assumir</button>}
        <AttendanceMenu actions={actions.filter(action => action !== 'human')} ninaOn={access.ninaOn} busy={busy !== null} pick={action => void manage(action)} />
      </> : <>
        {state === 'assume' && <button className="button primary" disabled={busy !== null} onClick={() => void assign('assume')}><UserCheck size={16} aria-hidden="true" /> Assumir</button>}
        {writable && contact.assigned_to_me && <button className="button secondary" disabled={busy !== null} onClick={() => void assign('release')}>Devolver à fila</button>}
      </>}
      <button type="button" className="chat-icon" onClick={togglePanel} aria-label="Dados do tutor" aria-pressed={panelOpen}><Info size={21} aria-hidden="true" /></button>
    </header>
    <div className="chat-scroll" ref={scroller} onScroll={event => {
      const box = event.currentTarget, near = box.scrollHeight - box.scrollTop - box.clientHeight < 96;
      pinned.current = near;
      if (near !== !away) setAway(!near);
      if (near && arrived) { setArrived(0); if (newest?.from_type === 'user') markRead(newest); }
    }}>
      {loadError && <ErrorNotice message={loadError} retry={() => setRevision(n => n + 1)} />}
      {thread.next && <button className="button secondary chat-older" disabled={busy !== null} onClick={loadOlder}>{busy === 'history' ? 'Carregando…' : 'Mensagens anteriores'}</button>}
      {!messages.length && !outbox.length ? <p className="empty">Nenhuma mensagem nesta conversa.</p> :
        <ol className="chat-messages" role="log" aria-label="Mensagens">{timeline.map(item => item.kind === 'day' ? <li key={item.key} className="chat-day"><span>{item.label}</span></li> :
          item.kind === 'unread' ? <li key={item.key} className="chat-unread-line"><span>Mensagens não lidas</span></li> :
            <Bubble key={item.key} message={item.message} first={item.first} loaded={settle} open={openMedia} />)}
          {outbox.map(item => <OutboxBubble key={item.operationId} item={item} retry={() => retry(item.operationId)} discard={() => discard(item.operationId)} loaded={settle} />)}</ol>}
    </div>
    {away && <button type="button" className="chat-jump" onClick={toBottom} aria-label={arrived ? `Ir para as ${arrived} mensagens novas` : 'Ir para o fim da conversa'}>
      {arrived > 0 && <span>{arrived}</span>}<ArrowDown size={20} aria-hidden="true" /></button>}
    <footer className="chat-foot">
      {actionError && <ErrorNotice message={actionError} />}
      {preparing && !pending.length && <PreparingBar state={preparing} cancel={cancelPreparing} />}
      {state === 'archived' ? <div className="chat-closed archived"><p>{closedHint}</p>
        {access.attendance && <button type="button" className="button secondary" disabled={busy !== null} onClick={() => void manage('unarchive')}><ArchiveRestore size={16} aria-hidden="true" /> Desarquivar</button>}</div> :
        closedHint ? <p className="chat-closed">{closedHint}</p> :
        <Composer key={id} id={id} name={displayName(contact.name)} drafts={drafts} busy={busy === 'owner'} send={text => dispatch([text])}
          media={canAttach} addFiles={files => void addFiles(files)} sendVoice={sendVoice} fail={setActionError}
          hint={state === 'assume' ? 'Ao enviar, esta conversa passa a ficar com você.' : null} />}
    </footer>
    {dropping && <div className="chat-drop" aria-hidden="true"><Paperclip size={34} /><strong>Solte para enviar a {displayName(contact.name)}</strong></div>}
    {pending.length > 0 && <MediaPreview items={pending} name={displayName(contact.name)} busy={busy !== null || preparing !== null} preparing={preparing} cancelPreparing={cancelPreparing} problem={actionError} add={files => void addFiles(files)} send={caption => void sendPending(caption)}
      remove={index => setPending(list => { URL.revokeObjectURL(list[index].url); return list.filter((_, position) => position !== index); })}
      close={() => { cancelPreparing(); pending.forEach(item => URL.revokeObjectURL(item.url)); setPending([]); setActionError(null); }} />}
    {shown >= 0 && <ChatViewer items={gallery} index={shown} go={goMedia} close={closeMedia} />}
  </section>;
}
