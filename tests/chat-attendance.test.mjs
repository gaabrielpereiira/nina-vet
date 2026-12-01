import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../server/src/app.mjs';
import { readConfig } from '../server/src/config.mjs';
import { createChannelWorker } from '../server/src/channel-worker.mjs';
import { migrate, readMigrations } from '../server/src/migrations.mjs';

// Atendimento (0013): chave da Nina nova, quem atende cada conversa e arquivo.
// O envio fica desligado em todo o arquivo: nada aqui depende de mandar mensagem.
const adapter = pg => ({ query: async (sql, args = []) => (await pg.query(sql, args)).rows,
  exec: sql => pg.exec(sql), transaction: fn => pg.transaction(tx => fn(adapter(tx))) });
const accountId = 'a'.repeat(24), profileId = 'b'.repeat(24), api = 'https://api.nina.example.test', origin = 'https://nina.example.test';
const env = { NODE_ENV: 'test', DATABASE_URL: 'postgresql://nina_app@localhost/nina', FRONTEND_ORIGIN: origin, API_ORIGIN: api,
  CHANNEL_PROCESSING_ENABLED: 'true', MEDIA_ENABLED: 'true', MEDIA_STORAGE_DIR: '/tmp/nina-attendance-fixture', ZERNIO_WEBHOOK_ENABLED: 'true', ZERNIO_ACCOUNT_ID: accountId, ZERNIO_PROFILE_ID: profileId,
  ZERNIO_WEBHOOK_SECRET: 'fixture-'.repeat(8), ZERNIO_API_KEY: 'fixture-key-'.repeat(5), EMAIL_ENCRYPTION_KEY: 'a'.repeat(64),
  WHATSAPP_INBOX_ENABLED: 'true', WHATSAPP_INBOX_WRITES_ENABLED: 'false' };
const config = readConfig(env);
let pg, db, app, ana, bia, chefe;
const owner = async (sql, args) => { await db.exec('RESET ROLE'); try { return await db.query(sql, args); } finally { await db.exec('SET ROLE nina_app'); } };
async function user(name, role = 'user') {
  const id = randomUUID(), token = randomBytes(32).toString('base64url');
  await db.query('INSERT INTO nina_auth.users(id,email,full_name) VALUES($1,$2,$3)', [id, id + '@example.test', name]);
  await db.query('INSERT INTO nina_auth.user_roles(user_id,role) VALUES($1,$2)', [id, role]);
  await db.query("INSERT INTO nina_auth.sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')", [id, createHash('sha256').update(token).digest('hex')]);
  return token;
}
async function deliver(event) {
  const body = JSON.stringify({ id: randomUUID(), timestamp: new Date().toISOString(), account: { accountId, profileId, platform: 'whatsapp' }, ...event });
  const response = await app(new Request(api + '/v1/webhooks/zernio', { method: 'POST', body, headers: { 'content-type': 'application/json',
    'x-zernio-signature': createHmac('sha256', env.ZERNIO_WEBHOOK_SECRET).update(body).digest('hex') } }));
  assert.equal(response.status, 200);
  const worker = createChannelWorker({ db, config, archive: { download() { throw Error('unexpected attachment'); } } });
  while (await worker.runOnce());
}
const conversation = n => String(n).repeat(24);
const inbound = (n, text, sentAt = new Date().toISOString()) => deliver({ event: 'message.received', conversation: { id: conversation(n) }, message: { platform: 'whatsapp',
  platformMessageId: 'wamid.in' + randomUUID().replaceAll('-', ''), conversationId: conversation(n), direction: 'incoming', sentAt,
  text, attachments: [], sender: { id: 'peer-' + n, phoneNumber: '+551199990000' + n, name: 'Tutor ' + n } } });
async function call(token, path, body) {
  const response = await app(new Request(api + path, { method: body === undefined ? 'GET' : 'POST', headers: { origin, 'content-type': 'application/json',
    ...(token ? { cookie: 'nina_session=' + token } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  return { status: response.status, body: await response.json() };
}
const page = (token, filter = 'all') => call(token, '/v1/inbox/conversations?filter=' + filter).then(result => result.body);
const names = async (token, filter) => (await page(token, filter)).data.map(item => item.name);
const idOf = async n => (await owner('SELECT c.id FROM nina_clinic.conversations c JOIN nina_clinic.contacts t ON t.id=c.contact_id WHERE t.name=$1', ['Tutor ' + n]))[0].id;
const attend = (token, id, mode) => call(token, `/v1/inbox/conversations/${id}/attendance`, { mode });
const archive = (token, id, archived) => call(token, `/v1/inbox/conversations/${id}/archive`, { archived });
const thread = async (token, id) => (await call(token, '/v1/inbox/conversations/' + id)).body;
const roleFile = async file => db.exec((await readFile(new URL(`../server/sql/${file}.sql`, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));

before(async () => {
  pg = new PGlite(); db = adapter(pg);
  const migrations = await readMigrations(); await migrate(db, migrations);
  for (const file of ['runtime-role', 'clinic-runtime-role', 'clinic-write-role', 'zernio-inbox-role', 'channel-processing-role',
    'staff-inbox-role', 'chat-role', 'agent-settings-role', 'agent-studio-role']) await roleFile(file);
  ana = await user('Ana Fictícia'); bia = await user('Bia Fictícia'); chefe = await user('Chefe Fictícia', 'admin');
  await db.query('INSERT INTO nina_channels.processor_scope(account_id,profile_id) VALUES($1,$2)', [accountId, profileId]);
  await db.exec('SET ROLE nina_app');
  app = createApp({ db, migrations, config, whatsappFetch: () => { throw new Error('Nenhuma mensagem é enviada nestes testes'); } });
});
after(async () => { await pg.close(); });

test('attendance: before its grants the chat keeps the previous behaviour, and picks them up without a restart', async () => {
  assert.equal((await app(new Request(api + '/readyz'))).status, 200);
  await inbound(1, 'Oi');
  const before = await page(ana);
  assert.deepEqual([before.enabled, before.writable, before.attendance, before.nina_on], [true, false, false, null]);
  assert.equal(before.data[0].mode, undefined);
  assert.equal((await call(ana, '/v1/inbox/conversations?filter=archived')).status, 400);
  const id = await idOf(1);
  const refused = await attend(ana, id, 'human');
  assert.deepEqual([refused.status, refused.body.error.code], [409, 'INBOX_ATTENDANCE_DISABLED']);
  assert.equal((await call(chefe, '/v1/agent/studio')).body.automation, null);
  assert.equal((await call(chefe, '/v1/agent/automation', { enabled: true })).status, 503);
  await db.exec('RESET ROLE'); await roleFile('attendance-role'); await db.exec('SET ROLE nina_app');
  const after = await page(ana);
  assert.deepEqual([after.attendance, after.nina_on, after.writable], [true, false, false]);
  // Conversa nova chega com a equipe, sem responsável.
  assert.deepEqual([after.data[0].mode, after.data[0].assignee, after.data[0].archived_at], ['human', null, null]);
});

test('attendance: take over, hand back to the queue or to the Nina; another person\'s conversation does not change hands', async () => {
  const id = await idOf(1);
  assert.deepEqual(await names(ana, 'unassigned'), ['Tutor 1']);
  assert.equal((await attend(ana, id, 'human')).status, 200);
  let view = await thread(bia, id);
  assert.deepEqual([view.conversation.mode, view.conversation.assignee, view.conversation.assigned_to_me, view.attendance], ['human', 'Ana Fictícia', false, true]);
  for (const mode of ['human', 'queue', 'nina']) {
    const conflict = await attend(bia, id, mode);
    assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'INBOX_OWNERSHIP']);
  }
  assert.deepEqual(await names(ana, 'mine'), ['Tutor 1']);
  assert.equal((await attend(ana, id, 'nina')).status, 200);
  view = await thread(ana, id);
  assert.deepEqual([view.conversation.mode, view.conversation.assignee, view.nina_on], ['nina', null, false]);
  assert.deepEqual([await names(ana, 'nina'), await names(ana, 'unassigned'), await names(ana, 'mine')], [['Tutor 1'], [], []]);
  const [row] = await owner('SELECT status,ai_paused,assigned_user_id,ai_paused_reason FROM nina_clinic.conversations WHERE id=$1', [id]);
  assert.deepEqual(row, { status: 'nina', ai_paused: false, assigned_user_id: null, ai_paused_reason: null });
  // Da Nina para a fila da equipe, sem responsável.
  assert.equal((await attend(bia, id, 'queue')).status, 200);
  assert.deepEqual([(await thread(ana, id)).conversation.mode, await names(ana, 'unassigned')], ['human', ['Tutor 1']]);
  for (const body of [{ mode: 'robo' }, { mode: 'nina', extra: 1 }, {}]) {
    assert.equal((await call(ana, `/v1/inbox/conversations/${id}/attendance`, body)).status, 400);
  }
  assert.equal((await attend(ana, randomUUID(), 'human')).status, 404);
  assert.equal((await attend(null, id, 'human')).status, 401);
});

test('attendance: archived conversations leave the list, open read-only and come back when the tutor writes again', async () => {
  const id = await idOf(1);
  assert.equal((await attend(ana, id, 'human')).status, 200);
  const blocked = await archive(bia, id, true);
  assert.deepEqual([blocked.status, blocked.body.error.code], [409, 'INBOX_OWNERSHIP']);
  assert.equal((await archive(ana, id, true)).status, 200);
  assert.equal((await archive(ana, id, true)).status, 200, 'arquivar de novo não muda nada');
  assert.deepEqual([await names(ana), await names(ana, 'mine'), await names(ana, 'archived')], [[], [], ['Tutor 1']]);
  const archivedRow = (await page(ana, 'archived')).data[0];
  assert.deepEqual([archivedRow.unread, archivedRow.mode, typeof archivedRow.archived_at], [0, 'human', 'string']);
  const view = await thread(bia, id);
  assert.deepEqual([view.conversation.archived_by, view.data.length > 0], ['Ana Fictícia', true]);
  const locked = await attend(ana, id, 'nina');
  assert.deepEqual([locked.status, locked.body.error.code], [409, 'INBOX_ARCHIVED']);
  assert.equal((await call(ana, '/v1/inbox/unread')).body.conversations, 0);
  // Qualquer pessoa da equipe desarquiva; quem atendia continua o mesmo.
  assert.equal((await archive(bia, id, false)).status, 200);
  assert.deepEqual([await names(ana, 'mine'), (await thread(ana, id)).conversation.archived_at], [['Tutor 1'], null]);
  assert.equal((await archive(ana, id, true)).status, 200);
  // Histórico antigo importado depois não reabre; mensagem nova do tutor reabre.
  await inbound(1, 'Mensagem antiga', new Date(Date.now() - 86400000).toISOString());
  assert.deepEqual(await names(ana, 'archived'), ['Tutor 1']);
  await inbound(1, 'Voltei!');
  assert.deepEqual([await names(ana, 'archived'), await names(ana, 'mine')], [[], ['Tutor 1']]);
  // Oi, a mensagem antiga (chegou agora) e Voltei!: as não lidas contam pela chegada.
  assert.equal((await row1Unread(ana)), 3);
  assert.equal((await call(ana, `/v1/inbox/conversations/${id}/archive`, { archived: 'sim' })).status, 400);
});
const row1Unread = async token => (await page(token)).data.find(item => item.name === 'Tutor 1').unread;

test('attendance: only administrators switch the new Nina on and off; the team only sees the state', async () => {
  let studio = (await call(chefe, '/v1/agent/studio')).body;
  assert.deepEqual([studio.automation, studio.automatic_replies_enabled], [{ enabled: false, updated_at: studio.automation.updated_at, updated_by: null }, false]);
  const denied = await call(ana, '/v1/agent/automation', { enabled: true });
  assert.equal(denied.status, 403);
  for (const body of [{ enabled: 'true' }, { enabled: true, extra: 1 }, {}]) assert.equal((await call(chefe, '/v1/agent/automation', body)).status, 400);
  const on = await call(chefe, '/v1/agent/automation', { enabled: true });
  assert.deepEqual([on.status, on.body.enabled, on.body.updated_by], [200, true, 'Chefe Fictícia']);
  assert.equal((await page(ana)).nina_on, true);
  studio = (await call(chefe, '/v1/agent/studio')).body;
  assert.deepEqual([studio.automation.enabled, studio.automation.updated_by, studio.automatic_replies_enabled], [true, 'Chefe Fictícia', false]);
  // A equipe não lê nem muda a tabela da chave diretamente.
  await db.query("SELECT set_config('nina.user_id',(SELECT user_id::text FROM nina_auth.user_roles WHERE role='user' LIMIT 1),false)");
  assert.deepEqual(await db.query('SELECT enabled FROM nina_agent.automation'), []);
  await db.query("SELECT set_config('nina.user_id','',false)");
  assert.equal((await call(chefe, '/v1/agent/automation', { enabled: false })).body.enabled, false);
  assert.equal((await page(bia)).nina_on, false);
  assert.deepEqual(await owner("SELECT count(*)::int AS sent FROM nina_channels.inbox_replies"), [{ sent: 0 }]);
});
