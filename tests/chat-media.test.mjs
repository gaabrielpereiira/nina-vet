import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../server/src/app.mjs';
import { readConfig } from '../server/src/config.mjs';
import { createChannelWorker } from '../server/src/channel-worker.mjs';
import { createMediaArchive, mediaId } from '../server/src/channel-media.mjs';
import { inspectUpload } from '../server/src/outbound-media.mjs';
import { migrate, readMigrations } from '../server/src/migrations.mjs';

const b = (...values) => Buffer.from(values.flatMap(v => typeof v === 'string' ? [...Buffer.from(v, 'latin1')] : v));
const pad = (buffer, size) => Buffer.concat([buffer, Buffer.alloc(Math.max(0, size - buffer.length), 1)]);
const sample = {
  jpg: pad(b(0xff, 0xd8, 0xff, 0xe0), 64), png: pad(b(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a), 64), pdf: pad(b('%PDF-1.7'), 64),
  ogg: pad(b('OggS', [0, 2], new Array(22).fill(0), 'OpusHead'), 64), amr: pad(b('#!AMR\n'), 64), mp4: pad(b([0, 0, 0, 24], 'ftypisom'), 64),
  m4a: pad(b([0, 0, 0, 24], 'ftypM4A '), 64), gp: pad(b([0, 0, 0, 24], 'ftyp3gp5'), 64), mov: pad(b([0, 0, 0, 24], 'ftypqt  '), 64), heic: pad(b([0, 0, 0, 24], 'ftypheic'), 64),
  webm: pad(b(0x1a, 0x45, 0xdf, 0xa3), 64), mp3: pad(b('ID3', [3, 0]), 64), aac: pad(b(0xff, 0xf1, 0x50), 64), docx: pad(b('PK', 3, 4, '[Content_Types].xml word/document.xml'), 90),
  xlsx: pad(b('PK', 3, 4, '[Content_Types].xml xl/workbook.xml'), 90), doc: pad(b(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1), 64), webp: pad(b('RIFF', [0, 0, 0, 0], 'WEBP'), 64),
  exe: pad(b('MZ'), 64), html: b('<html><script>alert(1)</script></html>'), svg: b('<svg xmlns="http://www.w3.org/2000/svg"/>'), txt: Buffer.from('Orientações: água à vontade', 'utf8') };

test('media: content decides the type; names and browser MIME never do', () => {
  const type = (bytes, name, voice) => { const f = inspectUpload(bytes, name, voice); return [f.kind, f.mime, f.name]; };
  assert.deepEqual(type(sample.jpg, 'IMG_2024 GPS.png'), ['image', 'image/jpeg', 'imagem.jpg']);
  assert.deepEqual(type(sample.png, 'x'), ['image', 'image/png', 'imagem.png']);
  assert.deepEqual(type(sample.pdf, 'Exame do Thor.PDF'), ['document', 'application/pdf', 'Exame do Thor.pdf']);
  assert.deepEqual(type(sample.pdf, 'virus.exe'), ['document', 'application/pdf', 'virus.pdf']);
  assert.deepEqual(type(sample.mp4, 'v.mp4'), ['video', 'video/mp4', 'video.mp4']);
  assert.deepEqual(type(sample.gp, 'v'), ['video', 'video/3gpp', 'video.3gp']);
  assert.deepEqual(type(sample.m4a, 'v'), ['audio', 'audio/mp4', 'audio.m4a']);
  assert.deepEqual(type(sample.ogg, 'a'), ['audio', 'audio/ogg', 'audio.ogg']);
  assert.deepEqual(type(sample.amr, 'a'), ['audio', 'audio/amr', 'audio.amr']);
  assert.deepEqual(type(sample.mp3, 'a.mp3'), ['audio', 'audio/mpeg', 'audio.mp3']);
  assert.deepEqual(type(sample.aac, 'a.aac'), ['audio', 'audio/aac', 'audio.aac']);
  assert.deepEqual(type(sample.docx, 'Receita.docx').slice(0, 1).concat(inspectUpload(sample.docx, 'Receita.docx').name), ['document', 'Receita.docx']);
  assert.equal(inspectUpload(sample.xlsx, 'Tabela.xlsx').kind, 'document');
  assert.deepEqual(type(sample.doc, 'a.doc'), ['document', 'application/msword', 'a.doc']);
  assert.deepEqual(type(sample.txt, 'leia.txt'), ['document', 'text/plain', 'leia.txt']);
  assert.deepEqual(type(sample.webm, 'gravacao.webm', true), ['audio', 'audio/webm', 'audio.webm']);
  assert.deepEqual(type(sample.mp4, 'gravacao.mp4', true), ['audio', 'audio/mp4', 'audio.m4a']);
  for (const [bytes, name, voice] of [[sample.exe, 'foto.jpg'], [sample.html, 'a.html'], [sample.svg, 'a.svg'], [sample.html, 'a.pdf'], [sample.webm, 'v.webm'], [sample.mov, 'v.mov'],
    [sample.heic, 'f.heic'], [sample.webp, 'f.webp'], [sample.docx, 'a.xlsx'], [sample.docx, 'a.docm'], [sample.docx, 'a.zip'], [Buffer.concat([sample.docx, b('word/vbaProject.bin')]), 'a.docx'],
    [sample.mp3, 'a.exe'], [Buffer.from([0x41, 0, 0x42]), 'a.txt'], [Buffer.from([0xff, 0xfe, 0x41]), 'a.txt'], [Buffer.alloc(0), 'a.pdf'], [sample.jpg, 'a.jpg', true], [sample.pdf, 'a.pdf', true]]) {
    assert.throws(() => inspectUpload(bytes, name, voice), { status: 415, code: 'MEDIA_UNSUPPORTED' }, name);
  }
  const MB = 1024 * 1024;
  for (const [bytes, size] of [[sample.jpg, 5], [sample.mp4, 16], [sample.ogg, 16], [sample.pdf, 20]]) {
    assert.ok(inspectUpload(pad(bytes, size * MB), 'a'));
    assert.throws(() => inspectUpload(pad(bytes, size * MB + 1), 'a'), { status: 413, code: 'MEDIA_TOO_LARGE' });
  }
  const name = value => inspectUpload(sample.pdf, value).name;
  assert.equal(name('../../etc/passwd.pdf'), '.. .. etc passwd.pdf');
  assert.equal(name('a‮gpj.\r\nx.pdf'), 'a gpj. x.pdf');
  assert.equal(name('...pdf'), 'documento.pdf');
  assert.equal(name(undefined), 'documento.pdf');
  assert.ok(name('n'.repeat(400) + '.pdf').length <= 104);
});

test('media: a video codec WhatsApp cannot play is refused by what is inside the file', () => {
  const box = (type, ...parts) => { const body = Buffer.concat(parts.map(part => Buffer.from(part))); const head = Buffer.alloc(8); head.writeUInt32BE(8 + body.length); head.write(type, 4, 'latin1'); return Buffer.concat([head, body]); };
  const track = codec => box('trak', box('tkhd', Buffer.alloc(12)), box('mdia', box('minf', box('stbl', box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), box(codec, Buffer.alloc(30)))))));
  const movie = (...codecs) => Buffer.concat([box('ftyp', 'isom', Buffer.alloc(8)), box('mdat', Buffer.alloc(64)), box('moov', box('mvhd', Buffer.alloc(20)), ...codecs.map(track))]);
  assert.equal(inspectUpload(movie('avc1', 'mp4a'), 'v.mp4').mime, 'video/mp4');
  for (const codec of ['hvc1', 'hev1', 'dvh1', 'av01', 'vp09']) assert.throws(() => inspectUpload(movie('mp4a', codec), 'v.mp4'), { status: 415, code: 'MEDIA_UNSUPPORTED' }, codec);
  // The name of a codec elsewhere in the file means nothing.
  assert.equal(inspectUpload(Buffer.concat([movie('avc1'), box('free', 'hvc1hvc1')]), 'v.mp4').kind, 'video');
  const large = box('mdat', Buffer.alloc(16));
  large.writeUInt32BE(1, 0); large.writeBigUInt64BE(24n, 8);
  assert.throws(() => inspectUpload(Buffer.concat([box('ftyp', 'isom'), large, box('moov', track('hvc1'))]), 'v.mp4'), { status: 415 });
  const started = performance.now();
  for (const size of [0, 1, 2, 7, 0xffffffff]) { const bad = movie('avc1'); bad.writeUInt32BE(size, 20); assert.ok(inspectUpload(bad, 'v.mp4')); }
  // A 64-bit box that declares size zero must not hold the server in a loop.
  const stuck = movie('avc1');
  stuck.writeUInt32BE(1, 20); stuck.fill(0, 28, 36);
  assert.ok(inspectUpload(stuck, 'v.mp4'));
  inspectUpload(Buffer.concat([box('ftyp', 'isom'), ...Array.from({ length: 50000 }, () => box('trak', box('mdia', Buffer.alloc(8))))]), 'v.mp4');
  assert.ok(performance.now() - started < 1500);
  // A voice note recorded by Safari also comes in an MP4 container.
  assert.equal(inspectUpload(movie('mp4a'), 'gravacao.m4a', true).mime, 'audio/mp4');
});

const adapter = pg => ({ query: async (sql, args = []) => (await pg.query(sql, args)).rows,
  exec: sql => pg.exec(sql), transaction: fn => pg.transaction(tx => fn(adapter(tx))) });
const accountId = 'a'.repeat(24), profileId = 'b'.repeat(24), api = 'https://api.nina.example.test', origin = 'https://nina.example.test';
let directory, config, pg, db, migrations, app, archive, ana, bia, calls, providerId, answer, remote, storeFails;
const env = () => ({ NODE_ENV: 'test', DATABASE_URL: 'postgresql://nina_app@localhost/nina', FRONTEND_ORIGIN: origin, API_ORIGIN: api,
  CHANNEL_PROCESSING_ENABLED: 'true', MEDIA_ENABLED: 'true', MEDIA_STORAGE_DIR: directory, MEDIA_MIN_FREE_BYTES: '0', ZERNIO_WEBHOOK_ENABLED: 'true',
  ZERNIO_ACCOUNT_ID: accountId, ZERNIO_PROFILE_ID: profileId, ZERNIO_WEBHOOK_SECRET: 'fixture-'.repeat(8), ZERNIO_API_KEY: 'fixture-key-'.repeat(5),
  EMAIL_ENCRYPTION_KEY: 'a'.repeat(64), WHATSAPP_INBOX_ENABLED: 'true', WHATSAPP_INBOX_WRITES_ENABLED: 'true' });
const provider = async (url, options) => {
  calls.push({ url, options });
  const custom = await answer?.(options);
  return custom ?? Response.json({ success: true, data: { messageId: providerId, conversationId: url.split('/').at(-2), attachments: [{ type: 'image', url: 'https://public.example.test/x' }] } });
};
const owner = async (sql, args) => { await db.exec('RESET ROLE'); try { return await db.query(sql, args); } finally { await db.exec('SET ROLE nina_app'); } };
async function user(name) {
  const id = randomUUID(), token = randomBytes(32).toString('base64url');
  await db.query('INSERT INTO nina_auth.users(id,email,full_name) VALUES($1,$2,$3)', [id, id + '@example.test', name]);
  await db.query("INSERT INTO nina_auth.user_roles(user_id,role) VALUES($1,'user')", [id]);
  await db.query("INSERT INTO nina_auth.sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [id, createHash('sha256').update(token).digest('hex')]);
  return token;
}
async function deliver(event) {
  const body = JSON.stringify({ id: randomUUID(), timestamp: new Date().toISOString(), account: { accountId, profileId, platform: 'whatsapp' }, ...event });
  const response = await app(new Request(api + '/v1/webhooks/zernio', { method: 'POST', body, headers: { 'content-type': 'application/json',
    'x-zernio-signature': createHmac('sha256', env().ZERNIO_WEBHOOK_SECRET).update(body).digest('hex') } }));
  assert.equal(response.status, 200);
  const worker = createChannelWorker({ db, config, archive });
  while (await worker.runOnce());
}
const review = () => owner("SELECT last_error_code FROM nina_channels.zernio_inbox WHERE status<>'processed'");
const conversation = n => String(n).repeat(24);
const inbound = n => deliver({ event: 'message.received', conversation: { id: conversation(n) }, message: { platform: 'whatsapp', platformMessageId: 'wamid.in' + randomUUID().replaceAll('-', ''),
  conversationId: conversation(n), direction: 'incoming', sentAt: new Date().toISOString(), text: 'Oi', attachments: [], sender: { id: 'peer-' + n, phoneNumber: '+551199990000' + n, name: 'Tutor ' + n } } });
const echo = (n, id, type, text = null) => deliver({ event: 'message.sent', conversation: { id: conversation(n) }, message: { platform: 'whatsapp', platformMessageId: id, conversationId: conversation(n),
  direction: 'outgoing', sentAt: new Date().toISOString(), text, attachments: [{ type, url: 'https://media.example.test/' + id, filename: 'eco' }], sentVia: 'api' } });
const request = (token, url, body, headers = {}) => new Request(api + '/v1/inbox/conversations' + url, { method: body ? 'POST' : 'GET', headers: { origin, ...(token ? { cookie: 'nina_session=' + token } : {}), ...headers }, ...(body ? { body, duplex: 'half' } : {}) });
const json = async response => ({ status: response.status, body: await response.json() });
const form = (bytes, name, { caption, voice, operation = randomUUID(), extra } = {}) => {
  const data = new FormData();
  data.set('operation_id', operation); if (caption !== undefined) data.set('caption', caption); if (voice) data.set('voice', voice === true ? 'true' : voice);
  if (bytes) data.set('file', new File([bytes], name, { type: 'text/html' })); if (extra) data.append(...extra);
  return data;
};
const post = (token, id, body, handler = app) => handler(request(token, `/${id}/media`, body)).then(json);
const thread = async (token, id) => (await json(await app(request(token, '/' + id)))).body.data;
const list = async (handler = app) => (await json(await handler(request(ana, '')))).body;
const pass = () => owner("UPDATE nina_channels.inbox_replies SET created_at=created_at-interval '1 minute'");
const assume = (token, id) => app(request(token, `/${id}/assume`, '{}', { 'content-type': 'application/json' })).then(json);
const idOf = async n => (await list()).data.find(item => item.name === 'Tutor ' + n).id;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'nina-chat-media-'));
  config = readConfig(env());
  pg = new PGlite(); db = adapter(pg); migrations = await readMigrations(); await migrate(db, migrations);
  for (const file of ['runtime-role', 'clinic-runtime-role', 'clinic-write-role', 'zernio-inbox-role', 'channel-processing-role', 'staff-inbox-role', 'staff-inbox-write-role', 'chat-role', 'chat-write-role', 'chat-media-role', 'chat-media-write-role']) {
    await db.exec((await readFile(new URL(`../server/sql/${file}.sql`, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));
  }
  ana = await user('Ana Fictícia'); bia = await user('Bia Fictícia');
  await db.query('INSERT INTO nina_channels.processor_scope(account_id,profile_id) VALUES($1,$2)', [accountId, profileId]);
  await db.exec('SET ROLE nina_app');
  const real = createMediaArchive({ ...config.media, accountId, apiKey: env().ZERNIO_API_KEY }, { lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => { const { mime, bytes } = remote(); return { status: 200, headers: { 'content-type': mime, 'content-length': String(bytes.length) }, body: Readable.from([bytes]) }; } });
  archive = { ...real, store: args => { if (storeFails) throw Object.assign(new Error('disk'), { code: 'ENOSPC' }); return real.store(args); } };
  app = createApp({ db, migrations, config, whatsappFetch: provider, mediaStore: archive, mediaReady: () => real.prepare() });
});
beforeEach(() => { calls = []; answer = undefined; storeFails = false; providerId = 'wamid.' + randomUUID().replaceAll('-', ''); remote = () => { throw Error('unexpected download'); }; });
after(async () => { await pg.close(); await rm(directory, { recursive: true, force: true }); });

test('media: an image reaches the provider as multipart, enters the history at once and opens privately', async () => {
  await inbound(1);
  const id = await idOf(1);
  assert.equal((await list()).media, true);
  await assume(ana, id);
  const operation = randomUUID();
  assert.deepEqual(await post(ana, id, form(sample.jpg, 'IMG_GPS.jpg', { caption: ' Olha só\r\nque lindo ', operation })), { status: 200, body: { status: 'accepted' } });
  const sent = calls[0].options;
  assert.equal(calls[0].url, `https://zernio.com/api/v1/inbox/conversations/${conversation(1)}/messages`);
  assert.equal(sent.headers['idempotency-key'], operation);
  assert.equal(sent.headers['content-type'], undefined);
  assert.equal(sent.redirect, 'error');
  assert.deepEqual([...sent.body.keys()], ['accountId', 'message', 'attachment']);
  assert.deepEqual([sent.body.get('accountId'), sent.body.get('message')], [accountId, 'Olha só\nque lindo']);
  const uploaded = sent.body.get('attachment');
  assert.deepEqual([uploaded.name, uploaded.type, Buffer.from(await uploaded.arrayBuffer()).equals(sample.jpg)], ['imagem.jpg', 'image/jpeg', true]);
  const [message] = await thread(bia, id);
  assert.deepEqual([message.type, message.content, message.from_type, message.author, message.operation_id], ['image', 'Olha só\nque lindo', 'human', 'Ana Fictícia', operation]);
  const [file] = message.attachments;
  assert.deepEqual([file.type, file.mime, file.bytes, file.filename, file.id], ['image', 'image/jpeg', 64, null, mediaId(accountId, providerId, 0)]);
  const get = token => app(new Request(api + '/v1/files/' + file.id, { headers: token ? { cookie: 'nina_session=' + token } : {} }));
  assert.equal((await get(null)).status, 401);
  const opened = await get(bia);
  assert.equal(opened.headers.get('content-type'), 'image/jpeg');
  assert.ok(Buffer.from(await opened.arrayBuffer()).equals(sample.jpg));
  assert.ok(!JSON.stringify(await thread(bia, id)).includes('public.example.test'));
  // Echo: identical stored bytes, no download, no second message, nothing to review.
  await echo(1, providerId, 'image', 'Olha só\nque lindo');
  await deliver({ event: 'message.read', statusAt: new Date().toISOString(), message: { platform: 'whatsapp', platformMessageId: providerId } });
  const data = await thread(ana, id);
  assert.deepEqual([data.length, data[0].status, data[0].attachments.length], [2, 'read', 1]);
  assert.deepEqual(await review(), []);
  // The same operation never sends again; a different file under it is refused.
  assert.deepEqual((await post(ana, id, form(sample.jpg, 'IMG_GPS.jpg', { caption: 'Olha só\nque lindo', operation }))).body, { status: 'accepted' });
  assert.equal((await post(ana, id, form(sample.png, 'x.png', { operation }))).body.error.code, 'INBOX_OWNERSHIP');
  assert.equal(calls.length, 1);
});

test('media: voice notes are flagged for conversion and documents keep a safe name', async () => {
  const id = await idOf(1);
  await pass();
  assert.deepEqual((await post(ana, id, form(sample.webm, 'gravacao.webm', { voice: true }))).body, { status: 'accepted' });
  assert.deepEqual([calls[0].options.body.get('voiceNote'), calls[0].options.body.get('message'), calls[0].options.body.get('attachment').type], ['true', null, 'audio/webm']);
  let [message] = await thread(ana, id);
  assert.deepEqual([message.type, message.content, message.attachments[0].voice, message.attachments[0].mime], ['audio', null, true, 'audio/webm']);
  await pass();
  providerId = 'wamid.doc1';
  assert.deepEqual((await post(ana, id, form(sample.pdf, 'Exame: Thor/2026.pdf', { caption: 'Segue' }))).body, { status: 'accepted' });
  assert.equal(calls[1].options.body.get('attachment').name, 'Exame Thor 2026.pdf');
  assert.equal(calls[1].options.body.get('voiceNote'), null);
  [message] = await thread(ana, id);
  assert.deepEqual([message.type, message.attachments[0].type, message.attachments[0].filename], ['document', 'document', 'Exame Thor 2026.pdf']);
  await echo(1, 'wamid.doc1', 'file', 'Segue');
  assert.deepEqual(await review(), []);
  assert.equal((await thread(ana, id))[0].attachments.length, 1);
});

test('media: an echo processed before the provider answer keeps one message and one file', async () => {
  await inbound(2);
  const id = await idOf(2);
  await assume(ana, id);
  const recompressed = pad(b(0xff, 0xd8, 0xff, 0xee), 80);
  remote = () => ({ mime: 'image/jpeg', bytes: recompressed });
  answer = async () => { await echo(2, providerId, 'image', 'Antes'); };
  assert.deepEqual((await post(ana, id, form(sample.jpg, 'a.jpg', { caption: 'Antes' }))).body, { status: 'accepted' });
  const data = await thread(ana, id);
  assert.deepEqual(data.map(m => [m.content, m.from_type, m.attachments.length]), [['Antes', 'human', 1], ['Oi', 'user', 0]]);
  assert.equal(data[0].attachments[0].bytes, 80);
  assert.deepEqual(await review(), []);
});

test('media: an echo still downloading when the clinic copy is stored does not become a conflict', async () => {
  const id = await idOf(2);
  await pass();
  let release, started;
  const gate = new Promise(resolve => { release = resolve; }), downloading = new Promise(resolve => { started = resolve; });
  const slow = createMediaArchive({ ...config.media, accountId, apiKey: env().ZERNIO_API_KEY }, { lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async () => { started(); await gate; const bytes = pad(b(0xff, 0xd8, 0xff, 0xdb), 90); return { status: 200, headers: { 'content-type': 'image/jpeg' }, body: Readable.from([bytes]) }; } });
  const download = slow.download({ accountId, messageId: providerId, attachment: { index: 0, url: 'https://media.example.test/x', filename: null } });
  await downloading;
  const stored = await archive.store({ messageId: providerId, bytes: sample.jpg, mime: 'image/jpeg' });
  release();
  const result = await download;
  assert.deepEqual([result.id, result.sha256, result.bytes], [stored.id, stored.sha256, 64]);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('.part-')), []);
  assert.deepEqual(await archive.store({ messageId: providerId, bytes: sample.png, mime: 'image/png' }), stored);
});

test('media: refusals send nothing more; ambiguity, full disk and lost records never look like "not sent"', async () => {
  const id = await idOf(2);
  const attempt = async () => { await pass(); providerId = 'wamid.' + randomUUID().replaceAll('-', ''); return (await post(ana, id, form(sample.png, 'a.png'))).body; };
  for (const status of [400, 402, 413, 415, 422, 429]) { answer = async () => new Response('{}', { status }); assert.deepEqual(await attempt(), { status: 'rejected' }, String(status)); }
  for (const status of [409, 500, 503]) { answer = async () => new Response('{}', { status }); assert.deepEqual(await attempt(), { status: 'uncertain' }, String(status)); }
  answer = async () => { throw new Error('timeout'); }; assert.deepEqual(await attempt(), { status: 'uncertain' });
  answer = undefined; storeFails = true;
  assert.deepEqual(await attempt(), { status: 'accepted' });
  let [message] = await thread(ana, id);
  assert.deepEqual([message.type, message.attachments.length], ['image', 0]);
  // The echo brings the file that could not be stored.
  storeFails = false; remote = () => ({ mime: 'image/png', bytes: sample.png });
  await echo(2, providerId, 'image');
  [message] = await thread(ana, id);
  assert.deepEqual([message.attachments.length, (await thread(ana, id)).filter(m => m.operation_id === message.operation_id).length], [1, 1]);
  const finish = allowed => owner(`${allowed ? 'GRANT' : 'REVOKE'} EXECUTE ON FUNCTION nina_channels.staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb) ${allowed ? 'TO' : 'FROM'} nina_app`);
  answer = async () => { await finish(false); };
  assert.deepEqual(await attempt(), { status: 'uncertain' });
  await finish(true);
  assert.deepEqual(await review(), []);
});

test('media: a record that does not match the stored bytes is never linked to the conversation', async () => {
  const id = await idOf(2);
  await pass();
  await owner("INSERT INTO nina_channels.media_files(id,account_id,byte_count,sha256,mime) VALUES($1,$2,64,$3,'image/png')", [mediaId(accountId, providerId, 0), accountId, 'f'.repeat(64)]);
  assert.deepEqual((await post(ana, id, form(sample.png, 'a.png', { caption: 'Divergente' }))).body, { status: 'accepted' });
  const [message] = await thread(ana, id);
  assert.deepEqual([message.content, message.attachments], ['Divergente', []]);
});

test('media: only the owner of an open window sends; forms, sizes and origins are strict', async () => {
  const id = await idOf(2);
  await pass();
  const code = async (token, body, target = id) => { const r = await post(token, target, body); return [r.status, r.body.error?.code]; };
  assert.deepEqual(await code(null, form(sample.jpg, 'a.jpg')), [401, 'UNAUTHENTICATED']);
  assert.deepEqual(await code(bia, form(sample.jpg, 'a.jpg')), [409, 'INBOX_OWNERSHIP']);
  assert.deepEqual(await code(ana, form(sample.jpg, 'a.jpg'), randomUUID()), [404, 'NOT_FOUND']);
  assert.deepEqual(await code(ana, form(sample.exe, 'foto.jpg')), [415, 'MEDIA_UNSUPPORTED']);
  assert.deepEqual(await code(ana, form(pad(sample.jpg, 5 * 1024 * 1024 + 1), 'a.jpg')), [413, 'MEDIA_TOO_LARGE']);
  assert.deepEqual(await code(ana, form(pad(sample.pdf, 20 * 1024 * 1024 + 20000), 'a.pdf')), [413, 'MEDIA_TOO_LARGE']);
  for (const body of [form(null), form(sample.jpg, 'a.jpg', { operation: 'x' }), form(sample.jpg, 'a.jpg', { caption: 'x'.repeat(1025) }), form(sample.jpg, 'a.jpg', { caption: 'a\u0000b' }),
    form(sample.webm, 'a.webm', { voice: 'sim' }), form(sample.ogg, 'a.ogg', { caption: 'não cabe em áudio' }), form(sample.jpg, 'a.jpg', { extra: ['file', new File([sample.png], 'b.png')] }),
    form(sample.jpg, 'a.jpg', { extra: ['accountId', 'f'.repeat(24)] }), form(sample.jpg, 'a.jpg', { extra: ['operation_id', randomUUID()] })]) {
    assert.deepEqual(await code(ana, body), [400, 'INBOX_INVALID']);
  }
  const raw = async (body, headers) => (await json(await app(request(ana, `/${id}/media`, body, headers)))).body.error.code;
  assert.equal(await raw('{}', { 'content-type': 'application/json' }), 'FORM_REQUIRED');
  assert.equal(await raw('lixo', { 'content-type': 'multipart/form-data; boundary=x' }), 'INVALID_FORM');
  const foreign = await app(new Request(api + `/v1/inbox/conversations/${id}/media`, { method: 'POST', body: form(sample.jpg, 'a.jpg'), headers: { origin: 'https://evil.example', cookie: 'nina_session=' + ana } }));
  assert.equal(foreign.status, 403);
  await owner("UPDATE nina_clinic.messages SET sent_at=sent_at-interval '25 hours' WHERE from_type='user' AND conversation_id=$1", [id]);
  assert.deepEqual(await code(ana, form(sample.jpg, 'a.jpg')), [409, 'INBOX_WINDOW']);
  assert.equal(calls.length, 0);
});

test('media: at most two uploads are held in memory at once', async () => {
  const ids = [];
  for (const n of [3, 4, 5]) { await inbound(n); const id = await idOf(n); await assume(ana, id); ids.push(id); }
  let release; const gate = new Promise(resolve => { release = resolve; });
  answer = async () => { await gate; };
  const running = ids.slice(0, 2).map(id => post(ana, id, form(sample.jpg, 'a.jpg')));
  while (calls.length < 1) await new Promise(resolve => setTimeout(resolve, 5));
  let timer; const late = new Promise(resolve => { timer = setTimeout(() => resolve({ status: 0, body: {} }), 3000); });
  const third = await Promise.race([post(ana, ids[2], form(sample.jpg, 'a.jpg')), late]);
  clearTimeout(timer); release();
  assert.deepEqual([third.status, third.body.error?.code], [429, 'INBOX_BUSY']);
  const results = await Promise.all(running);
  assert.ok(results.every(r => ['accepted', 'uncertain'].includes(r.body.status)));
  answer = undefined; providerId = 'wamid.after';
  assert.deepEqual((await post(ana, ids[2], form(sample.jpg, 'a.jpg'))).body, { status: 'accepted' });
});

test('media: text grants never open media, which also needs storage and can be closed alone', async () => {
  const signature = 'nina_channels.staff_chat_finish_media(text,text,uuid,uuid,text,text,text,jsonb,jsonb)';
  const id = await idOf(5);
  const flags = async handler => { const { enabled, writable, media } = await list(handler); return [enabled, writable, media]; };
  const build = (overrides = {}, store = archive) => createApp({ db, migrations, config: readConfig({ ...env(), ...overrides }), whatsappFetch: provider, mediaStore: store });
  assert.deepEqual(await flags(build()), [true, true, true]);
  assert.deepEqual(await flags(build({}, null)), [true, true, false]);
  assert.deepEqual(await flags(build({ WHATSAPP_INBOX_WRITES_ENABLED: 'false' })), [true, false, false]);
  await owner(`REVOKE EXECUTE ON FUNCTION ${signature} FROM nina_app`);
  const handler = build();
  assert.deepEqual(await flags(handler), [true, true, false]);
  assert.equal((await post(ana, id, form(sample.jpg, 'a.jpg'), handler)).body.error.code, 'INBOX_MEDIA_DISABLED');
  assert.equal(calls.length, 0);
  await owner(`GRANT EXECUTE ON FUNCTION ${signature} TO nina_app`);
  assert.deepEqual(await flags(handler), [true, true, true]);
  for (const sql of ['INSERT INTO nina_channels.media_files(id) VALUES(gen_random_uuid())', 'INSERT INTO nina_channels.message_files(message_id) VALUES(gen_random_uuid())']) await assert.rejects(db.exec(sql), /permission denied/);
  assert.equal((await db.query(`SELECT nina_channels.staff_chat_finish_media($1,$2,gen_random_uuid(),gen_random_uuid(),'accepted','wamid.x','',$3::jsonb,null) ok`, [accountId, profileId, { kind: 'image' }]))[0].ok, false);
});
