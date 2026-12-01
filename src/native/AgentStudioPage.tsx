import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowDown, ArrowUp, Bot, BrainCircuit, CalendarClock, CheckCircle2, ChevronDown, Clock, Eye, History, Plus, RotateCcw, Send, Sparkles, Trash2, TriangleAlert, Undo2, X } from 'lucide-react';
import { actionInfo, actionKeys, aiCatalog, changedSections, checkAgentConfig, clinicClock, clockFromLocal, compileInstruction, emojiModes, fixedRules, LIMITS,
  modelLabel, outsideModes, replyLengths, scheduleStatus, sectionLabels, stableJson, tones, weekdayOf, weekdays } from '../../server/src/agent-config.mjs';
import { useNativeAuth } from './NativeAuth';
import { client } from './client';
import { ClientError, type AgentActionKey, type AgentAutomation, type AgentAvailability, type AgentConfig, type AgentDay, type AgentProvider, type AgentSkill, type AgentStudio, type AgentStudioVersion, type ConfigProblem } from './api-client';
import { AgentSettingsPage } from './AgentSettingsPage';
import { VetsoftConnectionPanel } from './VetsoftConnectionPanel';
import { actionDetails, availabilityLabel, freeSlots, isStudioTab, localInput, moveItem, newSkillId, problemAt, problemsUnder, simulationMessages, skillSuggestions, studioTabs, tabOf,
  type SimTurn, type StudioTab } from './agent-studio-logic';
import { dateLabel, ErrorNotice, Loading } from './ui';
import './agent.css';

type Edit = (change: (config: AgentConfig) => AgentConfig) => void;
const count = (value: string, max: number) => `${value.length.toLocaleString('pt-BR')} / ${max.toLocaleString('pt-BR')}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : 'Não foi possível concluir.';
// Alterações não salvas sobrevivem à troca de página (não a recarregar).
let unsaved: { revision: number; payload: AgentConfig } | null = null;

function Problem({ text }: { text: string | null }) { return text ? <p className="studio-problem" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {text}</p> : null; }
function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (value: boolean) => void; label: string; disabled?: boolean }) {
  return <label className="studio-switch"><input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} /><span aria-hidden="true" /><span>{label}</span></label>;
}
function TextArea({ label, value, onChange, max, rows = 4, problem, hint, readOnly }: { label: string; value: string; onChange?: (value: string) => void; max: number; rows?: number; problem?: string | null; hint?: ReactNode; readOnly?: boolean }) {
  const id = useId();
  return <div className="studio-field"><div className="studio-field-head"><label htmlFor={id}>{label}</label><small className={value.length > max ? 'over' : ''}>{count(value, max)}</small></div>
    {hint && <p className="studio-hint">{hint}</p>}
    <textarea id={id} rows={rows} value={value} readOnly={readOnly} onChange={event => onChange?.(event.target.value)} aria-invalid={Boolean(problem)} spellCheck />
    <Problem text={problem ?? null} /></div>;
}
function Input({ label, value, onChange, max, problem, type = 'text' }: { label: string; value: string; onChange: (value: string) => void; max?: number; problem?: string | null; type?: string }) {
  const id = useId();
  return <div className="studio-field"><label htmlFor={id}>{label}</label><input id={id} type={type} value={value} maxLength={max} onChange={event => onChange(event.target.value)} aria-invalid={Boolean(problem)} /><Problem text={problem ?? null} /></div>;
}
function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Record<string, string>; onChange: (value: T) => void }) {
  const id = useId();
  return <div className="studio-field"><label htmlFor={id}>{label}</label><select id={id} value={value} onChange={event => onChange(event.target.value as T)}>
    {Object.entries(options).map(([key, text]) => <option key={key} value={key}>{text}</option>)}</select></div>;
}

// Chave geral da Nina nova. Muda na hora, sem depender do rascunho, e pede confirmação.
function NinaSwitch({ state, name, change }: { state: AgentAutomation; name: string; change: (enabled: boolean) => Promise<void> }) {
  const [asking, setAsking] = useState<boolean | null>(null);
  return <section className={'studio-card nina-switch' + (state.enabled ? ' on' : '')} aria-labelledby="nina-switch-title">
    <div className="nina-switch-head"><Bot size={24} aria-hidden="true" />
      <div><h2 id="nina-switch-title">{name} {state.enabled ? 'ligada' : 'desligada'}</h2>
        <p>{state.enabled ? `${name} atende as conversas que estão com ela. As que alguém da equipe assumiu continuam com a equipe.`
          : `${name} não atende ninguém: todas as conversas ficam com a equipe.`}</p></div>
      <Switch checked={state.enabled} label={state.enabled ? 'Ligada' : 'Desligada'} onChange={setAsking} /></div>
    <p className="muted nina-switch-note">A {name} nova ainda não está conectada ao WhatsApp: a chave fica guardada e passa a valer quando a conexão for liberada.
      Hoje quem responde os clientes é a Nina antiga, que liga e desliga pelo CRM antigo.</p>
    {state.updated_by && <p className="muted nina-switch-note">{state.enabled ? 'Ligada' : 'Desligada'} por {state.updated_by} em {dateLabel(state.updated_at, true)}.</p>}
    {asking !== null && <SwitchDialog enabled={asking} name={name} close={() => setAsking(null)} confirm={async () => { await change(asking); setAsking(null); }} />}
  </section>;
}
function SwitchDialog({ enabled, name, close, confirm }: { enabled: boolean; name: string; close: () => void; confirm: () => Promise<void> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { const element = dialog.current; if (element && !element.open) element.showModal(); return () => element?.close(); }, []);
  return <dialog ref={dialog} className="studio-dialog small" aria-labelledby="switch-title" onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={async event => { event.preventDefault(); if (busy) return; setBusy(true); setError(null);
      try { await confirm(); } catch (failure) { setError(errorText(failure)); setBusy(false); } }}>
      <header><h2 id="switch-title">{enabled ? `Ligar a ${name}?` : `Desligar a ${name}?`}</h2></header>
      <div className="studio-dialog-body">
        <p>{enabled ? `${name} vai responder sozinha as conversas que estiverem com ela. As conversas que alguém da equipe assumiu continuam com a equipe.`
          : `${name} para de responder e todas as conversas ficam com a equipe, até ela ser ligada de novo.`}</p>
        <p className="muted">Por enquanto nada muda para os clientes: a {name} nova ainda não está conectada ao WhatsApp.</p>
        {error && <ErrorNotice message={error} />}</div>
      <footer><button type="button" className="button secondary" disabled={busy} onClick={close}>Cancelar</button>
        <button className="button primary" disabled={busy}>{busy ? 'Salvando…' : enabled ? `Ligar a ${name}` : `Desligar a ${name}`}</button></footer></form>
  </dialog>;
}

function Overview({ studio, edit, problems, go, changed, now, switchNina }: { studio: AgentStudio; edit: AgentConfig; problems: ConfigProblem[]; go: (tab: StudioTab) => void; changed: string[]; now: string; switchNina: (enabled: boolean) => Promise<void> }) {
  const status = scheduleStatus(edit.schedule, clinicClock(new Date(now)));
  const skills = edit.skills.filter(skill => skill.enabled).length;
  return <div className="studio-overview">
    {studio.automation ? <NinaSwitch state={studio.automation} name={edit.identity.assistant_name} change={switchNina} /> :
      <section className="studio-card warn"><Bot size={22} aria-hidden="true" /><div><h2>Atendimento automático desligado</h2>
        <p>A Nina não responde tutores sozinha: a equipe atende pela tela Conversas. Aqui você prepara, testa e publica a configuração que ela vai usar quando o atendimento automático for liberado.</p></div></section>}
    <div className="studio-grid">
      <section className="studio-card"><h3><History size={17} aria-hidden="true" /> Versão publicada</h3>
        {studio.published ? <><p className="studio-big">Versão {studio.published.version}</p><p className="muted">{studio.published.note}<br />{dateLabel(studio.published.published_at, true)} · {studio.published.published_by}</p></> : <p className="muted">Nenhuma versão publicada ainda.</p>}
        <p className={changed.length ? 'studio-tag pending' : 'studio-tag'}>{changed.length ? 'Rascunho difere em: ' + changed.map(key => sectionLabels[key as keyof typeof sectionLabels]).join(', ') : 'Rascunho igual à versão publicada'}</p></section>
      <section className="studio-card"><h3><Clock size={17} aria-hidden="true" /> Agora na clínica</h3><p className={'studio-big ' + (status.open ? 'open' : 'closed')}>{status.open ? 'Aberta' : 'Fechada'}</p>
        <p className="muted">{status.label}{status.special ? ` · ${status.special}` : ''}</p><button type="button" className="link-button" onClick={() => go('horarios')}>Ver horários</button></section>
      <section className="studio-card"><h3><BrainCircuit size={17} aria-hidden="true" /> Modelo de IA</h3><p className="studio-big">{modelLabel(edit.ai)}</p>
        <p className="muted">{aiCatalog[edit.ai.provider].company}{studio.simulator?.providers?.[edit.ai.provider] ? ' · conectado' : ' · falta configurar a chave'}</p>
        <button type="button" className="link-button" onClick={() => go('ia')}>Trocar de IA</button></section>
      <section className="studio-card"><h3><Sparkles size={17} aria-hidden="true" /> Skills e ações</h3><p className="studio-big">{skills} {skills === 1 ? 'skill ativa' : 'skills ativas'}</p>
        <p className="muted">Ações: {actionKeys.filter(key => edit.actions[key as AgentActionKey].enabled).map(key => actionInfo[key as AgentActionKey].title.toLowerCase()).join(', ')}.</p>
        <button type="button" className="link-button" onClick={() => go('skills')}>Editar skills</button></section>
    </div>
    {problems.length > 0 && <section className="studio-card problems"><h3><TriangleAlert size={17} aria-hidden="true" /> {problems.length === 1 ? '1 pendência' : `${problems.length} pendências`} antes de salvar</h3>
      <ul>{problems.slice(0, 12).map(problem => <li key={problem.field + problem.message}><button type="button" className="link-button" onClick={() => go(tabOf(problem.field))}>{problem.message}</button></li>)}</ul></section>}
    <section className="studio-integrations"><h2>Integrações</h2><VetsoftConnectionPanel /></section>
  </div>;
}

function PromptTab({ edit, set, problems, now, procedures }: { edit: AgentConfig; set: Edit; problems: ConfigProblem[]; now: string; procedures: number }) {
  const [preview, setPreview] = useState(false);
  const final = useMemo(() => preview ? compileInstruction(edit, { clock: clinicClock(new Date(now)) }) : '', [preview, edit, now]);
  return <div className="studio-stack">
    <section className="studio-card"><h2>Quem é a assistente</h2><div className="studio-row">
      <Input label="Nome da assistente" value={edit.identity.assistant_name} max={LIMITS.name} problem={problemAt(problems, 'identity.assistant_name')} onChange={value => set(c => ({ ...c, identity: { ...c.identity, assistant_name: value } }))} />
      <Input label="Nome da clínica" value={edit.identity.company_name} max={LIMITS.company} problem={problemAt(problems, 'identity.company_name')} onChange={value => set(c => ({ ...c, identity: { ...c.identity, company_name: value } }))} /></div></section>
    <section className="studio-card"><h2>Prompt central</h2>
      <TextArea label="Instruções da clínica para a Nina" value={edit.prompt} max={LIMITS.prompt} rows={22} problem={problemAt(problems, 'prompt')}
        hint="Como a Nina deve atender, o que a clínica oferece e o que nunca fazer. Assuntos específicos ficam melhor em Skills." onChange={value => set(c => ({ ...c, prompt: value }))} />
      <details className="studio-details"><summary><ChevronDown size={16} aria-hidden="true" /> Regras fixas, que valem acima do prompt</summary><pre>{fixedRules}</pre></details>
      <button type="button" className="button secondary" onClick={() => setPreview(open => !open)} aria-expanded={preview}><Eye size={16} aria-hidden="true" /> {preview ? 'Ocultar' : 'Ver'} o texto completo que a IA recebe</button>
      {preview && <><p className="studio-hint">Montado com a configuração em edição e a hora atual. {edit.actions.prices.enabled ? `No simulador entram também os valores de ${procedures} procedimentos ativos.` : ''}</p><pre className="studio-final">{final}</pre></>}
    </section></div>;
}

function SkillCard({ skill, index, total, set, problems, focus }: { skill: AgentSkill; index: number; total: number; set: Edit; problems: ConfigProblem[]; focus: boolean }) {
  const field = `skills.${index}`;
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focus) content.current?.querySelector('input')?.focus(); }, [focus]);
  const patch = (change: Partial<AgentSkill>) => set(c => ({ ...c, skills: c.skills.map((item, at) => at === index ? { ...item, ...change } : item) }));
  return <article className={'studio-skill' + (skill.enabled ? '' : ' off')} ref={content}>
    <header><Switch checked={skill.enabled} onChange={enabled => patch({ enabled })} label={skill.enabled ? 'Ativa' : 'Desligada'} />
      <div className="studio-skill-tools">
        <button type="button" className="icon-button" disabled={index === 0} onClick={() => set(c => ({ ...c, skills: moveItem(c.skills, index, index - 1) }))} aria-label={`Subir ${skill.title || 'skill'}`}><ArrowUp size={16} /></button>
        <button type="button" className="icon-button" disabled={index === total - 1} onClick={() => set(c => ({ ...c, skills: moveItem(c.skills, index, index + 1) }))} aria-label={`Descer ${skill.title || 'skill'}`}><ArrowDown size={16} /></button>
        <button type="button" className="icon-button danger" onClick={() => { if (window.confirm(`Excluir a skill “${skill.title || 'sem nome'}”? Ela sai do rascunho ao salvar.`)) set(c => ({ ...c, skills: c.skills.filter((_, at) => at !== index) })); }} aria-label={`Excluir ${skill.title || 'skill'}`}><Trash2 size={16} /></button></div></header>
    <Problem text={problemAt(problems, field)} />
    <Input label="Nome" value={skill.title} max={LIMITS.title} problem={problemAt(problems, field + '.title')} onChange={title => patch({ title })} />
    <TextArea label="Quando usar" value={skill.when} max={LIMITS.when} rows={2} problem={problemAt(problems, field + '.when')} onChange={when => patch({ when })} />
    <TextArea label="O que a Nina precisa saber" value={skill.content} max={LIMITS.content} rows={7} problem={problemAt(problems, field + '.content')} onChange={value => patch({ content: value })}
      hint="Informações da clínica sobre o assunto: como funciona, preparo, prazos e o que encaminhar para a equipe." />
  </article>;
}

// Os horários livres que a Nina veria agora na agenda do VetSoft (só leitura).
function AgendaPreview({ edit, blocked }: { edit: AgentConfig; blocked: boolean }) {
  const [result, setResult] = useState<AgentAvailability | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const look = async () => {
    setBusy(true); setError(null);
    try { setResult(await client.agentAvailability(edit)); }
    catch (failure) { setError(failure instanceof ClientError && failure.code === 'TOO_MANY_ATTEMPTS' ? 'Muitas consultas seguidas. Aguarde alguns minutos.' : errorText(failure)); }
    finally { setBusy(false); }
  };
  const day = (date: string) => `${weekdays[weekdayOf(date)]}, ${date.slice(8, 10)}/${date.slice(5, 7)}`;
  return <div className="agenda-preview">
    <button type="button" className="button secondary" disabled={busy || blocked} title={blocked ? 'Corrija as pendências antes' : undefined} onClick={() => void look()}>
      <CalendarClock size={16} aria-hidden="true" /> {busy ? 'Consultando o VetSoft…' : 'Ver horários livres da semana'}</button>
    {error && <ErrorNotice message={error} />}
    {result && (result.status !== 'ok' ? <p className="studio-problem" role="status"><TriangleAlert size={14} aria-hidden="true" /> {availabilityLabel(result)?.text}. A Nina não vai sugerir horários: ela pergunta a preferência do tutor e chama a equipe.</p> :
      <div role="status"><p className="muted">Consultado no VetSoft às {new Date(result.checked_at!).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' })}. Cada atendimento ocupa {result.slot} minutos; a Nina escolhe inícios dentro destas faixas. {freeSlots(result)} horários livres.</p>
        {result.days.length ? <ul className="agenda-days">{result.days.map(item => <li key={item.date}><strong>{day(item.date)}</strong> {item.ranges.map(range => `${range.start}–${range.end}`).join(', ')}</li>)}</ul> :
          <p className="studio-empty">Nenhum horário livre nos próximos {result.lookahead} dias.</p>}</div>)}
  </div>;
}

function SkillsTab({ edit, set, problems, procedures }: { edit: AgentConfig; set: Edit; problems: ConfigProblem[]; procedures?: { active: number; priced: number } }) {
  const [focus, setFocus] = useState<string | null>(null);
  const add = (title = '', when = '') => {
    const id = newSkillId(title, new Set(edit.skills.map(skill => skill.id)));
    set(c => ({ ...c, skills: [...c.skills, { id, title, when, content: '', enabled: true }] }));
    setFocus(id);
  };
  const used = new Set(edit.skills.map(skill => skill.title.trim().toLowerCase()));
  return <div className="studio-stack">
    <section className="studio-card"><div className="studio-section-head"><div><h2>Conhecimentos</h2><p className="muted">Cada skill é um assunto. A Nina usa a skill quando a conversa combina com o “quando usar”, e o simulador mostra quais ela usou.</p></div>
      <button type="button" className="button primary" disabled={edit.skills.length >= LIMITS.skills} onClick={() => add()}><Plus size={16} aria-hidden="true" /> Nova skill</button></div>
      <Problem text={problemAt(problems, 'skills')} />
      <div className="studio-suggestions" aria-label="Sugestões de skills">{skillSuggestions.filter(item => !used.has(item.title.toLowerCase())).map(item =>
        <button key={item.title} type="button" className="studio-chip" disabled={edit.skills.length >= LIMITS.skills} onClick={() => add(item.title, item.when)}><Plus size={13} aria-hidden="true" /> {item.title}</button>)}</div>
      {edit.skills.length ? edit.skills.map((skill, index) => <SkillCard key={skill.id} skill={skill} index={index} total={edit.skills.length} set={set} problems={problems} focus={focus === skill.id} />) :
        <p className="studio-empty">Nenhuma skill ainda. Comece por uma sugestão ou crie a sua.</p>}
    </section>
    <section className="studio-card"><h2>Ações</h2><p className="muted">A Nina só propõe. A equipe confirma tudo, e nada é feito na agenda automaticamente.</p>
      {actionKeys.map(key => { const info = actionInfo[key as AgentActionKey], action = edit.actions[key as AgentActionKey];
        return <article key={key} className={'studio-action' + (action.enabled ? '' : ' off')}>
          <header><Switch checked={action.enabled} disabled={'fixed' in info} onChange={enabled => set(c => ({ ...c, actions: { ...c.actions, [key]: { ...c.actions[key as AgentActionKey], enabled } } }))} label={info.title} />{'fixed' in info && <span className="studio-tag">Sempre ligada</span>}</header>
          <p className="muted">{info.detail}{key === 'prices' && procedures ? <> {procedures.active} procedimentos ativos, {procedures.priced} com valor. <Link to="/procedimentos">Ver procedimentos</Link></> : null}</p>
          {action.enabled && <TextArea label="Regras desta ação (opcional)" value={action.rules} max={LIMITS.rules} rows={2} problem={problemAt(problems, `actions.${key}.rules`)}
            onChange={rules => set(c => ({ ...c, actions: { ...c.actions, [key]: { ...c.actions[key as AgentActionKey], rules } } }))} />}
          {key === 'appointment' && action.enabled && <AgendaPreview edit={edit} blocked={problems.length > 0} />}
          <Problem text={problemAt(problems, `actions.${key}`)} /></article>; })}
    </section></div>;
}

function Intervals({ day, change, field, problems, label }: { day: AgentDay; change: (day: AgentDay) => void; field: string; problems: ConfigProblem[]; label: string }) {
  const update = (index: number, key: 'start' | 'end', value: string) => change({ ...day, intervals: day.intervals.map((item, at) => at === index ? { ...item, [key]: value } : item) });
  return <div className="studio-intervals">
    {day.open ? day.intervals.map((item, index) => <span key={index} className="studio-interval">
      <input type="time" value={item.start} aria-label={`${label}, início da faixa ${index + 1}`} onChange={event => update(index, 'start', event.target.value)} />
      <span aria-hidden="true">às</span>
      <input type="time" value={item.end} aria-label={`${label}, fim da faixa ${index + 1}`} onChange={event => update(index, 'end', event.target.value)} />
      {day.intervals.length > 1 && <button type="button" className="icon-button" onClick={() => change({ ...day, intervals: day.intervals.filter((_, at) => at !== index) })} aria-label={`Remover faixa ${index + 1} de ${label}`}><X size={15} /></button>}
    </span>) : <span className="muted">Fechado</span>}
    {day.open && day.intervals.length < LIMITS.intervals && <button type="button" className="link-button" onClick={() => change({ ...day, intervals: [...day.intervals, { start: day.intervals.at(-1)?.end ?? '08:00', end: '18:00' }] })}>+ faixa</button>}
    {problemsUnder(problems, field).slice(0, 1).map(problem => <Problem key={problem.field} text={problem.message} />)}
  </div>;
}

function ScheduleTab({ edit, set, problems, now }: { edit: AgentConfig; set: Edit; problems: ConfigProblem[]; now: string }) {
  const status = scheduleStatus(edit.schedule, clinicClock(new Date(now)));
  const setWeek = (index: number, day: AgentDay) => set(c => ({ ...c, schedule: { ...c.schedule, week: c.schedule.week.map((item, at) => at === index ? day : item) } }));
  const exceptions = edit.schedule.exceptions;
  const setException = (index: number, change: Partial<AgentConfig['schedule']['exceptions'][number]>) =>
    set(c => ({ ...c, schedule: { ...c.schedule, exceptions: c.schedule.exceptions.map((item, at) => at === index ? { ...item, ...change } : item) } }));
  const toggle = (day: AgentDay, open: boolean): AgentDay => ({ open, intervals: open ? (day.intervals.length ? day.intervals : [{ start: '08:00', end: '18:00' }]) : [] });
  return <div className="studio-stack">
    <section className="studio-card"><div className="studio-section-head"><div><h2>Semana</h2><p className="muted">Horário de Brasília. {status.label}.</p></div>
      <button type="button" className="button secondary" onClick={() => set(c => ({ ...c, schedule: { ...c.schedule, week: c.schedule.week.map((day, index) => index >= 2 && index <= 5 ? structuredClone(c.schedule.week[1]) : day) } }))}>Copiar segunda para terça a sexta</button></div>
      <div className="studio-week">{edit.schedule.week.map((day, index) => <div key={index} className="studio-day"><strong>{weekdays[index]}</strong>
        <Switch checked={day.open} onChange={open => setWeek(index, toggle(day, open))} label={day.open ? 'Aberto' : 'Fechado'} />
        <Intervals day={day} label={weekdays[index]} field={`schedule.week.${index}`} problems={problems} change={value => setWeek(index, value)} /></div>)}</div>
      <Problem text={problemAt(problems, 'schedule.week')} /></section>
    <section className="studio-card"><div className="studio-section-head"><div><h2>Datas especiais</h2><p className="muted">Feriados, recessos e horários diferentes. Valem no lugar do dia da semana.</p></div>
      <button type="button" className="button secondary" disabled={exceptions.length >= LIMITS.exceptions} onClick={() => set(c => ({ ...c, schedule: { ...c.schedule,
        exceptions: [...c.schedule.exceptions, { date: '', label: '', open: false, intervals: [] }] } }))}><CalendarClock size={16} aria-hidden="true" /> Nova data</button></div>
      {exceptions.length ? exceptions.map((item, index) => <div key={index} className="studio-exception">
        <input type="date" value={item.date} aria-label={`Data especial ${index + 1}`} onChange={event => setException(index, { date: event.target.value })} />
        <input type="text" value={item.label} maxLength={LIMITS.title} placeholder="Ex.: Natal" aria-label={`Descrição da data ${index + 1}`} onChange={event => setException(index, { label: event.target.value })} />
        <Switch checked={item.open} onChange={open => setException(index, { ...toggle(item, open) })} label={item.open ? 'Aberto' : 'Fechado'} />
        <Intervals day={item} label={item.label || `data ${index + 1}`} field={`schedule.exceptions.${index}`} problems={problems} change={day => setException(index, day)} />
        <button type="button" className="icon-button danger" onClick={() => set(c => ({ ...c, schedule: { ...c.schedule, exceptions: c.schedule.exceptions.filter((_, at) => at !== index) } }))} aria-label={`Remover data especial ${index + 1}`}><Trash2 size={16} /></button>
      </div>) : <p className="studio-empty">Nenhuma data especial.</p>}
      <Problem text={problemAt(problems, 'schedule.exceptions')} /></section>
    <section className="studio-card"><h2>Fora do horário</h2><div className="studio-radios" role="radiogroup" aria-label="Fora do horário">
      {Object.entries(outsideModes).map(([key, label]) => <label key={key}><input type="radio" name="outside" checked={edit.schedule.outside === key}
        onChange={() => set(c => ({ ...c, schedule: { ...c.schedule, outside: key as AgentConfig['schedule']['outside'] } }))} /> {label}</label>)}</div>
      {edit.schedule.outside === 'reply' && <p className="studio-hint">A Nina avisa que a equipe retorna no próximo horário quando o pedido depender dela.</p>}
      {edit.schedule.outside === 'message' && <TextArea label="Mensagem de fora do horário" value={edit.schedule.outside_message} max={LIMITS.outsideMessage} rows={3}
        problem={problemAt(problems, 'schedule.outside_message')} onChange={value => set(c => ({ ...c, schedule: { ...c.schedule, outside_message: value } }))} />}
    </section></div>;
}

function BehaviorTab({ edit, set, problems }: { edit: AgentConfig; set: Edit; problems: ConfigProblem[] }) {
  const identity = (change: Partial<AgentConfig['identity']>) => set(c => ({ ...c, identity: { ...c.identity, ...change } }));
  const behavior = (change: Partial<AgentConfig['behavior']>) => set(c => ({ ...c, behavior: { ...c.behavior, ...change } }));
  const seconds = (value: string) => value === '' ? NaN : Number(value);
  return <div className="studio-stack"><section className="studio-card"><h2>Jeito de falar</h2><div className="studio-row three">
    <Choice label="Tom" value={edit.identity.tone} options={tones} onChange={tone => identity({ tone })} />
    <Choice label="Emojis" value={edit.identity.emojis} options={emojiModes} onChange={emojis => identity({ emojis })} />
    <Choice label="Tamanho das respostas" value={edit.behavior.reply_length} options={replyLengths} onChange={reply_length => behavior({ reply_length })} /></div>
    <Switch checked={edit.behavior.split_messages} onChange={split_messages => behavior({ split_messages })} label="Dividir respostas longas em até três mensagens" /></section>
    <section className="studio-card"><h2>Tempo de resposta</h2><p className="muted">Espera antes de responder, para soar natural. Vale quando o atendimento automático for liberado; no simulador a resposta é imediata.</p>
      <div className="studio-row">
        <Input label="Mínimo (segundos)" type="number" value={Number.isFinite(edit.behavior.delay_min) ? String(edit.behavior.delay_min) : ''} onChange={value => behavior({ delay_min: seconds(value) })} />
        <Input label="Máximo (segundos)" type="number" value={Number.isFinite(edit.behavior.delay_max) ? String(edit.behavior.delay_max) : ''} onChange={value => behavior({ delay_max: seconds(value) })} /></div>
      <Problem text={problemAt(problems, 'behavior.delay')} /></section></div>;
}

function AiTab({ edit, set, problems, providers }: { edit: AgentConfig; set: Edit; problems: ConfigProblem[]; providers?: Record<AgentProvider, boolean> }) {
  const choose = (provider: AgentProvider, model: string) => set(c => ({ ...c, ai: { provider, model } }));
  const current = edit.ai;
  const custom = !aiCatalog[current.provider].models.some(item => item.id === current.model);
  return <div className="studio-stack">
    <section className="studio-card"><h2>Qual IA a Nina usa</h2>
      <p className="muted">A escolha vale na hora para o simulador e, depois de publicada, para o atendimento. Cada IA cobra à parte, na conta da empresa dela.</p>
      <Problem text={problemAt(problems, 'ai.provider') ?? problemAt(problems, 'ai.model')} /></section>
    <div className="studio-ai" role="radiogroup" aria-label="Inteligência artificial">
      {(Object.keys(aiCatalog) as AgentProvider[]).map(provider => {
        const info = aiCatalog[provider], selected = current.provider === provider, connected = providers?.[provider] ?? false;
        return <section key={provider} className={'studio-ai-card' + (selected ? ' selected' : '')}>
          <header><label className="studio-ai-pick"><input type="radio" name="ai-provider" checked={selected} onChange={() => choose(provider, info.models[0].id)} />
            <span><strong>{info.label}</strong><small>{info.company}</small></span></label>
            <span className={'studio-tag' + (connected ? '' : ' pending')}>{connected ? 'Conectado' : 'Falta configurar'}</span></header>
          {!connected && <p className="studio-hint">Para usar, a chave <code>{info.key}</code> precisa ser cadastrada no servidor (nina-api, no Dokploy).</p>}
          <div className="studio-radios" role="radiogroup" aria-label={'Modelos do ' + info.label}>
            {info.models.map(model => <label key={model.id}><input type="radio" name={'model-' + provider} checked={selected && current.model === model.id} onChange={() => choose(provider, model.id)} />
              <span><strong>{model.label}</strong> <small className="muted">{model.note}</small></span></label>)}
            <label><input type="radio" name={'model-' + provider} checked={selected && custom} onChange={() => choose(provider, selected && custom ? current.model : '')} /> <span><strong>Outro modelo</strong> <small className="muted">digite o identificador</small></span></label>
          </div>
          {selected && custom && <Input label={`Identificador do modelo (${info.label})`} value={current.model} max={64} problem={problemAt(problems, 'ai.model')} onChange={value => choose(provider, value.trim())} />}
        </section>;
      })}
    </div>
    <p className="studio-hint">No simulador, a conversa e a configuração vão para a empresa da IA escolhida. Na GPT, o pedido vai marcado para não ficar guardado.</p>
  </div>;
}

function Simulator({ studio, edit, problems, turns, setTurns }: { studio: AgentStudio; edit: AgentConfig; problems: ConfigProblem[]; turns: SimTurn[]; setTurns: (change: (turns: SimTurn[]) => SimTurn[]) => void }) {
  const [source, setSource] = useState<'editing' | 'published'>('editing');
  const [at, setAt] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const log = useRef<HTMLOListElement>(null);
  useEffect(() => { log.current?.lastElementChild?.scrollIntoView({ block: 'nearest' }); }, [turns, busy]);
  const ai = source === 'published' && studio.published ? studio.published.payload.ai : edit.ai;
  const info = aiCatalog[ai.provider];
  const blocked = !studio.simulator?.enabled ? 'O simulador está desligado: as IAs não estão ligadas neste servidor.' :
    !studio.simulator.providers?.[ai.provider] ? `O ${info.label} não está configurado no servidor: falta a chave ${info.key}. Troque de IA na aba Modelo de IA ou cadastre a chave.` :
    source === 'editing' && problems.length ? 'Corrija as pendências da configuração antes de simular.' : source === 'published' && !studio.published ? 'Ainda não há versão publicada.' : null;
  const send = async () => {
    const text = draft.trim();
    if (!text || busy || blocked) return;
    if (at && !clockFromLocal(at)) return setError('Data e hora inválidas.');
    const next: SimTurn[] = [...turns, { from: 'tutor', text }];
    setTurns(() => next); setDraft(''); setBusy(true); setError(null);
    try {
      const result = await client.simulateAgent({ source, payload: source === 'editing' ? edit : null, at: at || null, messages: simulationMessages(next) });
      setTurns(list => [...list, { from: 'nina', text: result.reply ?? '', parts: result.parts, meta: { model: result.model_label, skills: result.skills_used.map(skill => skill.title),
        action: result.action && { title: result.action.title, details: actionDetails(result.action.details), warnings: result.action.warnings },
        schedule: result.schedule.label, open: result.schedule.open, note: result.note, provider: result.provider_called, elapsed: result.elapsed_ms,
        agenda: availabilityLabel(result.availability) } }]);
    } catch (failure) {
      setError(failure instanceof ClientError && failure.code === 'TOO_MANY_ATTEMPTS' ? 'Limite de testes atingido: até 3 por minuto e 10 por dia para cada administrador. Tente mais tarde.' : errorText(failure));
      setTurns(list => list.slice(0, -1)); setDraft(text);
    } finally { setBusy(false); }
  };
  return <div className="studio-sim">
    <section className="studio-card warn"><TriangleAlert size={20} aria-hidden="true" /><div><p><strong>Teste sem envio.</strong> Nada vai para o WhatsApp. A conversa e a configuração vão para a {info.company} ({modelLabel(ai)}): não use nomes, telefones ou dados reais de tutores.</p>
      <p className="muted">Limite compartilhado com os Testes da Nina: 3 por minuto e 10 por dia por administrador.</p></div></section>
    <div className="studio-sim-controls">
      <Choice<'editing' | 'published'> label="Configuração" value={source} options={{ editing: 'Em edição (inclui o que não foi salvo)', published: studio.published ? `Versão publicada ${studio.published.version}` : 'Versão publicada' }} onChange={setSource} />
      <div className="studio-field"><label htmlFor="sim-at">Simular data e hora</label><input id="sim-at" type="datetime-local" value={at} onChange={event => setAt(event.target.value)} />
        <button type="button" className="link-button" onClick={() => setAt('')}>{at ? 'Usar a hora atual' : `Agora (${localInput(clinicClock()).slice(11)})`}</button></div>
      <button type="button" className="button secondary" disabled={!turns.length || busy} onClick={() => { setTurns(() => []); setError(null); }}><RotateCcw size={16} aria-hidden="true" /> Recomeçar</button>
    </div>
    <ol className="studio-sim-log" ref={log} aria-live="polite" aria-label="Conversa simulada">
      {!turns.length && <li className="studio-empty">Escreva como se fosse um tutor. Exemplo: “Quanto custa a vacina V10?”</li>}
      {turns.map((turn, index) => turn.from === 'tutor' ? <li key={index} className="sim-bubble tutor"><span className="sr-only">Tutor:</span>{turn.text}</li> :
        <li key={index} className="sim-turn"><span className="sr-only">{edit.identity.assistant_name}:</span>
          {turn.parts.length ? turn.parts.map((part, at) => <p key={at} className="sim-bubble nina">{part}</p>) : <p className="sim-bubble silent">Sem resposta</p>}
          <div className="sim-meta">{turn.meta.note && <span className="studio-tag pending">{turn.meta.note}</span>}
            {turn.meta.model && <span className="studio-tag model">{turn.meta.model}</span>}
            <span className={'studio-tag ' + (turn.meta.open ? '' : 'pending')}>{turn.meta.schedule}</span>
            {turn.meta.agenda && <span className={'studio-tag ' + (turn.meta.agenda.ok ? '' : 'pending')}><CalendarClock size={12} aria-hidden="true" /> {turn.meta.agenda.text}</span>}
            {turn.meta.skills.map(skill => <span key={skill} className="studio-tag skill"><Sparkles size={12} aria-hidden="true" /> {skill}</span>)}
            {turn.meta.provider && turn.meta.elapsed !== undefined && <span className="studio-tag">{(turn.meta.elapsed / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s</span>}</div>
          {turn.meta.action && <div className="sim-action"><strong>Proposta: {turn.meta.action.title}</strong><span className="muted"> · não executada</span>
            {turn.meta.action.details.length > 0 && <dl>{turn.meta.action.details.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>}
            {turn.meta.action.warnings.map(warning => <Problem key={warning} text={warning} />)}</div>}</li>)}
      {busy && <li className="sim-turn"><p className="sim-bubble nina typing" role="status">Pensando…</p></li>}
    </ol>
    {error && <ErrorNotice message={error} />}
    {blocked ? <p className="studio-blocked">{blocked}</p> : <form className="studio-sim-form" onSubmit={event => { event.preventDefault(); void send(); }}>
      <label className="sr-only" htmlFor="sim-text">Mensagem do tutor</label>
      <textarea id="sim-text" rows={2} maxLength={1500} value={draft} placeholder="Mensagem do tutor" onChange={event => setDraft(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />
      <button className="button primary" disabled={busy || !draft.trim()}><Send size={16} aria-hidden="true" /> Enviar como tutor</button></form>}
  </div>;
}

function VersionDialog({ version, close, restore, busy }: { version: AgentStudioVersion & { payload: AgentConfig }; close: () => void; restore: () => void; busy: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { const element = dialog.current; if (element && !element.open) element.showModal(); return () => element?.close(); }, []);
  const config = version.payload;
  return <dialog ref={dialog} className="studio-dialog" aria-label={`Versão ${version.version}`} onCancel={event => { event.preventDefault(); close(); }}>
    <header><div><h2>Versão {version.version}</h2><p className="muted">{version.note} · {dateLabel(version.published_at, true)} · {version.published_by}</p></div>
      <button type="button" className="icon-button" onClick={close} aria-label="Fechar"><X size={18} /></button></header>
    <div className="studio-dialog-body">
      <p><strong>Assistente:</strong> {config.identity.assistant_name} · {config.identity.company_name}</p>
      <p><strong>IA:</strong> {config.ai ? modelLabel(config.ai) : 'Gemini 3.5 Flash-Lite'}</p>
      <p><strong>Skills:</strong> {config.skills.length ? config.skills.map(skill => skill.title + (skill.enabled ? '' : ' (desligada)')).join(', ') : 'nenhuma'}</p>
      <p><strong>Ações:</strong> {actionKeys.filter(key => config.actions[key as AgentActionKey].enabled).map(key => actionInfo[key as AgentActionKey].title).join(', ')}</p>
      <TextArea label="Prompt central" value={config.prompt} max={LIMITS.prompt} rows={12} readOnly />
    </div>
    <footer><button type="button" className="button secondary" onClick={close}>Fechar</button>
      <button type="button" className="button primary" disabled={busy} onClick={restore}><Undo2 size={16} aria-hidden="true" /> Trazer para o rascunho</button></footer>
  </dialog>;
}

function PublishDialog({ next, changed, close, publish }: { next: number; changed: string[]; close: () => void; publish: (note: string) => Promise<void> }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { const element = dialog.current; if (element && !element.open) element.showModal(); return () => element?.close(); }, []);
  return <dialog ref={dialog} className="studio-dialog small" aria-labelledby="publish-title" onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={async event => { event.preventDefault(); if (busy || !note.trim()) return; setBusy(true); setError(null);
      try { await publish(note.trim()); } catch (failure) { setError(errorText(failure)); setBusy(false); } }}>
      <header><h2 id="publish-title">Publicar versão {next}</h2></header>
      <div className="studio-dialog-body"><p>Muda: {changed.length ? changed.map(key => sectionLabels[key as keyof typeof sectionLabels]).join(', ') : 'primeira versão'}.</p>
        <p className="muted">Publicar guarda esta configuração como a oficial: é ela que a Nina usa quando estiver ligada e conectada ao WhatsApp.</p>
        <Input label="O que mudou" value={note} max={LIMITS.note} onChange={setNote} />{error && <ErrorNotice message={error} />}</div>
      <footer><button type="button" className="button secondary" disabled={busy} onClick={close}>Cancelar</button>
        <button className="button primary" disabled={busy || !note.trim()}><CheckCircle2 size={16} aria-hidden="true" /> {busy ? 'Publicando…' : 'Publicar'}</button></footer></form>
  </dialog>;
}

export function AgentStudioPage() {
  const { session } = useNativeAuth();
  const isAdmin = session?.user.roles.includes('admin') ?? false;
  const [params, setParams] = useSearchParams();
  const tab: StudioTab = isStudioTab(params.get('aba')) ? params.get('aba') as StudioTab : 'visao';
  const go = useCallback((next: StudioTab) => setParams(next === 'visao' ? {} : { aba: next }, { replace: true }), [setParams]);
  const [studio, setStudio] = useState<AgentStudio | null>(null);
  const [edit, setEdit] = useState<AgentConfig | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [viewing, setViewing] = useState<(AgentStudioVersion & { payload: AgentConfig }) | null>(null);
  const [turns, setTurns] = useState<SimTurn[]>([]);
  const [revision, setRevision] = useState(0);
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => { const timer = setInterval(() => setNow(new Date().toISOString()), 60000); return () => clearInterval(timer); }, []);

  useEffect(() => {
    if (!isAdmin) return;
    const controller = new AbortController();
    setLoadError(null);
    client.agentStudio(controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setStudio(data);
      const draft = data.draft;
      if (draft) setEdit(unsaved && unsaved.revision === draft.revision ? unsaved.payload : draft.payload);
    }).catch(error => { if (!controller.signal.aborted) setLoadError(errorText(error)); });
    return () => controller.abort();
  }, [isAdmin, revision]);

  const base = studio?.draft?.payload ?? null;
  const dirty = Boolean(edit && base && stableJson(edit) !== stableJson(base));
  useEffect(() => { unsaved = dirty && edit && studio?.draft ? { revision: studio.draft.revision, payload: edit } : null; }, [dirty, edit, studio]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const problems: ConfigProblem[] = useMemo(() => edit ? checkAgentConfig(edit).problems : [], [edit]);
  const changed = useMemo(() => studio?.published && edit ? changedSections(studio.published.payload, edit) : [], [studio, edit]);
  const set: Edit = useCallback(change => setEdit(current => current && change(current)), []);

  const save = useCallback(async () => {
    if (!studio?.draft || !edit || !dirty || saving || problems.length) return;
    setSaving(true); setNotice(null);
    try {
      const result = await client.saveAgentDraft(studio.draft.revision, edit);
      setStudio(current => current && current.draft ? { ...current, draft: { ...current.draft, payload: edit, revision: result.revision, updated_at: result.updated_at, updated_by: session?.user.full_name || 'Você' } } : current);
      unsaved = null; setNotice({ kind: 'ok', text: 'Rascunho salvo.' });
    } catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setSaving(false); }
  }, [studio, edit, dirty, saving, problems.length, session]);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => { if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') { event.preventDefault(); void save(); } };
    window.addEventListener('keydown', keys);
    return () => window.removeEventListener('keydown', keys);
  }, [save]);

  if (!isAdmin) return <section className="panel empty"><h1>Acesso restrito</h1><p>A área Agente & IA está disponível para administradores.</p></section>;
  if (loadError) return <ErrorNotice message={loadError} retry={() => setRevision(n => n + 1)} />;
  if (!studio) return <Loading>Carregando a área do agente…</Loading>;
  // API publicada antes da migração 0012: segue a página anterior, só leitura.
  if (!studio.available || !edit || !studio.draft) return <AgentSettingsPage />;
  const readOnly = !studio.writable;
  const latest = studio.versions?.[0]?.version ?? 0;
  const restore = async (version: number) => {
    if (dirty && !window.confirm('Há alterações não salvas. Trazer a versão antiga descarta essas alterações. Continuar?')) return;
    setSaving(true); setNotice(null);
    try {
      const result = await client.restoreAgentVersion(studio.draft!.revision, version);
      unsaved = null; setEdit(result.payload); setViewing(null); setRevision(n => n + 1);
      setNotice({ kind: 'ok', text: `Versão ${version} trazida para o rascunho. Revise e publique quando quiser.` });
    } catch (error) { setNotice({ kind: 'error', text: errorText(error) }); }
    finally { setSaving(false); }
  };
  const status = saving ? 'Salvando…' : problems.length ? `${problems.length === 1 ? '1 pendência' : problems.length + ' pendências'} para corrigir` :
    dirty ? 'Alterações não salvas' : `Rascunho salvo · ${dateLabel(studio.draft.updated_at, true)} por ${studio.draft.updated_by}`;
  return <div className="studio">
    <header className="page-heading studio-heading"><p className="eyebrow">Atendimento da clínica</p><h1>Agente & IA</h1>
      <p className="muted">Prompt, skills, horários e comportamento da {edit.identity.assistant_name}, com simulador e versões.</p></header>
    <div className="studio-bar" role="region" aria-label="Rascunho">
      <span className={'studio-status' + (problems.length ? ' bad' : dirty ? ' dirty' : '')} aria-live="polite">{status}</span>
      {readOnly && <span className="studio-tag pending">Somente leitura: a permissão de edição ainda não foi liberada no servidor.</span>}
      <div className="studio-bar-actions">
        {dirty && <button type="button" className="button secondary" disabled={saving} onClick={() => { if (window.confirm('Descartar as alterações não salvas?')) { unsaved = null; setEdit(base); } }}>Descartar</button>}
        <button type="button" className="button secondary" disabled={readOnly || !dirty || saving || problems.length > 0} onClick={() => void save()}>{saving ? 'Salvando…' : 'Salvar rascunho'}</button>
        <button type="button" className="button primary" disabled={readOnly || dirty || saving || problems.length > 0 || (Boolean(studio.published) && !changed.length)} onClick={() => setPublishing(true)}
          title={dirty ? 'Salve o rascunho antes de publicar' : !changed.length && studio.published ? 'O rascunho é igual à versão publicada' : undefined}>Publicar…</button></div></div>
    {notice && <p className={notice.kind === 'ok' ? 'success studio-notice' : 'notice studio-notice'} role={notice.kind === 'ok' ? 'status' : 'alert'}>{notice.text}</p>}
    <div className="studio-tabs" role="tablist" aria-label="Seções">{studioTabs.map(item => {
      const count = item.id === 'visao' ? 0 : problems.filter(problem => tabOf(problem.field) === item.id).length;
      return <button key={item.id} type="button" role="tab" id={'tab-' + item.id} aria-selected={tab === item.id} aria-controls="studio-panel" tabIndex={tab === item.id ? 0 : -1}
        onClick={() => go(item.id)} onKeyDown={event => { const at = studioTabs.findIndex(t => t.id === tab); const next = event.key === 'ArrowRight' ? at + 1 : event.key === 'ArrowLeft' ? at - 1 : null;
          if (next === null) return; event.preventDefault(); const target = studioTabs[(next + studioTabs.length) % studioTabs.length]; go(target.id); document.getElementById('tab-' + target.id)?.focus(); }}>
        {item.label}{count > 0 && <span className="studio-count" aria-label={`${count} pendências`}>{count}</span>}</button>; })}</div>
    <fieldset id="studio-panel" role="tabpanel" aria-labelledby={'tab-' + tab} className="studio-panel" disabled={readOnly && !['visao', 'simulador', 'versoes'].includes(tab)}>
      {tab === 'visao' && <Overview studio={studio} edit={edit} problems={problems} go={go} changed={changed} now={now} switchNina={async enabled => {
        const automation = await client.setNinaAutomation(enabled);
        setStudio(current => current && { ...current, automation });
        setNotice({ kind: 'ok', text: automation.enabled ? `${edit.identity.assistant_name} ligada.` : `${edit.identity.assistant_name} desligada.` });
      }} />}
      {tab === 'prompt' && <PromptTab edit={edit} set={set} problems={problems} now={now} procedures={studio.procedures?.active ?? 0} />}
      {tab === 'skills' && <SkillsTab edit={edit} set={set} problems={problems} procedures={studio.procedures} />}
      {tab === 'horarios' && <ScheduleTab edit={edit} set={set} problems={problems} now={now} />}
      {tab === 'comportamento' && <BehaviorTab edit={edit} set={set} problems={problems} />}
      {tab === 'ia' && <AiTab edit={edit} set={set} problems={problems} providers={studio.simulator?.providers} />}
      {tab === 'simulador' && <Simulator studio={studio} edit={edit} problems={problems} turns={turns} setTurns={setTurns} />}
      {tab === 'versoes' && <section className="studio-card"><h2>Versões publicadas</h2>
        <p className="muted">Cada publicação fica guardada e não pode ser alterada. Uma versão antiga volta como rascunho, para revisar antes de publicar de novo.</p>
        <ul className="studio-versions">{studio.versions!.map(item => <li key={item.version}>
          <div><strong>Versão {item.version}</strong>{item.version === latest && <span className="studio-tag">Publicada</span>}{item.version === studio.draft!.based_on && <span className="studio-tag pending">Base do rascunho</span>}
            <p className="muted">{item.note} · {dateLabel(item.published_at, true)} · {item.published_by}</p></div>
          <button type="button" className="button secondary" onClick={async () => { try { setViewing(await client.agentVersion(item.version)); } catch (error) { setNotice({ kind: 'error', text: errorText(error) }); } }}>Ver</button></li>)}</ul>
        {!studio.versions!.length && <p className="studio-empty">Nenhuma versão publicada.</p>}</section>}
    </fieldset>
    {viewing && <VersionDialog version={viewing} busy={saving || readOnly} close={() => setViewing(null)} restore={() => void restore(viewing.version)} />}
    {publishing && <PublishDialog next={latest + 1} changed={changed} close={() => setPublishing(false)} publish={async note => {
      const result = await client.publishAgent(studio.draft!.revision, note);
      setPublishing(false); setNotice({ kind: 'ok', text: `Versão ${result.version} publicada.` }); setRevision(n => n + 1);
    }} />}
  </div>;
}
