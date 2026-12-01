import test, { before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { busyFromEvents, clinicTime, freeRanges, isFree, readAgenda } from '../server/src/agenda-availability.mjs';
import { createVetsoftAgenda } from '../server/src/vetsoft-agenda.mjs';
import { availabilityText, defaultConfig } from '../server/src/agent-config.mjs';
import { readMigrations, migrate } from '../server/src/migrations.mjs';
import { createApp } from '../server/src/app.mjs';
import { readConfig } from '../server/src/config.mjs';

const week = (start = '08:00', end = '18:00') => ({ week: [0, 1, 2, 3, 4, 5, 6].map(day => day === 0 ? { open: false, intervals: [] } : { open: true, intervals: [{ start, end }] }), exceptions: [] });

test('agenda: VetSoft times become clinic times; naive times are already local', () => {
  assert.deepEqual(clinicTime('2026-12-03 09:30:00'), { date: '2026-12-03', minutes: 570 });
  assert.deepEqual(clinicTime('2026-12-03T12:30:00Z'), { date: '2026-12-03', minutes: 570 });
  assert.deepEqual(clinicTime('2026-12-04T01:00:00-03:00'), { date: '2026-12-04', minutes: 60 });
  assert.deepEqual(clinicTime('2026-12-04T02:00:00Z'), { date: '2026-12-03', minutes: 1380 });
  for (const bad of ['2026-02-30 10:00', '2026-12-03 25:00', 'amanhã', null, 12]) assert.equal(clinicTime(bad), null);
});

test('agenda: busy intervals keep only start and end; cancelled events free the slot; date-only blocks the day', () => {
  const busy = busyFromEvents([
    { cod_evento: 1, dat_evento: '2026-12-03 09:00:00', dat_termino: '2026-12-03 10:00:00', nom_cliente: 'Tutora Real', nom_animal: 'Rex' },
    { cod_evento: 2, dat_evento: '2026-12-03 11:00:00', sit_evento: 'Cancelado' },
    { cod_evento: 3, dat_evento: '2026-12-03 14:00:00' },
    { cod_evento: 4, dat_inicio: '2026-12-04', hor_inicio: '15:30', hor_fim: '16:30' },
    { cod_evento: 5, dat_evento: '2026-12-05' },
    { cod_evento: 6, dat_evento: '2026-12-06 23:00:00', dat_termino: '2026-12-07 01:00:00' },
  ]);
  assert.deepEqual(busy, [
    { date: '2026-12-03', start: 540, end: 600 }, { date: '2026-12-03', start: 840, end: 870 },
    { date: '2026-12-04', start: 930, end: 990 }, { date: '2026-12-05', start: 0, end: 1440 }, { date: '2026-12-06', start: 1380, end: 1440 }]);
  assert.ok(!JSON.stringify(busy).includes('Rex') && !JSON.stringify(busy).includes('Tutora'));
  // O que não dá para ler é contado, nunca tratado como livre.
  assert.equal(readAgenda([{ cod_evento: 7, dat_evento: 'quinta de manhã' }, null, 'texto', { cod_evento: 8, inicio: '2026-12-03 10:00' }, { sit_evento: 'Cancelado' }]).unreadable, 4);
});

test('agenda: free ranges follow opening hours, skip closed days, start an hour from now and avoid any booking', () => {
  const schedule = week();
  schedule.exceptions.push({ date: '2026-12-05', label: 'Feriado', open: false, intervals: [] });
  const busy = [{ date: '2026-12-03', start: 840, end: 900 }, { date: '2026-12-04', start: 600, end: 615 }];
  // Quinta, 03/12, 10:10: hoje só a partir das 11:30 (uma hora depois, no bloco de meia hora).
  const days = freeRanges(schedule, busy, { date: '2026-12-03', minutes: 610, weekday: 4 });
  assert.deepEqual(days.map(day => day.date), ['2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09']);
  assert.deepEqual(days[0].ranges, [{ start: '11:30', end: '14:00' }, { start: '15:00', end: '18:00' }]);
  // Um evento de 15 minutos ocupa o bloco inteiro das 10:00.
  assert.deepEqual(days[1].ranges, [{ start: '08:00', end: '10:00' }, { start: '10:30', end: '18:00' }]);
  const availability = { status: 'ok', slot: 30, lookahead: 7, days, checked: { date: '2026-12-03', minutes: 610 } };
  assert.deepEqual([isFree(availability, '2026-12-03', '13:30'), isFree(availability, '2026-12-03', '14:00'), isFree(availability, '2026-12-04', '17:45'),
    isFree(availability, '2026-12-05', '09:00')], [true, false, false, false]);
  const text = availabilityText(availability);
  assert.match(text, /## Agenda \(VetSoft, consultada às 10:10 de 03\/12\)/);
  assert.match(text, /- quinta-feira, 03\/12: 11:30–14:00, 15:00–18:00/);
  assert.match(availabilityText({ status: 'unavailable' }), /Não sugira horários/);
  assert.match(availabilityText({ ...availability, days: [] }), /Não há horário livre nos próximos 7 dias/);
});

const vetsoft = { enabled: true, tenant: 'clinica-teste', email: 'agenda@example.com', password: 'senha-ficticia' };
function fakeVetsoft(events, { pages = null, failAgenda = null } = {}) {
  const calls = [];
  const fetcher = async (url, init) => {
    const target = new URL(url);
    calls.push({ path: target.pathname, query: Object.fromEntries(target.searchParams), method: init.method, redirect: init.redirect, auth: init.headers.authorization ?? null, tenant: init.headers['X-Tenant'] });
    if (target.pathname === '/login') return Response.json({ access_token: 'token-' + calls.length, token_type: 'bearer', expires_in: 3600 });
    if (failAgenda) { const status = failAgenda(calls); if (status) return new Response('{}', { status, headers: { 'content-type': 'application/json' } }); }
    const page = Number(target.searchParams.get('page'));
    if (pages) return Response.json({ data: pages[page - 1] ?? [], meta: { last_page: pages.length } });
    return Response.json({ data: events });
  };
  return { calls, fetcher };
}

test('agenda: VetSoft is only read, the token is reused, answers are kept five minutes and failures never invent slots', async () => {
  let clock = Date.parse('2026-12-03T13:00:00Z');
  const events = [{ cod_evento: 1, dat_evento: '2026-12-03 15:00:00', dat_termino: '2026-12-03 16:00:00', nom_cliente: 'Tutora Real' }];
  const { calls, fetcher } = fakeVetsoft(events);
  const logins = [];
  const agenda = createVetsoftAgenda(vetsoft, fetcher, () => {}, { now: () => clock, loginLimit: async () => logins.push(1) });
  const first = await agenda('2026-12-03', '2026-12-09');
  assert.deepEqual(first.busy, [{ date: '2026-12-03', start: 900, end: 960 }]);
  assert.deepEqual(calls.map(call => [call.method, call.path, call.redirect, call.tenant]), [['POST', '/login', 'error', 'clinica-teste'], ['GET', '/agenda', 'error', 'clinica-teste']]);
  assert.deepEqual(calls[1].query, { dat_inicio: '2026-12-03', dat_fim: '2026-12-09', dat_evento_inicio: '2026-12-03', dat_evento_fim: '2026-12-09', per_page: '100', page: '1' });
  assert.equal(calls[1].auth, 'Bearer token-1');
  await agenda('2026-12-03', '2026-12-09');
  assert.equal(calls.length, 2, 'dentro de 5 minutos a resposta guardada vale');
  clock += 6 * 60_000;
  await agenda('2026-12-03', '2026-12-09');
  assert.deepEqual([calls.length, calls[2].path, calls[2].auth, logins.length], [3, '/agenda', 'Bearer token-1', 1]);
  // Paginação de verdade, e agenda que não cabe em 5 páginas não vale.
  const full = Array.from({ length: 100 }, (_, i) => ({ cod_evento: i, dat_evento: '2026-12-04 08:00:00' }));
  const paged = fakeVetsoft([], { pages: [full, [{ cod_evento: 999, dat_evento: '2026-12-04 09:00:00' }]] });
  const two = await createVetsoftAgenda(vetsoft, paged.fetcher, () => {}, { now: () => clock })('2026-12-03', '2026-12-09');
  assert.deepEqual([paged.calls.filter(call => call.path === '/agenda').length, two.busy.length], [2, 101]);
  const huge = fakeVetsoft([], { pages: Array(6).fill(full) });
  await assert.rejects(createVetsoftAgenda(vetsoft, huge.fetcher, () => {}, { now: () => clock })('2026-12-03', '2026-12-09'), { code: 'VETSOFT_AGENDA_TOO_LARGE' });
  // Token recusado: um novo login e de novo a consulta.
  const expired = fakeVetsoft(events, { failAgenda: list => list.filter(call => call.path === '/agenda').length === 1 ? 401 : null });
  await createVetsoftAgenda(vetsoft, expired.fetcher, () => {}, { now: () => clock })('2026-12-03', '2026-12-09');
  assert.deepEqual(expired.calls.map(call => call.path), ['/login', '/agenda', '/login', '/agenda']);
  for (const [status, code] of [[403, 'VETSOFT_ACCESS_DENIED'], [429, 'VETSOFT_PROVIDER_LIMIT'], [500, 'VETSOFT_UNAVAILABLE']]) {
    await assert.rejects(createVetsoftAgenda(vetsoft, fakeVetsoft([], { failAgenda: () => status }).fetcher, () => {}, { now: () => clock })('2026-12-03', '2026-12-09'), { code });
  }
  const limited = createVetsoftAgenda(vetsoft, fetcher, () => {}, { now: () => clock, loginLimit: async () => { throw Object.assign(new Error('x'), { code: 'TOO_MANY_ATTEMPTS', retryAfter: 60 }); } });
  await assert.rejects(limited('2026-12-03', '2026-12-09'), { code: 'VETSOFT_PROVIDER_LIMIT' });
  await assert.rejects(createVetsoftAgenda({ enabled: false }, fetcher)('2026-12-03', '2026-12-09'), { code: 'VETSOFT_OFF' });
  const odd = fakeVetsoft([{ cod_evento: 1, inicio: '2026-12-03 10:00' }]);
  await assert.rejects(createVetsoftAgenda(vetsoft, odd.fetcher, () => {}, { now: () => clock })('2026-12-03', '2026-12-09'), { code: 'VETSOFT_AGENDA_FORMAT' });
});

// Simulador com a agenda: a Nina recebe as faixas livres, e o servidor avisa quando ela propõe um horário ocupado.
const env = { NODE_ENV: 'production', API_ORIGIN: 'https://api.nina.example.com', FRONTEND_ORIGIN: 'https://nina.example.com',
  DATABASE_URL: 'postgresql://nina_app:synthetic@localhost/nina', AI_TESTS_ENABLED: 'true', GEMINI_API_KEY: 'synthetic-gemini-key-000000',
  VETSOFT_READ_ONLY_ENABLED: 'true', VETSOFT_TENANT: 'clinica-teste', VETSOFT_EMAIL: 'agenda@example.com', VETSOFT_PASSWORD_BASE64: Buffer.from('senha-ficticia').toString('base64') };
const adapter = pg => ({ query: async (sql, args = []) => (await pg.query(sql, args)).rows, exec: sql => pg.exec(sql), transaction: fn => pg.transaction(tx => fn(adapter(tx))) });
const admin = randomUUID(), token = 'z'.repeat(43);
let pg, db, migrations, answer, prompts, vetsoftCalls, agendaEvents;
const app = (config, extra = {}) => createApp({ db, config, migrations, log: () => {},
  aiFetch: async (url, init) => { const body = JSON.parse(init.body); prompts.push(body.systemInstruction.parts[0].text); return Response.json(answer()); },
  vetsoftFetch: async (url, init) => { vetsoftCalls.push(new URL(url).pathname + ':' + init.method); return new URL(url).pathname === '/login'
    ? Response.json({ access_token: 'token', token_type: 'bearer', expires_in: 3600 }) : Response.json({ data: agendaEvents }); },
  whatsappFetch: () => { throw new Error('nada é enviado'); }, ...extra });
const post = (handler, path, body) => handler(new Request('https://api.nina.example.com' + path, { method: 'POST',
  headers: { origin: 'https://nina.example.com', cookie: '__Host-nina_session=' + token, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  .then(async response => ({ status: response.status, body: await response.json() }));
const call = (name, args) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name, args } }] } }] });

before(async () => {
  pg = new PGlite(); db = adapter(pg); migrations = await readMigrations(); await migrate(db, migrations);
  for (const file of ['runtime-role.sql', 'agent-settings-role.sql', 'clinic-runtime-role.sql', 'agent-studio-role.sql']) {
    await db.exec((await readFile(new URL('../server/sql/' + file, import.meta.url), 'utf8')).replace('ON DATABASE nina TO', 'ON DATABASE postgres TO'));
  }
  await db.query('INSERT INTO nina_auth.users(id,email,full_name) VALUES($1,$2,$3)', [admin, admin + '@example.com', 'Ana Admin']);
  await db.query("INSERT INTO nina_auth.user_roles VALUES($1,'admin')", [admin]);
  await db.query("INSERT INTO nina_auth.sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '1 day')", [createHash('sha256').update(token).digest('hex'), admin]);
  await db.exec('SET ROLE nina_app');
});
// O simulador permite 3 testes por minuto: cada teste começa com a cota zerada.
beforeEach(async () => { await db.exec('RESET ROLE; DELETE FROM nina_auth.login_windows; SET ROLE nina_app'); prompts = []; vetsoftCalls = []; agendaEvents = [{ cod_evento: 1, dat_evento: '2026-12-03 15:00:00', dat_termino: '2026-12-03 16:00:00', nom_cliente: 'Tutora Real', nom_animal: 'Rex' }]; });
after(async () => { await pg.close(); });

test('agenda: the simulator gives the Nina the free slots and flags a busy proposal; nothing is written anywhere', async () => {
  const handler = app(readConfig(env));
  const agent = defaultConfig();
  agent.schedule = { ...agent.schedule, ...week() };
  agent.actions.appointment.enabled = true;
  const messages = [{ from: 'tutor', text: 'Quero marcar consulta para o Rex' }];
  answer = () => call('request_human_handoff', { reply: 'Tenho quinta às 15h ou sexta às 10h. Vou chamar a equipe para confirmar.', reason: 'Agendamento', urgent: false });
  const result = await post(handler, '/v1/agent/simulate', { source: 'editing', payload: agent, at: '2026-12-03T10:00', messages });
  assert.equal(result.status, 200);
  assert.deepEqual([result.body.availability.status, result.body.availability.days[0]], ['ok', { date: '2026-12-03', ranges: [{ start: '11:00', end: '15:00' }, { start: '16:00', end: '18:00' }] }]);
  assert.match(prompts[0], /## Agenda \(VetSoft, consultada às/);
  assert.match(prompts[0], /- quinta-feira, 03\/12: 11:00–15:00, 16:00–18:00/);
  assert.ok(!prompts[0].includes('Rex') || prompts[0].indexOf('Rex') > prompts[0].indexOf('Quero'), 'nomes da agenda não vão para a IA');
  assert.ok(!prompts[0].includes('Tutora Real'));
  assert.deepEqual(vetsoftCalls, ['/login:POST', '/agenda:GET']);
  // Propor um horário ocupado gera aviso.
  answer = () => call('propose_appointment', { reply: 'Posso sugerir quinta às 15h?', pet_name: 'Rex', date: '2026-12-03', time: '15:00', service: '' });
  const busy = await post(handler, '/v1/agent/simulate', { source: 'editing', payload: agent, at: '2026-12-03T10:00', messages });
  assert.deepEqual(busy.body.action.warnings, ['O horário proposto não está livre na agenda do VetSoft.']);
  assert.deepEqual(vetsoftCalls, ['/login:POST', '/agenda:GET'], 'a segunda simulação usa a agenda guardada');
  // Pré-visualização na tela, sem IA.
  const preview = await post(handler, '/v1/agent/availability', { payload: agent });
  assert.deepEqual([preview.status, preview.body.status, preview.body.days.length > 0], [200, 'ok', true]);
  // Sem ação de agenda ligada, a agenda nem é consultada.
  agent.actions.appointment.enabled = false;
  await post(handler, '/v1/agent/simulate', { source: 'editing', payload: agent, at: '2026-12-03T10:00', messages: [{ from: 'tutor', text: 'Oi' }] });
  assert.ok(!prompts.at(-1).includes('## Agenda'));
});

test('agenda: with the VetSoft off or failing, the Nina is told not to suggest times', async () => {
  const agent = defaultConfig();
  agent.actions.appointment.enabled = true;
  answer = () => call('request_human_handoff', { reply: 'Qual dia e período ficam melhor? Vou chamar a equipe.', reason: 'Agendamento', urgent: false });
  const { VETSOFT_READ_ONLY_ENABLED, ...off } = env;
  const result = await post(app(readConfig(off)), '/v1/agent/simulate', { source: 'editing', payload: agent, at: null, messages: [{ from: 'tutor', text: 'Quero marcar' }] });
  assert.deepEqual([result.status, result.body.availability.status], [200, 'off']);
  assert.match(prompts[0], /A agenda do VetSoft não pôde ser consultada agora. Não sugira horários/);
  assert.deepEqual(vetsoftCalls, []);
  const failing = app(readConfig(env), { vetsoftFetch: async () => new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } }) });
  const down = await post(failing, '/v1/agent/simulate', { source: 'editing', payload: agent, at: null, messages: [{ from: 'tutor', text: 'Quero marcar' }] });
  assert.deepEqual([down.status, down.body.availability.status, down.body.availability.message], [200, 'unavailable', 'A conexão com o VetSoft está temporariamente indisponível.']);
});
