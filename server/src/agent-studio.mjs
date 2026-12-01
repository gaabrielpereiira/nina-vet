// Área Agente & IA: rascunho, versões publicadas e simulador. Só administradores.
// Nada aqui envia mensagem, liga respostas automáticas ou mexe na agenda.
import { createHash } from 'node:crypto';
import { ApiError } from './errors.mjs';
import { createAttemptLimiter } from './attempt-limiter.mjs';
import { validateAgentSettings } from './agent-settings.mjs';
import { availableProviders, callAi } from './ai-providers.mjs';
import { actionInfo, addDays, AgentConfigError, changedSections, checkAgentConfig, clinicClock, clockFromLocal, compileInstruction,
  configFromLegacy, defaultConfig, LIMITS, minutesOf, modelLabel, scheduleStatus, splitReply, stableJson, upgradeAgentConfig, validDate } from './agent-config.mjs';
import { freeRanges, isFree, LOOKAHEAD_DAYS, SLOT_MINUTES } from './agenda-availability.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const text = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value);
const sha256 = value => createHash('sha256').update(stableJson(value), 'utf8').digest('hex');
const invalid = message => new ApiError(400, 'INVALID_AGENT_CONFIG', message);
const configProblem = error => { const failure = new ApiError(422, 'AGENT_CONFIG_INVALID', error.message); failure.problems = error.problems; return failure; };
const unavailable = () => new ApiError(503, 'AGENT_STUDIO_UNAVAILABLE', 'A área Agente & IA ainda não está disponível neste servidor.');
const simulatorOff = () => new ApiError(503, 'AI_UNAVAILABLE', 'O simulador está desligado: as IAs não estão ligadas no servidor.');
const badAnswer = () => new ApiError(502, 'AI_INVALID_RESPONSE', 'A IA não devolveu uma resposta válida. Tente de novo.');
// Parâmetros JSON vão como texto e o banco converte: o postgres.js trataria o texto
// como uma string JSON ("...") num parâmetro jsonb.
const missing = error => ['42P01', '42501', '42883', '3F000'].includes(error?.code);

function validConfig(payload) {
  const { config, problems } = checkAgentConfig(payload);
  if (!config) throw configProblem(new AgentConfigError(problems));
  return config;
}

// agenda: lista os intervalos ocupados no VetSoft entre duas datas (vetsoft-agenda.mjs).
export function createAgentStudio(db, auth, config, fetcher, log = () => {}, agenda = null) {
  const ai = config.aiTests, providers = config.aiProviders ?? {};
  // Os mesmos limites dos testes da Nina: o simulador não aumenta a cota paga.
  const minute = createAttemptLimiter(db, { prefix: 'ai-test-minute:', windowSeconds: 60, globalLimit: 3, identityLimit: 3 });
  const daily = createAttemptLimiter(db, { prefix: 'ai-test-day:', windowSeconds: 86400, globalLimit: 20, identityLimit: 10 });
  // Conferir os horários livres na tela: a resposta do VetSoft fica guardada por 5 minutos.
  const previews = createAttemptLimiter(db, { prefix: 'agenda-preview:', windowSeconds: 900, globalLimit: 20, identityLimit: 10 });

  // Horários livres da semana para a Nina, só leitura. Falha do VetSoft não impede a conversa:
  // a Nina recebe o aviso de que a agenda não pôde ser consultada.
  async function availabilityFor(agent, clock, always = false) {
    if (!always && !agent.actions.appointment.enabled && !agent.actions.reschedule.enabled) return null;
    const base = { source: 'vetsoft', slot: SLOT_MINUTES, lookahead: LOOKAHEAD_DAYS, days: [] };
    if (!config.vetsoftReadOnly?.enabled || !agenda) return { ...base, status: 'off', message: 'A conexão com o VetSoft não está ligada neste servidor.' };
    try {
      const { busy, checked_at } = await agenda(clock.date, addDays(clock.date, LOOKAHEAD_DAYS - 1));
      const checked = clinicClock(new Date(checked_at));
      return { ...base, status: 'ok', checked_at, checked: { date: checked.date, minutes: checked.minutes }, days: freeRanges(agent.schedule, busy, clock) };
    } catch (error) {
      return { ...base, status: 'unavailable', message: error instanceof ApiError ? error.message : 'A conexão com o VetSoft está temporariamente indisponível.' };
    }
  }
  const admin = async request => {
    const { user } = await auth.authenticate(request);
    if (!user.roles.includes('admin')) throw new ApiError(403, 'FORBIDDEN', 'Acesso restrito à administração.');
    return user;
  };
  const session = (user, work) => db.transaction(async tx => {
    await tx.query("SELECT set_config('nina.user_id',$1,true)", [user.id]);
    return work(tx);
  });
  const names = `coalesce(nullif(u.full_name,''),'Administração')`;

  // A primeira abertura cria o rascunho, a partir da configuração recuperada do sistema anterior.
  async function prepare(tx) {
    const [draft] = await tx.query('SELECT 1 FROM nina_agent.config_draft');
    if (draft) return;
    let legacy = null;
    try { legacy = (await tx.query('SELECT payload FROM nina_agent.settings WHERE singleton=true'))[0]?.payload ?? null; } catch (error) { if (!missing(error)) throw error; }
    let start = defaultConfig(), imported = false;
    if (legacy) {
      try { start = validConfig(configFromLegacy(validateAgentSettings(legacy))); imported = true; }
      catch { start = defaultConfig(); }
    }
    const [{ count }] = await tx.query('SELECT count(*)::integer AS count FROM nina_agent.config_versions');
    let basedOn = null;
    if (imported && count === 0) {
      await tx.query(`INSERT INTO nina_agent.config_versions(version,payload,payload_sha256,note,published_by)
        VALUES(1,$1::text::jsonb,encode(sha256(convert_to($1::text::jsonb::text,'UTF8')),'hex'),'Importada do sistema anterior',nullif(current_setting('nina.user_id',true),'')::uuid)
        ON CONFLICT DO NOTHING`, [JSON.stringify(start)]);
      basedOn = 1;
    }
    await tx.query(`INSERT INTO nina_agent.config_draft(payload,revision,based_on,updated_by)
      VALUES($1::text::jsonb,1,$2,nullif(current_setting('nina.user_id',true),'')::uuid) ON CONFLICT DO NOTHING`, [JSON.stringify(start), basedOn]);
  }
  // Sem acesso aos procedimentos, a Nina só não conhece os valores.
  const procedures = async tx => {
    const [rights] = await tx.query(`SELECT has_schema_privilege(current_user,'nina_clinic','USAGE')
      AND has_table_privilege(current_user,'nina_clinic.procedures','SELECT') AS readable`);
    return rights.readable ? tx.query(`SELECT name,price_type,price::text,price_min::text,price_max::text FROM nina_clinic.procedures
      WHERE is_active ORDER BY name,id LIMIT 150`) : [];
  };

  async function overview(request) {
    const user = await admin(request);
    if (new URL(request.url).search) throw invalid('Consulta inválida.');
    try {
      return await session(user, async tx => {
        const [rights] = await tx.query(`SELECT has_column_privilege(current_user,'nina_agent.config_draft','payload','UPDATE')
          AND has_table_privilege(current_user,'nina_agent.config_versions','INSERT') AS writable`);
        if (rights.writable) await prepare(tx);
        const [draft] = await tx.query(`SELECT d.payload,d.revision,d.based_on,d.updated_at,${names} AS updated_by
          FROM nina_agent.config_draft d LEFT JOIN nina_auth.users u ON u.id=d.updated_by`);
        const versions = await tx.query(`SELECT v.version,v.note,v.published_at,v.payload_sha256,${names} AS published_by
          FROM nina_agent.config_versions v LEFT JOIN nina_auth.users u ON u.id=v.published_by ORDER BY v.version DESC LIMIT 50`);
        const [stored] = versions.length ? await tx.query('SELECT payload FROM nina_agent.config_versions WHERE version=$1', [versions[0].version]) : [];
        const published = stored && { payload: upgradeAgentConfig(stored.payload) };
        if (draft) draft.payload = upgradeAgentConfig(draft.payload);
        const list = await procedures(tx);
        return {
          available: true, writable: rights.writable, automatic_replies_enabled: false, appointment_actions_enabled: false,
          automation: await automationState(tx),
          simulator: { enabled: Boolean(ai?.enabled), providers: availableProviders(providers) },
          draft: draft ? { payload: draft.payload, revision: draft.revision, based_on: draft.based_on, updated_at: draft.updated_at, updated_by: draft.updated_by } : null,
          published: versions[0] ? { ...versions[0], payload: published.payload } : null,
          changed: draft && versions[0] ? changedSections(published.payload, draft.payload) : [],
          versions, procedures: { active: list.length, priced: list.filter(item => !/sob consulta/.test(priceLabel(item))).length },
        };
      });
    } catch (error) {
      // Código novo publicado antes da 0012: a interface mostra a página anterior.
      if (missing(error)) return { available: false, writable: false, automatic_replies_enabled: false, appointment_actions_enabled: false };
      throw error;
    }
  }
  // Chave geral da Nina nova (0013). Sem a tabela ou sem permissão, a tela não mostra a chave.
  const switchable = async tx => (await tx.query(`SELECT coalesce(has_table_privilege(current_user,to_regclass('nina_agent.automation'),'SELECT')
    AND has_column_privilege(current_user,to_regclass('nina_agent.automation'),'enabled','UPDATE'),false) AS ok`))[0].ok;
  async function automationState(tx) {
    if (!await switchable(tx)) return null;
    const [row] = await tx.query(`SELECT a.enabled,a.updated_at,CASE WHEN a.updated_by IS NOT NULL THEN ${names} END AS updated_by
      FROM nina_agent.automation a LEFT JOIN nina_auth.users u ON u.id=a.updated_by WHERE a.singleton`);
    return row ? { enabled: row.enabled, updated_at: row.updated_at, updated_by: row.updated_by } : null;
  }
  const priceLabel = item => item.price_type === 'fixed' && item.price != null ? 'valor' : item.price_type === 'range' && item.price_min != null && item.price_max != null ? 'faixa' : 'sob consulta';

  async function write(request, body, work) {
    const user = await admin(request);
    if (new URL(request.url).search) throw invalid('Consulta inválida.');
    try { return await session(user, tx => work(tx, user, body)); }
    catch (error) { if (missing(error)) throw unavailable(); throw error; }
  }
  const revisionOf = body => {
    if (!Number.isInteger(body.revision) || body.revision < 1) throw invalid('Revisão inválida.');
    return body.revision;
  };
  async function lockDraft(tx, revision) {
    const [draft] = await tx.query(`SELECT d.payload,d.revision,d.based_on,${names} AS updated_by,d.updated_at
      FROM nina_agent.config_draft d LEFT JOIN nina_auth.users u ON u.id=d.updated_by FOR UPDATE OF d`);
    if (!draft) throw unavailable();
    if (draft.revision !== revision) {
      const conflict = new ApiError(409, 'AGENT_DRAFT_CONFLICT', `${draft.updated_by} salvou o rascunho enquanto você editava. Recarregue para ver a versão atual.`);
      conflict.current = { revision: draft.revision, updated_by: draft.updated_by, updated_at: draft.updated_at };
      throw conflict;
    }
    return draft;
  }

  const saveDraft = (request, body) => write(request, body, async (tx, user) => {
    if (!exact(body, ['revision', 'payload'])) throw invalid('Dados inválidos.');
    const payload = validConfig(body.payload);
    await lockDraft(tx, revisionOf(body));
    const [saved] = await tx.query(`UPDATE nina_agent.config_draft SET payload=$1::text::jsonb,revision=revision+1,updated_by=$2,updated_at=now()
      RETURNING revision,updated_at`, [JSON.stringify(payload), user.id]);
    return { revision: saved.revision, updated_at: saved.updated_at };
  });

  const publish = (request, body) => write(request, body, async (tx, user) => {
    if (!exact(body, ['revision', 'note']) || !text(body.note, LIMITS.note) || /[\r\n]/.test(body.note)) throw invalid('Descreva a mudança em até 300 caracteres.');
    const draft = await lockDraft(tx, revisionOf(body));
    const payload = validConfig(draft.payload);
    const [latest] = await tx.query('SELECT version,payload FROM nina_agent.config_versions ORDER BY version DESC LIMIT 1');
    if (latest && sha256(upgradeAgentConfig(latest.payload)) === sha256(payload)) throw new ApiError(409, 'AGENT_NOTHING_TO_PUBLISH', 'O rascunho é igual à versão publicada.');
    const version = (latest?.version ?? 0) + 1;
    await tx.query(`INSERT INTO nina_agent.config_versions(version,payload,payload_sha256,note,published_by)
      VALUES($1,$2::text::jsonb,encode(sha256(convert_to($2::text::jsonb::text,'UTF8')),'hex'),$3,$4)`, [version, JSON.stringify(payload), body.note.trim(), user.id]);
    const [saved] = await tx.query(`UPDATE nina_agent.config_draft SET based_on=$1,revision=revision+1,updated_by=$2,updated_at=now() RETURNING revision`, [version, user.id]);
    return { version, revision: saved.revision };
  });

  const restore = (request, body) => write(request, body, async (tx, user) => {
    if (!exact(body, ['revision', 'version']) || !Number.isInteger(body.version) || body.version < 1) throw invalid('Versão inválida.');
    await lockDraft(tx, revisionOf(body));
    const [source] = await tx.query('SELECT payload FROM nina_agent.config_versions WHERE version=$1', [body.version]);
    if (!source) throw new ApiError(404, 'NOT_FOUND', 'Versão não encontrada.');
    const payload = validConfig(source.payload);
    const [saved] = await tx.query(`UPDATE nina_agent.config_draft SET payload=$1::text::jsonb,based_on=$2,revision=revision+1,updated_by=$3,updated_at=now()
      RETURNING revision`, [JSON.stringify(payload), body.version, user.id]);
    return { revision: saved.revision, payload };
  });

  async function version(request, number) {
    const user = await admin(request);
    if (new URL(request.url).search || !/^[1-9]\d{0,8}$/.test(number)) throw invalid('Versão inválida.');
    try {
      const [row] = await session(user, tx => tx.query(`SELECT v.version,v.note,v.published_at,v.payload,v.payload_sha256,${names} AS published_by
        FROM nina_agent.config_versions v LEFT JOIN nina_auth.users u ON u.id=v.published_by WHERE v.version=$1`, [Number(number)]));
      if (!row) throw new ApiError(404, 'NOT_FOUND', 'Versão não encontrada.');
      return row;
    } catch (error) { if (missing(error)) throw unavailable(); throw error; }
  }

  async function simulate(request, body) {
    const user = await admin(request);
    if (new URL(request.url).search) throw invalid('Consulta inválida.');
    if (!exact(body, ['source', 'payload', 'at', 'messages']) || !['editing', 'published'].includes(body.source)) throw invalid('Dados inválidos.');
    if (!Array.isArray(body.messages) || body.messages.length < 1 || body.messages.length > 20 ||
        body.messages.some(item => !exact(item, ['from', 'text']) || !['tutor', 'nina'].includes(item.from) || !text(item.text, 1500)) ||
        body.messages.at(-1).from !== 'tutor') throw invalid('A conversa precisa terminar com uma mensagem do tutor, com até 20 mensagens.');
    const clock = body.at === null ? clinicClock() : clockFromLocal(body.at);
    if (!clock) throw invalid('Data e hora inválidas.');
    if (body.source === 'editing' ? !object(body.payload) : body.payload !== null) throw invalid('Dados inválidos.');
    let agent, list = [];
    try {
      [agent, list] = await session(user, async tx => {
        let source = body.payload;
        if (body.source === 'published') source = (await tx.query('SELECT payload FROM nina_agent.config_versions ORDER BY version DESC LIMIT 1'))[0]?.payload;
        if (!source) throw new ApiError(409, 'AGENT_NOT_PUBLISHED', 'Ainda não há versão publicada.');
        const checked = validConfig(source);
        return [checked, checked.actions.prices.enabled ? await procedures(tx) : []];
      });
    } catch (error) { if (missing(error)) throw unavailable(); throw error; }
    const status = scheduleStatus(agent.schedule, clock);
    const base = { simulated: true, outbound_messages: 0, clinical_writes: 0, schedule: { ...status, date: clock.date, time: `${String(Math.floor(clock.minutes / 60)).padStart(2, '0')}:${String(clock.minutes % 60).padStart(2, '0')}` } };
    // Fora do horário, a regra da clínica decide antes da IA.
    if (!status.open && agent.schedule.outside === 'silent') return { ...base, reply: null, parts: [], action: null, skills_used: [], provider_called: false, note: 'Fora do horário: a Nina não responderia.' };
    if (!status.open && agent.schedule.outside === 'message') {
      return { ...base, reply: agent.schedule.outside_message, parts: [agent.schedule.outside_message.trim()], action: null, skills_used: [], provider_called: false, note: 'Fora do horário: mensagem fixa, sem IA.' };
    }
    if (!ai?.enabled) throw simulatorOff();
    await minute(user.id); await daily(user.id);
    const availability = await availabilityFor(agent, clock);
    const compiled = compileSimulation(agent, { clock, status, procedures: list, messages: body.messages, availability });
    const started = Date.now();
    const answer = await callAi(providers, agent.ai, compiled.request, fetcher, log);
    const decision = parseSimulation(answer, compiled, clock);
    return { ...base, ...decision, availability, parts: splitReply(decision.reply, agent.behavior.split_messages), provider_called: true,
      provider: agent.ai.provider, model: agent.ai.model, model_label: modelLabel(agent.ai), elapsed_ms: Date.now() - started };
  }

  // Liga ou desliga a Nina nova. Só guarda a escolha: nada é enviado por aqui.
  const automation = (request, body) => write(request, body, async (tx, user) => {
    if (!exact(body, ['enabled']) || typeof body.enabled !== 'boolean') throw invalid('Dados inválidos.');
    if (!await switchable(tx)) throw new ApiError(503, 'AGENT_AUTOMATION_UNAVAILABLE', 'A chave da Nina ainda não está disponível neste servidor.');
    const [row] = await tx.query('UPDATE nina_agent.automation SET enabled=$1,updated_by=$2,updated_at=now() WHERE singleton RETURNING enabled',
      [body.enabled, user.id]);
    if (!row) throw new ApiError(503, 'AGENT_AUTOMATION_UNAVAILABLE', 'A chave da Nina ainda não está disponível neste servidor.');
    log({ event: 'nina_automation_switched', enabled: row.enabled });
    return automationState(tx);
  });

  // Os horários livres que a Nina veria agora, com o horário de atendimento em edição.
  async function previewAvailability(request, body) {
    const user = await admin(request);
    if (new URL(request.url).search || !exact(body, ['payload']) || !object(body.payload)) throw invalid('Dados inválidos.');
    const agent = validConfig(body.payload);
    if (!config.vetsoftReadOnly?.enabled || !agenda) return availabilityFor(agent, clinicClock(), true);
    await previews(user.id);
    return availabilityFor(agent, clinicClock(), true);
  }

  return { overview, saveDraft, publish, restore, version, simulate, automation, previewAvailability };
}

// Ferramentas que a IA pode chamar no simulador. Todas só descrevem uma proposta.
// Esquema estrito (todos os campos obrigatórios, nada além deles): GPT e Claude
// conferem os argumentos; campos sem informação vêm como texto vazio.
export function compileSimulation(agent, { clock, status, procedures, messages, availability = null }) {
  const skills = agent.skills.filter(skill => skill.enabled).map(skill => skill.id);
  const string = description => ({ type: 'string', description });
  const shared = { reply: string('Mensagem que a Nina enviaria ao tutor'),
    ...(skills.length ? { skills_used: { type: 'array', description: 'Identificadores das skills usadas (vazio se nenhuma)', items: { type: 'string', enum: skills } } } : {}) };
  const declare = (name, description, properties) => {
    const all = { ...shared, ...properties };
    return { name, description, schema: { type: 'object', properties: all, required: Object.keys(all), additionalProperties: false } };
  };
  const functions = [declare('reply_to_tutor', 'Responder ou pedir informações, sem propor ação.', {}),
    declare('request_human_handoff', 'Propor encaminhamento para a equipe.', { reason: string('Motivo resumido'), urgent: { type: 'boolean', description: 'Possível urgência' } })];
  if (agent.actions.appointment.enabled) functions.push(declare('propose_appointment', 'Propor um horário para a equipe confirmar.',
    { pet_name: string('Nome do animal'), date: string('AAAA-MM-DD'), time: string('HH:MM'), service: string('Serviço pedido, ou vazio') }));
  if (agent.actions.reschedule.enabled) functions.push(declare('propose_reschedule', 'Propor novo horário para uma consulta já marcada.',
    { current: string('Consulta atual, como o tutor descreveu'), date: string('AAAA-MM-DD'), time: string('HH:MM') }));
  if (agent.actions.cancellation.enabled) functions.push(declare('propose_cancellation', 'Registrar pedido de cancelamento para a equipe.',
    { current: string('Consulta a cancelar, como o tutor descreveu'), reason: string('Motivo informado, ou vazio') }));
  const system = compileInstruction(agent, { clock, status, procedures, availability }) +
    '\n\nResponda sempre chamando exatamente uma das ferramentas disponíveis, com a mensagem ao tutor no campo reply.';
  return { functions, skills: agent.skills, schedule: agent.schedule, availability,
    request: { system, messages: messages.map(item => ({ role: item.from === 'tutor' ? 'user' : 'assistant', text: item.text })), tools: functions } };
}

export function parseSimulation(answer, compiled, clock) {
  const calls = Array.isArray(answer?.calls) ? answer.calls : [];
  // Sem ferramenta, um texto simples vale como resposta comum (o Claude não pode ser obrigado a chamar).
  if (!calls.length && text(answer?.text, 6000)) return { reply: answer.text.trim(), action: null, skills_used: [] };
  if (calls.length !== 1 || !object(calls[0].args)) throw badAnswer();
  const { name } = calls[0];
  // Texto vazio é o "não informado" do esquema estrito.
  const args = Object.fromEntries(Object.entries(calls[0].args).filter(([key, value]) => !(['service', 'reason'].includes(key) && value === '')));
  const declared = compiled.functions.find(item => item.name === name);
  if (!declared || Object.keys(args).some(key => !Object.hasOwn(declared.schema.properties, key)) ||
      ['reply', 'date', 'time', 'pet_name', 'current', 'urgent'].some(key => Object.hasOwn(declared.schema.properties, key) && !Object.hasOwn(args, key))) throw badAnswer();
  if (!text(args.reply, 6000)) throw badAnswer();
  const used = args.skills_used ?? [];
  if (!Array.isArray(used) || used.length > 10 || used.some(id => !compiled.skills.some(skill => skill.enabled && skill.id === id))) throw badAnswer();
  const short = (value, max = 300) => value === undefined || text(value, max);
  if (!['reason', 'pet_name', 'service', 'current'].every(key => short(args[key])) || (Object.hasOwn(args, 'urgent') && typeof args.urgent !== 'boolean')) throw badAnswer();
  let action = null;
  if (name !== 'reply_to_tutor') {
    const warnings = [];
    if (Object.hasOwn(args, 'date')) {
      if (!validDate(args.date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(args.time ?? '')) throw badAnswer();
      if (args.date < clock.date) warnings.push('A data proposta já passou.');
      else {
        const rule = compiled.schedule.exceptions.find(item => item.date === args.date) ?? compiled.schedule.week[new Date(args.date + 'T12:00:00Z').getUTCDay()];
        const minutes = minutesOf(args.time);
        if (!rule.open || !rule.intervals.some(item => minutesOf(item.start) <= minutes && minutes < minutesOf(item.end))) warnings.push('O horário proposto está fora do horário de atendimento.');
        else if (compiled.availability?.status === 'ok' && !isFree(compiled.availability, args.date, args.time)) warnings.push('O horário proposto não está livre na agenda do VetSoft.');
      }
    }
    const { reply, skills_used, ...details } = args;
    action = { name, title: { request_human_handoff: actionInfo.handoff.title, propose_appointment: actionInfo.appointment.title,
      propose_reschedule: actionInfo.reschedule.title, propose_cancellation: actionInfo.cancellation.title }[name], details, warnings };
  }
  return { reply: args.reply.trim(), action, skills_used: [...new Set(used)].map(id => ({ id, title: compiled.skills.find(skill => skill.id === id).title })) };
}
