import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { inspectUpload, mediaFingerprint } from './outbound-media.mjs';
import { sendZernioMedia, sendZernioText } from './zernio-send.mjs';

const MAX_REPLY_LENGTH = 4000;
const MAX_CAPTION_LENGTH = 1024;
const MAX_UPLOADS = 2;
const readFunctions = ['staff_chat_list(text,text,text,text,integer)','staff_chat_unread(text,text)',
  'staff_chat_read(text,text,uuid,uuid)','staff_chat_thread(text,text,uuid,timestamptz,uuid,boolean)'];
const writeFunctions = ['staff_inbox_assign(text,text,uuid,boolean)','staff_inbox_reserve(text,text,uuid,uuid,text)',
  'staff_chat_finish(text,text,uuid,uuid,text,text,text)'];
const mediaFunctions = ['staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb)'];
// Atendimento (0013): quem atende, arquivo e se a Nina está ligada. Não envia nada,
// por isso não depende da liberação do envio.
const attendanceFunctions = ['staff_chat_list2(text,text,text,text,integer)','staff_chat_thread2(text,text,uuid,timestamptz,uuid,boolean)',
  'staff_chat_attend(text,text,uuid,text)','staff_chat_archive(text,text,uuid,boolean)','staff_nina_on()'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const timestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/;
const invalid = () => new ApiError(400, 'INBOX_INVALID', 'Confira a conversa e os dados informados.');
const failures = {
  missing: [404, 'NOT_FOUND', 'Conversa não encontrada.'],
  denied: [403, 'FORBIDDEN', 'Sua conta não tem acesso às conversas.'],
  conflict: [409, 'INBOX_OWNERSHIP', 'A conversa mudou de responsável. Atualize e confira antes de responder.'],
  blocked: [409, 'INBOX_BLOCKED', 'Este contato está bloqueado.'],
  window: [409, 'INBOX_WINDOW', 'A janela para responder pelo WhatsApp encerrou.'],
  archived: [409, 'INBOX_ARCHIVED', 'Esta conversa está arquivada. Desarquive antes de mudar o atendimento.'],
  busy: [409, 'INBOX_BUSY', 'Aguarde alguns segundos antes de enviar outra mensagem.'],
};
const disabled = [409,'INBOX_DISABLED','O envio pela caixa de entrada ainda não está liberado.'];
const handled = [409,'INBOX_OWNERSHIP','Esta conversa está com outra pessoa da equipe. Atualize e confira.'];
function assertOutcome(status, conflict = failures.conflict) {
  const error = status === 'conflict' ? conflict : Object.hasOwn(failures, status) ? failures[status] : null;
  if (error) throw new ApiError(...error);
}
function validateQuery(url, allowed) {
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) throw invalid();
  }
}

export function createStaffInbox(db, auth, config, fetcher = fetch, log = () => {}, mediaStore = null) {
  const scope = config.zernio;
  // The API may be published before migration 0010 and before the write grants.
  // Until each is in place the chat answers as disabled or read-only.
  let granted = { readable:false, writable:false, media:false, attendance:false };
  let uploads = 0;
  async function availability() {
    const { enabled=false, writable=false } = config.staffInbox ?? {};
    if (!enabled) return { enabled:false, writable:false, media:false, attendance:false };
    const stores = config.media?.enabled === true && mediaStore !== null;
    // Enquanto a 0013 não chega, confere de novo a cada pedido (consulta leve).
    if (!granted.readable || !granted.attendance || (writable && (!granted.writable || (stores && !granted.media)))) {
      const can = names => names.map(name => `coalesce(has_function_privilege(current_user,to_regprocedure('nina_channels.${name}'),'EXECUTE'),false)`).join(' AND ');
      [granted] = await db.query(`SELECT ${can(readFunctions)} AS readable, ${can(writeFunctions)} AS writable, ${can(mediaFunctions)} AS media,
        ${can(attendanceFunctions)} AS attendance`);
    }
    const sends = writable && granted.readable && granted.writable;
    return { enabled:granted.readable, writable:sends, media:sends && stores && granted.media, attendance:granted.readable && granted.attendance };
  }
  return async (request, id, action, parseBody, parseForm) => {
    const { user } = await auth.authenticate(request);
    if (!user.roles.some(role => role === 'admin' || role === 'user')) throw new ApiError(...failures.denied);
    const inbox = await availability();
    const url = new URL(request.url);
    const asActor = run => db.transaction(async tx => {
      await tx.query("SELECT set_config('nina.user_id',$1,true)",[user.id]);
      return run(tx);
    });
    const withActor = async run => {
      try { return await asActor(run); }
      catch (error) {
        // Grants revoked while running: refuse now and check them again next time.
        if (error.code !== '42501') throw error;
        granted = { readable:false, writable:false, media:false, attendance:false };
        throw new ApiError(...disabled);
      }
    };
    if (request.method === 'GET' && action === 'unread') {
      validateQuery(url, []);
      if (!inbox?.enabled) return { enabled:false, conversations:0 };
      const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_chat_unread($1,$2) AS total',[scope.accountId,scope.profileId]));
      return { enabled:true, conversations:row.total };
    }
    if (request.method === 'GET' && !id) {
      validateQuery(url, ['filter','q','offset']);
      if (!inbox?.enabled) return { enabled:false, writable:false, media:false, attendance:false, nina_on:null, data:[], next_offset:null };
      const filter = url.searchParams.get('filter') ?? 'all';
      const query = (url.searchParams.get('q') ?? '').trim();
      const offset = url.searchParams.get('offset') ?? '0';
      const filters = inbox.attendance ? ['all','unread','mine','unassigned','nina','archived'] : ['all','unread','mine','unassigned'];
      if (!filters.includes(filter) || query.length>100 || /[\x00-\x1f]/.test(query) ||
          !/^\d{1,6}$/.test(offset) || Number(offset)>100000) throw invalid();
      const [rows, nina] = await withActor(async tx => [
        await tx.query(`SELECT * FROM nina_channels.${inbox.attendance ? 'staff_chat_list2' : 'staff_chat_list'}($1,$2,$3,$4,$5)`,
          [scope.accountId,scope.profileId,filter,query,Number(offset)]),
        inbox.attendance ? (await tx.query('SELECT nina_channels.staff_nina_on() AS on'))[0].on : null]);
      return { enabled:true, writable:inbox.writable, media:inbox.media, attendance:inbox.attendance, nina_on:nina,
        data:rows.slice(0,30), next_offset:rows.length>30?Number(offset)+30:null };
    }
    if (!uuid.test(id ?? '')) throw invalid();
    // A read position belongs only to the signed-in person; it is not a channel write.
    const managing = ['attendance','archive'].includes(action);
    if (!inbox?.enabled || (request.method === 'POST' && action !== 'read' && !(managing ? inbox.attendance : inbox.writable))) {
      throw new ApiError(...(managing ? [409,'INBOX_ATTENDANCE_DISABLED','Assumir, devolver e arquivar ainda não estão liberados.'] : disabled));
    }
    if (request.method === 'GET' && !action) {
      validateQuery(url, ['before_at','before_id']);
      const at = url.searchParams.get('before_at'), beforeId = url.searchParams.get('before_id');
      if ((at === null) !== (beforeId === null) || (at !== null && (!timestamp.test(at) || !Number.isFinite(Date.parse(at)) || !uuid.test(beforeId)))) throw invalid();
      const [row, nina] = await withActor(async tx => [
        (await tx.query(`SELECT nina_channels.${inbox.attendance ? 'staff_chat_thread2' : 'staff_chat_thread'}($1,$2,$3,$4,$5,$6) AS data`,
          [scope.accountId,scope.profileId,id,at,beforeId,config.media?.enabled===true]))[0],
        inbox.attendance ? (await tx.query('SELECT nina_channels.staff_nina_on() AS on'))[0].on : null]);
      if (!row.data) throw new ApiError(...failures.missing);
      const { messages, ...conversation } = row.data;
      const page = messages.slice(0,40);
      return { conversation, attendance:inbox.attendance, nina_on:nina, data:page, next:messages.length>40?{ at:page[39].sent_at,id:page[39].id }:null };
    }
    if (request.method !== 'POST' || !['assume','release','reply','read','media','attendance','archive'].includes(action)) throw new ApiError(...failures.missing);
    validateQuery(url, []);
    if (action === 'media') return sendMedia();
    const body = await parseBody();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
    if (action === 'read') {
      if (Object.keys(body).length!==1 || typeof body.message_id!=='string' || !uuid.test(body.message_id)) throw invalid();
      const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_chat_read($1,$2,$3,$4) AS status',
        [scope.accountId,scope.profileId,id,body.message_id]));
      assertOutcome(row.status);
      return { status:'ok' };
    }
    if (action === 'attendance') {
      if (Object.keys(body).length!==1 || !['human','queue','nina'].includes(body.mode)) throw invalid();
      const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_chat_attend($1,$2,$3,$4) AS status',
        [scope.accountId,scope.profileId,id,body.mode]));
      assertOutcome(row.status, handled);
      if (row.status !== 'ok') throw new Error('Unexpected attendance result');
      return { status:'ok' };
    }
    if (action === 'archive') {
      if (Object.keys(body).length!==1 || typeof body.archived!=='boolean') throw invalid();
      const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_chat_archive($1,$2,$3,$4) AS status',
        [scope.accountId,scope.profileId,id,body.archived]));
      assertOutcome(row.status, handled);
      if (row.status !== 'ok') throw new Error('Unexpected archive result');
      return { status:'ok' };
    }
    if (action !== 'reply') {
      if (Object.keys(body).length) throw invalid();
      const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_inbox_assign($1,$2,$3,$4) AS status',
        [scope.accountId,scope.profileId,id,action==='assume']));
      assertOutcome(row.status);
      if (row.status !== 'ok') throw new Error('Unexpected inbox assignment result');
      return { status:'ok' };
    }
    if (Object.keys(body).length!==2 || typeof body.operation_id!=='string' || !uuid.test(body.operation_id) ||
        typeof body.message!=='string' || !body.message.trim() || body.message.length>MAX_REPLY_LENGTH ||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body.message)) throw invalid();
    const message = body.message.trim();
    const fingerprint = createHash('sha256').update(message).digest('hex');
    const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_inbox_reserve($1,$2,$3,$4,$5) AS result',
      [scope.accountId,scope.profileId,id,body.operation_id,fingerprint]));
    const { status, target } = row.result;
    assertOutcome(status);
    if (['sending','accepted','rejected','uncertain'].includes(status)) return { status };
    if (status!=='reserved' || typeof target!=='string' || !/^[a-f0-9]{24}$/.test(target)) throw new Error('Unexpected inbox reservation');
    const result = await sendZernioText(fetcher, scope, target, message, body.operation_id, log);
    return record(result, 'SELECT nina_channels.staff_chat_finish($1,$2,$3,$4,$5,$6,$7) AS ok',
      [scope.accountId,scope.profileId,id,body.operation_id,result.status,result.providerId ?? null,message]);

    // The provider already answered: a failure to record it can never look like "not sent".
    async function record(outcome, sql, args) {
      try {
        const [completed] = await asActor(tx => tx.query(sql,args));
        return { status:completed.ok?outcome.status:'uncertain' };
      } catch (error) {
        log({ event:'whatsapp_reply_unrecorded', code:error.code ?? 'DATABASE_ERROR' });
        return { status:'uncertain' };
      }
    }
    async function sendMedia() {
      if (!inbox.media) throw new ApiError(409,'INBOX_MEDIA_DISABLED','O envio de arquivos ainda não está liberado.');
      // Files stay in memory until the provider answers; bound how many at once.
      if (uploads >= MAX_UPLOADS) throw new ApiError(429,'INBOX_BUSY',failures.busy[2],3);
      uploads++;
      try {
        const form = await parseForm();
        const keys = [...form.keys()];
        const operation = form.get('operation_id'), upload = form.get('file'), voice = form.get('voice');
        // FormData line breaks arrive as CRLF; the caption is sent and recorded with LF.
        const caption = typeof form.get('caption') === 'string' ? form.get('caption').replaceAll('\r\n','\n').trim() : form.get('caption') ?? '';
        if (keys.some(key => !['operation_id','file','caption','voice'].includes(key)) || new Set(keys).size !== keys.length ||
            typeof operation !== 'string' || !uuid.test(operation) || !(upload instanceof File) || typeof caption !== 'string' ||
            caption.length > MAX_CAPTION_LENGTH || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(caption) || ![null,'true'].includes(voice)) throw invalid();
        const bytes = Buffer.from(await upload.arrayBuffer());
        const file = inspectUpload(bytes, upload.name, voice === 'true');
        if (caption && file.kind === 'audio') throw invalid();
        const [row] = await withActor(tx => tx.query('SELECT nina_channels.staff_inbox_reserve($1,$2,$3,$4,$5) AS result',
          [scope.accountId,scope.profileId,id,operation,mediaFingerprint(file,caption)]));
        const { status, target } = row.result;
        assertOutcome(status);
        if (['sending','accepted','rejected','uncertain'].includes(status)) return { status };
        if (status!=='reserved' || typeof target!=='string' || !/^[a-f0-9]{24}$/.test(target)) throw new Error('Unexpected inbox reservation');
        const result = await sendZernioMedia(fetcher, scope, target, { bytes, file, caption }, operation, log);
        let stored = null;
        if (result.status === 'accepted') {
          try { stored = { ...await mediaStore.store({ messageId:result.providerId, bytes, mime:file.mime }), filename:file.kind === 'document' ? file.name : null }; }
          catch (error) { log({ event:'whatsapp_media_unstored', code:error.code ?? error.message }); }
        }
        return record(result, 'SELECT nina_channels.staff_chat_finish_media($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb) AS ok',
          [scope.accountId,scope.profileId,id,operation,result.status,result.providerId ?? null,caption,file,stored]);
      } finally { uploads--; }
    }
  };
}
