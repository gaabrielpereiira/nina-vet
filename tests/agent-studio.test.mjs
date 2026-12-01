import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { readMigrations, migrate } from '../server/src/migrations.mjs';
import { createApp } from '../server/src/app.mjs';
import { readConfig } from '../server/src/config.mjs';
import { fictionalSettings } from './support/agent-settings-fixture.mjs';

const env = { NODE_ENV: 'production', API_ORIGIN: 'https://api.nina.example.com', FRONTEND_ORIGIN: 'https://nina.example.com',
  DATABASE_URL: 'postgresql://nina_app:synthetic@localhost/nina', AI_TESTS_ENABLED: 'true', GEMINI_API_KEY: 'synthetic-gemini-key-000000', OPENAI_API_KEY: 'sk-synthetic-openai-key-0000' };
const config = readConfig(env), admin = randomUUID(), staff = randomUUID(), token = 'x'.repeat(43), staffToken = 'y'.repeat(43);
const adapter = pg => ({ query: async (sql, args = []) => (await pg.query(sql, args)).rows, exec: sql => pg.exec(sql), transaction: fn => pg.transaction(tx => fn(adapter(tx))) });
const roles = ['runtime-role.sql', 'agent-settings-role.sql', 'clinic-runtime-role.sql', 'agent-studio-role.sql'];
let pg, db, migrations, app, calls, answer;

const call = (path, { who = token, body, raw, method = body === undefined && raw === undefined ? 'GET' : 'POST' } = {}) => app(new Request(config.apiOrigin + path, { method,
  headers: { origin: config.frontendOrigin, ...(who ? { cookie: '__Host-nina_session=' + who } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
  ...(method === 'POST' ? { body: raw ?? JSON.stringify(body) } : {}) }));
const json = async (...args) => { const response = await call(...args); return { status: response.status, body: await response.json() }; };
const studio = async () => (await json('/v1/agent/studio')).body;
const functionCall = (name, args) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name, args } }] } }] });
const owner = async (work) => { await db.exec('RESET ROLE'); try { return await work(); } finally { await db.exec('SET ROLE nina_app'); } };

before(async () => {
  pg = new PGlite(); db = adapter(pg); migrations = await readMigrations(); await migrate(db, migrations);
  for (const file of roles) await db.exec((await readFile(new URL('../server/sql/' + file, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));
});
beforeEach(async () => {
  await db.exec(`RESET ROLE; TRUNCATE nina_auth.sessions,nina_auth.user_roles,nina_auth.users,nina_agent.settings,nina_agent.config_draft,
    nina_agent.config_versions,nina_auth.login_windows,nina_clinic.procedures CASCADE;`);
  for (const [id, role, raw, name] of [[admin, 'admin', token, 'Ana Admin'], [staff, 'user', staffToken, 'Bia Equipe']]) {
    await db.query('INSERT INTO nina_auth.users(id,email,full_name) VALUES($1,$2,$3)', [id, id + '@example.com', name]);
    await db.query('INSERT INTO nina_auth.user_roles VALUES($1,$2)', [id, role]);
    await db.query("INSERT INTO nina_auth.sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash('sha256').update(raw).digest('hex'), id]);
  }
  await db.query(`INSERT INTO nina_agent.settings(payload,source_snapshot_sha256,source_payload_sha256,payload_sha256)
    SELECT p,$2,$2,encode(sha256(convert_to(p::text,'UTF8')),'hex') FROM(SELECT $1::jsonb p) input`, [JSON.stringify(fictionalSettings), 'a'.repeat(64)]);
  await db.query(`INSERT INTO nina_clinic.procedures(name,price_type,price,price_min,price_max,is_active) VALUES
    ('Consulta','fixed',150,NULL,NULL,true),('Castração','range',400,NULL,NULL,true),('Vacina V10','range',NULL,90,120,true),('Antigo','fixed',10,NULL,NULL,false)`);
  calls = []; answer = () => functionCall('reply_to_tutor', { reply: 'Olá! Posso ajudar.' });
  await db.exec('SET ROLE nina_app');
  app = createApp({ db, config, migrations, log: () => {},
    aiFetch: async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body), key: new Headers(init.headers).get('x-goog-api-key') }); return Response.json(answer(calls.at(-1).body)); },
    whatsappFetch: () => { throw new Error('O simulador nunca fala com o WhatsApp'); } });
});
after(async () => { await pg.close(); });

test('agent studio: only administrators open it; the first visit imports the previous settings as version 1', async () => {
  assert.equal((await call('/v1/agent/studio', { who: null })).status, 401);
  assert.equal((await call('/v1/agent/studio', { who: staffToken })).status, 403);
  assert.equal((await call('/v1/agent/studio?x=1')).status, 400);
  const data = await studio();
  assert.deepEqual([data.available, data.writable, data.automatic_replies_enabled, data.appointment_actions_enabled], [true, true, false, false]);
  assert.deepEqual([data.draft.revision, data.draft.based_on, data.published.version, data.published.note, data.published.published_by], [1, 1, 1, 'Importada do sistema anterior', 'Ana Admin']);
  const draft = data.draft.payload;
  assert.equal(draft.prompt, fictionalSettings.system_prompt);
  assert.deepEqual(draft.schedule.week.map(day => day.open ? day.intervals[0].start + '-' + day.intervals[0].end : '-'), ['-', ...Array(6).fill('08:00-22:00')]);
  assert.deepEqual([draft.behavior.delay_min, draft.behavior.delay_max, draft.behavior.split_messages], [1, 3, true]);
  assert.deepEqual(Object.entries(draft.actions).filter(([, action]) => action.enabled).map(([key]) => key), ['handoff']);
  assert.deepEqual([data.changed, data.procedures], [[], { active: 3, priced: 2 }]);
  assert.equal((await studio()).versions.length, 1);
});

test('agent studio: drafts are validated, saved in turns and a stale tab cannot overwrite a colleague', async () => {
  const { draft } = await studio();
  const edited = { ...draft.payload, prompt: 'Novo prompt.', skills: [{ id: 'vacinas', title: 'Vacinas', when: 'Quando perguntarem de vacina', content: 'V10 anual.', enabled: true }] };
  const saved = await json('/v1/agent/studio/draft', { body: { revision: 1, payload: edited } });
  assert.deepEqual([saved.status, saved.body.revision], [200, 2]);
  const after = await studio();
  assert.deepEqual([after.draft.payload.prompt, after.draft.updated_by, after.changed], ['Novo prompt.', 'Ana Admin', ['prompt', 'skills']]);
  const stale = await json('/v1/agent/studio/draft', { body: { revision: 1, payload: draft.payload } });
  assert.deepEqual([stale.status, stale.body.error.code, stale.body.error.current.revision], [409, 'AGENT_DRAFT_CONFLICT', 2]);
  assert.match(stale.body.error.message, /Ana Admin salvou/);
  for (const [change, field] of [[{ prompt: '' }, 'prompt'], [{ prompt: 'api_key: SYNTHETIC0123456789' }, 'prompt'],
    [{ skills: [{ ...edited.skills[0], content: ' ' }] }, 'skills.0.content'], [{ skills: [edited.skills[0], { ...edited.skills[0] }] }, 'skills.1'],
    [{ actions: { ...edited.actions, handoff: { enabled: false, rules: '' } } }, 'actions.handoff'], [{ extra: true }, 'config']]) {
    const refused = await json('/v1/agent/studio/draft', { body: { revision: 2, payload: { ...edited, ...change } } });
    assert.equal(refused.status, 422, field);
    assert.ok(refused.body.error.problems.some(problem => problem.field === field), field);
  }
  assert.equal((await call('/v1/agent/studio/draft', { raw: JSON.stringify({ revision: 2, payload: { ...edited, prompt: 'x'.repeat(700000) } }) })).status, 413);
  assert.equal((await call('/v1/agent/studio/draft', { who: staffToken, body: { revision: 2, payload: edited } })).status, 403);
  assert.equal((await json('/v1/agent/studio/draft', { body: { revision: '2', payload: edited } })).status, 400);
  assert.equal((await studio()).draft.revision, 2);
});

test('agent studio: publishing creates an immutable version; old versions come back only into the draft', async () => {
  const { draft } = await studio();
  const edited = { ...draft.payload, prompt: 'Versão dois.' };
  await json('/v1/agent/studio/draft', { body: { revision: 1, payload: edited } });
  assert.equal((await json('/v1/agent/studio/publish', { body: { revision: 2, note: '' } })).status, 400);
  assert.equal((await json('/v1/agent/studio/publish', { body: { revision: 1, note: 'Ajuste' } })).status, 409);
  const published = await json('/v1/agent/studio/publish', { body: { revision: 2, note: 'Prompt revisado' } });
  assert.deepEqual(published.body, { version: 2, revision: 3 });
  const data = await studio();
  assert.deepEqual([data.published.version, data.draft.based_on, data.changed, data.versions.map(item => item.version)], [2, 2, [], [2, 1]]);
  assert.equal((await json('/v1/agent/studio/publish', { body: { revision: 3, note: 'De novo' } })).body.error.code, 'AGENT_NOTHING_TO_PUBLISH');
  const old = await json('/v1/agent/studio/versions/1');
  assert.deepEqual([old.status, old.body.payload.prompt], [200, fictionalSettings.system_prompt]);
  for (const bad of ['0', '01', 'abc', '99']) assert.ok([400, 404].includes((await call('/v1/agent/studio/versions/' + bad)).status), bad);
  const restored = await json('/v1/agent/studio/restore', { body: { revision: 3, version: 1 } });
  assert.deepEqual([restored.status, restored.body.revision], [200, 4]);
  const back = await studio();
  assert.deepEqual([back.draft.payload.prompt, back.draft.based_on, back.published.version, back.changed], [fictionalSettings.system_prompt, 1, 2, ['prompt']]);
  // The application role can add versions but never rewrite or remove them.
  for (const sql of ["UPDATE nina_agent.config_versions SET note='x'", 'DELETE FROM nina_agent.config_versions', 'DELETE FROM nina_agent.config_draft',
    'TRUNCATE nina_agent.config_versions', 'CREATE TABLE nina_agent.extra(id int)']) await assert.rejects(db.exec(sql), /permission denied/, sql);
  // Without an administrator in the transaction, nothing is visible.
  assert.equal((await db.query('SELECT count(*)::int n FROM nina_agent.config_versions'))[0].n, 0);
  await db.transaction(async tx => { await tx.query("SELECT set_config('nina.user_id',$1,true)", [staff]);
    assert.equal((await tx.query('SELECT count(*)::int n FROM nina_agent.config_draft'))[0].n, 0);
    await assert.rejects(tx.query(`INSERT INTO nina_agent.config_versions(version,payload,payload_sha256,note,published_by) VALUES(9,'{}','x','n',$1)`, [staff])); });
});

test('agent studio: the simulator compiles the edited configuration, never sends and stays inside the quota', async () => {
  const { draft } = await studio();
  const payload = { ...draft.payload, skills: [
    { id: 'vacinas', title: 'Vacinas', when: 'Quando perguntarem de vacina', content: 'A V10 é anual.', enabled: true },
    { id: 'banho', title: 'Banho', when: 'Banho e tosa', content: 'SEGREDO-DESLIGADA', enabled: false }],
    actions: { ...draft.payload.actions, prices: { enabled: true, rules: '' }, appointment: { enabled: true, rules: 'Só de segunda a sexta.' } } };
  answer = () => functionCall('reply_to_tutor', { reply: 'A V10 é anual.\n\nQuer agendar?', skills_used: ['vacinas'] });
  const messages = [{ from: 'tutor', text: 'Oi' }, { from: 'nina', text: 'Olá!' }, { from: 'tutor', text: 'Quanto custa a vacina?' }];
  const result = await json('/v1/agent/simulate', { body: { source: 'editing', payload, at: '2026-12-02T10:00', messages } });
  assert.equal(result.status, 200);
  assert.deepEqual([result.body.parts, result.body.skills_used, result.body.provider_called, result.body.outbound_messages, result.body.schedule.open],
    [['A V10 é anual.', 'Quer agendar?'], [{ id: 'vacinas', title: 'Vacinas' }], true, 0, true]);
  const sent = calls[0].body, instruction = sent.systemInstruction.parts[0].text;
  assert.equal(calls[0].key, 'synthetic-gemini-key-000000');
  assert.ok(instruction.startsWith('Regras fixas da Nina'));
  for (const piece of [fictionalSettings.system_prompt, '### vacinas · Vacinas', 'Consulta: R$', 'Vacina V10: R$', 'Castração: sob consulta', 'Só de segunda a sexta.', 'quarta-feira, 02/12/2026, 10:00'])
    assert.ok(instruction.includes(piece), piece);
  for (const absent of ['SEGREDO-DESLIGADA', 'Antigo']) assert.ok(!instruction.includes(absent), absent);
  assert.deepEqual(sent.contents.map(item => item.role), ['user', 'model', 'user']);
  assert.deepEqual(sent.tools[0].functionDeclarations.map(item => item.name), ['reply_to_tutor', 'request_human_handoff', 'propose_appointment']);
  // A proposal outside opening hours is flagged; unknown skills or fields are refused.
  answer = () => functionCall('propose_appointment', { reply: 'Vou pedir à equipe.', pet_name: 'Luna', date: '2026-12-06', time: '10:00', skills_used: [] });
  const proposal = (await json('/v1/agent/simulate', { body: { source: 'editing', payload, at: '2026-12-02T10:00', messages } })).body;
  assert.deepEqual([proposal.action.name, proposal.action.details.pet_name, proposal.action.warnings], ['propose_appointment', 'Luna', ['O horário proposto está fora do horário de atendimento.']]);
  assert.equal((await json('/v1/agent/simulate', { body: { source: 'editing', payload, at: '2026-12-02T10:00', messages } })).status, 200);
  assert.equal((await json('/v1/agent/simulate', { body: { source: 'editing', payload, at: '2026-12-02T10:00', messages } })).status, 429);
  assert.equal(calls.length, 3);
});

test('agent studio: closed hours follow the clinic rule, and malformed answers or requests stop before anything is shown', async () => {
  const { draft } = await studio();
  const at = '2026-12-06T10:00', messages = [{ from: 'tutor', text: 'Oi' }];
  const silent = { ...draft.payload, schedule: { ...draft.payload.schedule, outside: 'silent' } };
  const quiet = (await json('/v1/agent/simulate', { body: { source: 'editing', payload: silent, at, messages } })).body;
  assert.deepEqual([quiet.reply, quiet.provider_called, quiet.schedule.open], [null, false, false]);
  const fixed = { ...draft.payload, schedule: { ...draft.payload.schedule, outside: 'message', outside_message: 'Voltamos segunda às 8h.' } };
  assert.deepEqual((await json('/v1/agent/simulate', { body: { source: 'editing', payload: fixed, at, messages } })).body.parts, ['Voltamos segunda às 8h.']);
  assert.equal(calls.length, 0);
  // Skills used must exist and be switched on.
  const withSkills = { ...draft.payload, skills: [{ id: 'vacinas', title: 'Vacinas', when: 'vacina', content: 'V10.', enabled: true }, { id: 'banho', title: 'Banho', when: 'banho', content: 'B.', enabled: false }] };
  for (const used of [['outra'], ['banho'], ['vacinas', 'outra']]) {
    answer = () => functionCall('reply_to_tutor', { reply: 'Oi', skills_used: used });
    await db.exec('RESET ROLE; TRUNCATE nina_auth.login_windows; SET ROLE nina_app');
    assert.equal((await json('/v1/agent/simulate', { body: { source: 'editing', payload: withSkills, at: '2026-12-02T10:00', messages } })).status, 502, used.join());
  }
  for (const bad of [functionCall('reply_to_tutor', { reply: 'Oi', skills_used: ['inventada'] }), functionCall('reply_to_tutor', { reply: 'Oi', extra: 1 }),
    functionCall('propose_appointment', { reply: 'Oi', pet_name: 'L', date: '2026-12-06', time: '10:00' }), { candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] }]) {
    answer = () => bad;
    await db.exec('RESET ROLE; TRUNCATE nina_auth.login_windows; SET ROLE nina_app');
    assert.equal((await json('/v1/agent/simulate', { body: { source: 'editing', payload: draft.payload, at: '2026-12-02T10:00', messages } })).status, 502);
  }
  for (const body of [{ source: 'editing', payload: draft.payload, at, messages: [{ from: 'nina', text: 'Oi' }] },
    { source: 'editing', payload: draft.payload, at: '2026-13-01T10:00', messages }, { source: 'outra', payload: null, at, messages },
    { source: 'editing', payload: draft.payload, at, messages: Array(21).fill({ from: 'tutor', text: 'Oi' }) }]) assert.equal((await json('/v1/agent/simulate', { body })).status, 400);
  assert.equal((await json('/v1/agent/simulate', { body: { source: 'editing', payload: { ...draft.payload, prompt: 'senha: 123456789abc' }, at, messages } })).status, 422);
  assert.equal((await call('/v1/agent/simulate', { who: staffToken, body: { source: 'published', payload: null, at, messages } })).status, 403);
  answer = () => functionCall('reply_to_tutor', { reply: 'Versão publicada.' });
  await db.exec('RESET ROLE; TRUNCATE nina_auth.login_windows; SET ROLE nina_app');
  assert.equal((await json('/v1/agent/simulate', { body: { source: 'published', payload: null, at: '2026-12-02T10:00', messages } })).body.reply, 'Versão publicada.');
});

test('agent studio: the chosen AI answers the simulation and versions saved before the choice read as Gemini', async () => {
  const data = await studio();
  assert.deepEqual(data.simulator.providers, { gemini: true, openai: true, anthropic: false });
  assert.deepEqual(data.draft.payload.ai, { provider: 'gemini', model: 'gemini-3.5-flash-lite' });
  const messages = [{ from: 'tutor', text: 'Oi' }], at = '2026-12-02T10:00';
  const gpt = { ...data.draft.payload, ai: { provider: 'openai', model: 'gpt-6.2-sol' } };
  answer = () => ({ id: 'resp_1', model: 'gpt-6.2-sol', status: 'completed', output: [{ type: 'function_call', call_id: 'c', name: 'reply_to_tutor', arguments: JSON.stringify({ reply: 'Oi pelo GPT' }) }] });
  const result = await json('/v1/agent/simulate', { body: { source: 'editing', payload: gpt, at, messages } });
  assert.deepEqual([result.status, result.body.reply, result.body.provider, result.body.model_label], [200, 'Oi pelo GPT', 'openai', 'GPT-6.2 Sol']);
  assert.equal(calls.at(-1).url, 'https://api.openai.com/v1/responses');
  assert.ok(calls.at(-1).body.instructions.startsWith('Regras fixas da Nina'));
  const off = await json('/v1/agent/simulate', { body: { source: 'editing', payload: { ...gpt, ai: { provider: 'anthropic', model: 'claude-opus-5-5' } }, at, messages } });
  assert.deepEqual([off.status, off.body.error.code], [503, 'AGENT_AI_OFF']);
  assert.match(off.body.error.message, /ANTHROPIC_API_KEY/);
  assert.equal(calls.length, 1);
  const mixed = await json('/v1/agent/studio/draft', { body: { revision: data.draft.revision, payload: { ...gpt, ai: { provider: 'openai', model: 'claude-opus-5-5' } } } });
  assert.deepEqual([mixed.status, mixed.body.error.problems[0].field], [422, 'ai.model']);
  // Rows saved before this change have schema 1 and no AI: they read and restore as Gemini.
  await owner(async () => {
    const [{ payload }] = await db.query('SELECT payload FROM nina_agent.config_versions WHERE version=1');
    const { ai, ...old } = payload;
    const legacy = JSON.stringify({ ...old, schema: 1 });
    await db.query("UPDATE nina_agent.config_versions SET payload=$1::text::jsonb,payload_sha256=encode(sha256(convert_to($1::text::jsonb::text,'UTF8')),'hex') WHERE version=1", [legacy]);
    await db.query('UPDATE nina_agent.config_draft SET payload=$1::text::jsonb', [legacy]);
  });
  const again = await studio();
  assert.deepEqual([again.changed, again.draft.payload.schema, again.published.payload.ai.provider], [[], 2, 'gemini']);
  assert.equal((await json('/v1/agent/studio/publish', { body: { revision: again.draft.revision, note: 'Igual' } })).body.error.code, 'AGENT_NOTHING_TO_PUBLISH');
  const restored = await json('/v1/agent/studio/restore', { body: { revision: again.draft.revision, version: 1 } });
  assert.deepEqual([restored.status, restored.body.payload.schema, restored.body.payload.ai.model], [200, 2, 'gemini-3.5-flash-lite']);
});

test('agent studio: JSON goes to the database as text, so every driver stores an object', async () => {
  const source = await readFile(new URL('../server/src/agent-studio.mjs', import.meta.url), 'utf8');
  assert.deepEqual(source.match(/\$\d+::jsonb/g), null);
  assert.ok((source.match(/\$\d+::text::jsonb/g) ?? []).length >= 5);
});

test('agent studio: code published before the 0012 migration stays ready and shows the previous page', async () => {
  const isolated = new PGlite(), staged = adapter(isolated);
  try {
    await migrate(staged, migrations.slice(0, 11));
    for (const file of roles.slice(0, 3)) await staged.exec((await readFile(new URL('../server/sql/' + file, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));
    await staged.query('INSERT INTO nina_auth.users(id,email) VALUES($1,$2)', [admin, 'admin@example.com']); await staged.query("INSERT INTO nina_auth.user_roles VALUES($1,'admin')", [admin]);
    await staged.query("INSERT INTO nina_auth.sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash('sha256').update(token).digest('hex'), admin]);
    await staged.exec('SET ROLE nina_app');
    const handle = createApp({ db: staged, config, migrations });
    const get = path => handle(new Request(config.apiOrigin + path, { headers: { origin: config.frontendOrigin, cookie: '__Host-nina_session=' + token } }));
    assert.equal((await get('/readyz')).status, 200);
    assert.deepEqual(await (await get('/v1/agent/studio')).json(), { available: false, writable: false, automatic_replies_enabled: false, appointment_actions_enabled: false });
  } finally { await isolated.close(); }
});
