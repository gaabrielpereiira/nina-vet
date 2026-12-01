// Horários livres: o horário de atendimento da clínica menos o que já está na agenda
// do VetSoft. Sem rede nem banco. Da agenda só entram início, fim e situação de cada
// evento: nomes de tutores e animais nunca chegam aqui.
import { addDays, clinicClock, clockLabel, dayRule, minutesOf } from './agent-config.mjs';

export const SLOT_MINUTES = 30;
export const LOOKAHEAD_DAYS = 7;
// Hoje, só a partir de uma hora depois de agora.
export const LEAD_MINUTES = 60;
const DAY = 1440;
const START_FIELDS = ['dat_evento', 'dat_inicio', 'data_evento', 'start', 'dat_agendamento'];
const END_FIELDS = ['dat_termino', 'dat_fim', 'end'];
const TIME_FIELDS = ['hor_inicio', 'hora_inicio', 'hor_evento', 'hora'];
const END_TIME_FIELDS = ['hor_termino', 'hor_fim', 'hora_fim'];
const STATUS_FIELDS = ['sit_evento', 'des_situacao', 'status'];
const pick = (item, fields) => fields.map(field => item?.[field]).find(value => typeof value === 'string' && value.trim()) ?? null;
const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/;
const dateTime = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?$/;
const validDay = value => dateOnly.test(value) && new Date(value + 'T12:00:00Z').toISOString().slice(0, 10) === value;

// Data e hora do VetSoft no relógio da clínica. Sem fuso, a hora já é a da clínica.
export function clinicTime(value) {
  const match = dateTime.exec(typeof value === 'string' ? value.trim() : '');
  if (!match || !validDay(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59) return null;
  if (!match[4]) return { date: match[1], minutes: Number(match[2]) * 60 + Number(match[3]) };
  const instant = new Date(value.trim().replace(' ', 'T'));
  if (Number.isNaN(instant.getTime())) return null;
  const clock = clinicClock(instant);
  return { date: clock.date, minutes: clock.minutes };
}
const timeOf = value => typeof value === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(value.trim()) && Number(value.slice(0, 2)) < 24 && Number(value.slice(3, 5)) < 60
  ? Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5)) : null;

// Intervalos ocupados por dia. Evento cancelado não ocupa; sem fim, ocupa 30 minutos;
// evento só com data (sem hora) bloqueia o dia inteiro, por precaução. Evento que não dá
// para ler conta em `unreadable`: ignorá-lo faria um horário ocupado parecer livre.
export function readAgenda(events) {
  const busy = [];
  let unreadable = 0;
  for (const event of Array.isArray(events) ? events : []) {
    if (!event || typeof event !== 'object') { unreadable++; continue; }
    if (/cancel|desmarc/i.test(pick(event, STATUS_FIELDS) ?? '')) continue;
    const startText = pick(event, START_FIELDS);
    if (!startText) { unreadable++; continue; }
    let start = clinicTime(startText);
    if (!start && validDay(startText.trim())) {
      const minutes = timeOf(pick(event, TIME_FIELDS));
      if (minutes === null) { busy.push({ date: startText.trim(), start: 0, end: DAY }); continue; }
      start = { date: startText.trim(), minutes };
    }
    if (!start) { unreadable++; continue; }
    const endText = pick(event, END_FIELDS);
    let end = endText ? clinicTime(endText) : null;
    if (!end && start) {
      const minutes = timeOf(pick(event, END_TIME_FIELDS));
      if (minutes !== null) end = { date: start.date, minutes };
    }
    // Fim no mesmo dia e depois do início; senão, 30 minutos. Nada passa de 12 horas.
    let finish = end && end.date === start.date && end.minutes > start.minutes ? end.minutes
      : end && end.date > start.date ? DAY : start.minutes + SLOT_MINUTES;
    finish = Math.min(finish, start.minutes + 720, DAY);
    busy.push({ date: start.date, start: start.minutes, end: finish });
  }
  return { busy, unreadable };
}
export const busyFromEvents = events => readAgenda(events).busy;

// Faixas livres por dia, em blocos de 30 minutos alinhados à hora cheia e à meia hora.
export function freeRanges(schedule, busy, clock, { days = LOOKAHEAD_DAYS, slot = SLOT_MINUTES, lead = LEAD_MINUTES } = {}) {
  const result = [];
  for (let offset = 0; offset < days; offset++) {
    const date = addDays(clock.date, offset), rule = dayRule(schedule, date);
    if (!rule.open) continue;
    const taken = busy.filter(item => item.date === date);
    const earliest = offset === 0 ? clock.minutes + lead : 0;
    const ranges = [];
    for (const interval of rule.intervals) {
      const close = minutesOf(interval.end);
      let from = null, to = null;
      for (let at = Math.ceil(Math.max(minutesOf(interval.start), earliest) / slot) * slot; at + slot <= close; at += slot) {
        const free = !taken.some(item => item.start < at + slot && at < item.end);
        if (free) { if (from === null) from = at; to = at + slot; }
        else if (from !== null) { ranges.push([from, to]); from = null; }
      }
      if (from !== null) ranges.push([from, to]);
    }
    if (ranges.length) result.push({ date, ranges: ranges.map(([start, end]) => ({ start: clockLabel(start), end: clockLabel(end) })) });
  }
  return result;
}

// O horário proposto cabe inteiro numa faixa livre?
export function isFree(availability, date, time) {
  const day = availability?.days?.find(item => item.date === date);
  const at = minutesOf(time);
  return Boolean(day?.ranges.some(range => minutesOf(range.start) <= at && at + (availability.slot ?? SLOT_MINUTES) <= minutesOf(range.end)));
}
