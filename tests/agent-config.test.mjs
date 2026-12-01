import test from 'node:test';
import assert from 'node:assert/strict';
import { changedSections, checkAgentConfig, clinicClock, clockFromLocal, compileInstruction, configFromLegacy, defaultConfig, fixedRules,
  priceText, scheduleStatus, splitReply, stableJson, validateAgentConfig, AgentConfigError } from '../server/src/agent-config.mjs';
import { fictionalSettings } from './support/agent-settings-fixture.mjs';
import { actionDetails, localInput, moveItem, newSkillId, problemsUnder, simulationMessages, tabOf } from '../src/native/agent-studio-logic.ts';

const base = () => configFromLegacy(fictionalSettings);
const field = (config, name) => checkAgentConfig(config).problems.find(problem => problem.field === name)?.message;

test('agent config: the previous settings become a valid first version and the defaults are valid too', () => {
  const config = validateAgentConfig(base());
  assert.equal(config.prompt, fictionalSettings.system_prompt);
  assert.deepEqual(config.schedule.week.map(day => day.open), [false, true, true, true, true, true, true]);
  assert.deepEqual([config.behavior.delay_min, config.behavior.delay_max], [1, 3]);
  assert.match(config.actions.handoff.rules, /agendamento/);
  assert.ok(validateAgentConfig(defaultConfig()));
  // Broken legacy values fall back to safe defaults instead of failing.
  const odd = configFromLegacy({ ...fictionalSettings, business_hours_start: '25:00', business_days: [], response_delay_min: -5, response_delay_max: 'x' });
  assert.deepEqual([odd.schedule.week[1].intervals[0], odd.behavior.delay_min, odd.behavior.delay_max], [{ start: '08:00', end: '18:00' }, 0, 0]);
  assert.ok(validateAgentConfig(odd));
  assert.deepEqual(configFromLegacy(null), defaultConfig());
});

test('agent config: every field is checked, problems point to the field and nothing unexpected is kept', () => {
  const config = base();
  const cases = [
    [{ prompt: '   ' }, 'prompt'], [{ prompt: 'x'.repeat(40001) }, 'prompt'], [{ prompt: 'ok\u0007' }, 'prompt'], [{ prompt: 'Bearer abcdefghijklmnop' }, 'prompt'],
    [{ identity: { ...config.identity, assistant_name: 'Ni\nna' } }, 'identity.assistant_name'], [{ identity: { ...config.identity, tone: 'grosso' } }, 'identity.tone'],
    [{ identity: { ...config.identity, extra: 1 } }, 'identity'], [{ schema: 3 }, 'schema'],
    [{ skills: [{ id: 'A', title: 'x', when: 'y', content: 'z', enabled: true }] }, 'skills.0'],
    [{ skills: [{ id: 'a', title: 'X', when: 'y', content: 'z', enabled: true }, { id: 'b', title: ' x ', when: 'y', content: 'z', enabled: true }] }, 'skills.1.title'],
    [{ skills: Array.from({ length: 31 }, (_, i) => ({ id: 's' + i, title: 't' + i, when: 'w', content: 'c', enabled: true })) }, 'skills'],
    [{ skills: [{ id: 'a', title: 'x', when: 'y', content: 'z', enabled: 'sim' }] }, 'skills.0.enabled'],
    [{ actions: { ...config.actions, prices: { enabled: true, rules: 'r'.repeat(1001) } } }, 'actions.prices.rules'],
    [{ actions: { ...config.actions, handoff: { enabled: false, rules: '' } } }, 'actions.handoff'],
    [{ schedule: { ...config.schedule, timezone: 'UTC' } }, 'schedule.timezone'],
    [{ schedule: { ...config.schedule, week: config.schedule.week.slice(0, 6) } }, 'schedule.week'],
    [{ schedule: { ...config.schedule, week: config.schedule.week.map(() => ({ open: false, intervals: [] })) } }, 'schedule.week'],
    [{ schedule: { ...config.schedule, week: config.schedule.week.map((day, i) => i === 1 ? { open: true, intervals: [] } : day) } }, 'schedule.week.1'],
    [{ schedule: { ...config.schedule, week: config.schedule.week.map((day, i) => i === 1 ? { open: true, intervals: [{ start: '12:00', end: '08:00' }] } : day) } }, 'schedule.week.1.0'],
    [{ schedule: { ...config.schedule, week: config.schedule.week.map((day, i) => i === 1 ? { open: true, intervals: [{ start: '08:00', end: '12:00' }, { start: '11:00', end: '14:00' }] } : day) } }, 'schedule.week.1.1'],
    [{ schedule: { ...config.schedule, week: config.schedule.week.map((day, i) => i === 1 ? { open: true, intervals: [{ start: '8:00', end: '12:00' }] } : day) } }, 'schedule.week.1.0'],
    [{ schedule: { ...config.schedule, exceptions: [{ date: '2026-02-30', label: 'x', open: false, intervals: [] }] } }, 'schedule.exceptions.0'],
    [{ schedule: { ...config.schedule, exceptions: [{ date: '2026-12-25', label: 'a', open: false, intervals: [] }, { date: '2026-12-25', label: 'b', open: false, intervals: [] }] } }, 'schedule.exceptions.1'],
    [{ schedule: { ...config.schedule, outside: 'message', outside_message: '' } }, 'schedule.outside_message'],
    [{ behavior: { ...config.behavior, delay_min: 5, delay_max: 2 } }, 'behavior.delay'], [{ behavior: { ...config.behavior, delay_min: 1.5 } }, 'behavior.delay'],
    [{ behavior: { ...config.behavior, delay_max: 121 } }, 'behavior.delay'], [{ extra: true }, 'config'],
  ];
  for (const [change, name] of cases) assert.ok(field({ ...config, ...change }, name), name + ' ' + JSON.stringify(change).slice(0, 60));
  assert.throws(() => validateAgentConfig({ ...config, prompt: '' }), AgentConfigError);
  // A closed day keeps no hours; exceptions come back in date order.
  const clean = validateAgentConfig({ ...config, schedule: { ...config.schedule, week: config.schedule.week.map((day, i) => i === 0 ? { open: false, intervals: [{ start: '08:00', end: '09:00' }] } : day),
    exceptions: [{ date: '2026-12-31', label: 'Réveillon', open: true, intervals: [{ start: '08:00', end: '12:00' }] }, { date: '2026-12-25', label: 'Natal', open: false, intervals: [] }] } });
  assert.deepEqual(clean.schedule.week[0].intervals, []);
  assert.deepEqual(clean.schedule.exceptions.map(item => item.date), ['2026-12-25', '2026-12-31']);
  for (const value of [null, [], 'x', { ...config, skills: null }]) assert.equal(checkAgentConfig(value).config, null);
});

test('agent config: opening hours, holidays and the next opening follow the clinic clock', () => {
  const config = validateAgentConfig({ ...base(), schedule: { ...base().schedule,
    week: base().schedule.week.map((day, i) => i === 3 ? { open: true, intervals: [{ start: '08:00', end: '12:00' }, { start: '14:00', end: '18:00' }] } : day),
    exceptions: [{ date: '2026-12-25', label: 'Natal', open: false, intervals: [] }, { date: '2026-12-24', label: 'Véspera', open: true, intervals: [{ start: '08:00', end: '12:00' }] }] } });
  const at = value => scheduleStatus(config.schedule, clockFromLocal(value));
  assert.deepEqual(at('2026-12-02T09:00'), { open: true, special: null, label: 'Aberto agora, até 12:00' });
  assert.equal(at('2026-12-02T12:00').label, 'Fechado agora · abre hoje às 14:00');
  assert.equal(at('2026-12-02T18:00').label, 'Fechado agora · abre amanhã às 08:00');
  assert.equal(at('2026-12-06T10:00').label, 'Fechado agora · abre amanhã às 08:00');
  assert.equal(at('2026-12-05T22:30').label, 'Fechado agora · abre segunda-feira, 07/12, às 08:00');
  assert.deepEqual([at('2026-12-24T13:00').special, at('2026-12-24T13:00').label], ['Véspera', 'Fechado agora · abre sábado, 26/12, às 08:00']);
  assert.deepEqual([at('2026-12-25T10:00').open, at('2026-12-25T10:00').special], [false, 'Natal']);
  const never = { ...config.schedule, week: config.schedule.week.map(() => ({ open: false, intervals: [] })), exceptions: [{ date: '2027-03-01', label: 'x', open: true, intervals: [{ start: '08:00', end: '09:00' }] }] };
  assert.equal(scheduleStatus(never, clockFromLocal('2026-12-02T10:00')).label, 'Fechado · sem horário nos próximos 14 dias');
  // 02:30 UTC is still the previous evening in Brasília.
  assert.deepEqual(clinicClock(new Date('2026-12-03T02:30:00Z')), { date: '2026-12-02', minutes: 23 * 60 + 30, weekday: 3 });
  for (const bad of ['2026-12-02 10:00', '2026-12-32T10:00', '2026-12-02T24:00', '', null]) assert.equal(clockFromLocal(bad), null);
});

test('agent config: the final instruction keeps the fixed rules first and only what is enabled', () => {
  const config = validateAgentConfig({ ...base(), skills: [
    { id: 'vacinas-1a2b', title: 'Vacinas', when: 'vacina', content: 'V10 anual.', enabled: true },
    { id: 'banho-3c4d', title: 'Banho', when: 'banho', content: 'NAO-APARECE', enabled: false }],
    schedule: { ...base().schedule, exceptions: [{ date: '2026-12-25', label: 'Natal', open: false, intervals: [] }, { date: '2027-06-01', label: 'Longe', open: false, intervals: [] }] } });
  const clock = clockFromLocal('2026-12-02T20:00');
  const text = compileInstruction(config, { clock, procedures: [{ name: 'Consulta', price_type: 'fixed', price: '150' }] });
  assert.ok(text.startsWith(fixedRules));
  for (const piece of ['Você é Nina, assistente de atendimento da Clínica fictícia', fictionalSettings.system_prompt, '### vacinas-1a2b · Vacinas', 'Domingo: fechado',
    'Segunda-feira: 08:00–22:00', '25/12 Natal (fechado)', 'Não informe valores', 'separe em até três', 'Aberto agora, até 22:00']) assert.ok(text.includes(piece), piece);
  for (const absent of ['NAO-APARECE', 'Longe', 'Valores cadastrados', 'Consulta: ']) assert.ok(!text.includes(absent), absent);
  const priced = compileInstruction({ ...config, actions: { ...config.actions, prices: { enabled: true, rules: '' } } }, { clock, procedures: [] });
  assert.ok(priced.includes('Nenhum procedimento com valor cadastrado'));
  assert.ok(compileInstruction(config, { clock: clockFromLocal('2026-12-06T10:00') }).includes('fora do horário'));
  assert.deepEqual([priceText({ price_type: 'fixed', price: null }), priceText({ price_type: 'range', price_min: '200', price_max: '100' }), priceText({ price_type: 'range', price_min: '90', price_max: '120' })],
    ['sob consulta', 'sob consulta', 'R$ 90,00 a R$ 120,00']);
});

test('agent config: comparison ignores key order; replies split into at most three messages', () => {
  const config = base();
  const reordered = JSON.parse(stableJson(config));
  assert.equal(stableJson(reordered), stableJson(config));
  assert.deepEqual(changedSections(config, reordered), []);
  assert.deepEqual(changedSections(config, { ...config, prompt: 'x', behavior: { ...config.behavior, delay_max: 9 } }), ['prompt', 'behavior']);
  assert.deepEqual(changedSections(null, config), []);
  assert.deepEqual(splitReply('a\n\nb\n \nc\n\nd', true), ['a', 'b', 'c\n\nd']);
  assert.deepEqual(splitReply('a\n\nb', false), ['a\n\nb']);
});

test('agent studio screen: problems lead to their tab, skills get stable ids and the simulator sends only text', () => {
  assert.deepEqual(['prompt', 'identity.company_name', 'identity.tone', 'skills.2.content', 'actions.prices.rules', 'schedule.week.1.0', 'behavior.delay', 'config'].map(tabOf),
    ['prompt', 'prompt', 'comportamento', 'skills', 'skills', 'horarios', 'comportamento', 'visao']);
  assert.deepEqual(problemsUnder([{ field: 'schedule.week.1', message: 'a' }, { field: 'schedule.week.1.0', message: 'b' }, { field: 'schedule.week.10', message: 'c' }], 'schedule.week.1').map(p => p.message), ['a', 'b']);
  let n = 0;
  const id = newSkillId('Castração & Pós-operatório!', new Set(['castracao-pos-operatorio-0000']), () => (n++ ? 0.5 : 0));
  assert.equal(id, 'castracao-pos-operatorio-8000');
  assert.match(newSkillId('', new Set()), /^skill-[0-9a-f]{4}$/);
  assert.throws(() => newSkillId('x', new Set(['x-0000']), () => 0));
  assert.deepEqual(moveItem(['a', 'b', 'c'], 0, 2), ['b', 'c', 'a']);
  assert.deepEqual(moveItem(['a', 'b'], 0, -1), ['a', 'b']);
  assert.equal(localInput({ date: '2026-12-02', minutes: 545 }), '2026-12-02T09:05');
  const turns = [{ from: 'tutor', text: 'Oi' }, { from: 'nina', text: '', parts: [], meta: {} }, ...Array.from({ length: 25 }, (_, i) => ({ from: 'tutor', text: 'm' + i }))];
  const sent = simulationMessages(turns);
  assert.deepEqual([sent.length, sent[0], sent.at(-1)], [20, { from: 'tutor', text: 'm5' }, { from: 'tutor', text: 'm24' }]);
  assert.ok(sent.every(item => Object.keys(item).join() === 'from,text'));
  assert.deepEqual(actionDetails({ date: '2026-12-03', urgent: true, pet_name: 'Luna' }), [['Data', '03/12/2026'], ['Urgente', 'Sim'], ['Animal', 'Luna']]);
});
