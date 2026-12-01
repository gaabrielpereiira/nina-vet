// Regras da área Agente & IA sem React, para serem testadas isoladamente.
import type { AgentAvailability, AgentConfig, AgentSkill, ConfigProblem } from './api-client';

export const studioTabs = [
  { id: 'visao', label: 'Visão geral' }, { id: 'prompt', label: 'Prompt central' }, { id: 'skills', label: 'Skills' },
  { id: 'horarios', label: 'Horários' }, { id: 'comportamento', label: 'Comportamento' }, { id: 'ia', label: 'Modelo de IA' }, { id: 'simulador', label: 'Simulador' }, { id: 'versoes', label: 'Versões' },
] as const;
export type StudioTab = typeof studioTabs[number]['id'];
export const isStudioTab = (value: string | null): value is StudioTab => studioTabs.some(tab => tab.id === value);

// Em qual aba cada pendência aparece.
export function tabOf(field: string): StudioTab {
  if (field.startsWith('ai')) return 'ia';
  if (field.startsWith('prompt') || field.startsWith('identity.assistant') || field.startsWith('identity.company')) return 'prompt';
  if (field.startsWith('skills') || field.startsWith('actions')) return 'skills';
  if (field.startsWith('schedule')) return 'horarios';
  if (field.startsWith('behavior') || field.startsWith('identity')) return 'comportamento';
  return 'visao';
}
export const problemAt = (problems: ConfigProblem[], field: string) => problems.find(problem => problem.field === field)?.message ?? null;
export const problemsUnder = (problems: ConfigProblem[], prefix: string) => problems.filter(problem => problem.field === prefix || problem.field.startsWith(prefix + '.'));

const slug = (title: string) => title.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
// Identificador estável: não muda quando a skill é renomeada.
export function newSkillId(title: string, taken: Set<string>, random: () => number = Math.random) {
  const base = slug(title) || 'skill';
  for (let attempt = 0; attempt < 50; attempt++) {
    const id = `${base}-${Math.floor(random() * 0x10000).toString(16).padStart(4, '0')}`;
    if (!taken.has(id)) return id;
  }
  throw new Error('NO_SKILL_ID');
}
export const skillSuggestions: Pick<AgentSkill, 'title' | 'when'>[] = [
  { title: 'Vacinas', when: 'Quando o tutor perguntar sobre vacinas, reforços ou calendário de vacinação.' },
  { title: 'Castração', when: 'Quando perguntarem sobre castração, preparo, jejum ou pós-operatório da castração.' },
  { title: 'Banho e tosa', when: 'Quando o assunto for banho, tosa, higiene ou estética do animal.' },
  { title: 'Urgências', when: 'Quando o tutor descrever sinais de urgência ou perguntar sobre atendimento emergencial.' },
  { title: 'Exames', when: 'Quando perguntarem sobre exames, coleta, preparo ou prazo de resultado.' },
  { title: 'Localização e estacionamento', when: 'Quando perguntarem endereço, como chegar ou onde estacionar.' },
];
export function moveItem<T>(list: T[], from: number, to: number) {
  if (to < 0 || to >= list.length || from === to) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
// Para o campo datetime-local: a hora atual no relógio da clínica.
export function localInput(clock: { date: string; minutes: number }) {
  return `${clock.date}T${String(Math.floor(clock.minutes / 60)).padStart(2, '0')}:${String(clock.minutes % 60).padStart(2, '0')}`;
}
export type SimTurn = { from: 'tutor'; text: string } | { from: 'nina'; text: string; parts: string[]; meta: SimMeta };
export interface SimMeta { model?: string; agenda?: { text: string; ok: boolean } | null; skills: string[]; action: { title: string; details: [string, string][]; warnings: string[] } | null; schedule: string; open: boolean; note?: string; provider: boolean; elapsed?: number }
// O que vai para a IA: só o texto, até as últimas 20 mensagens, e uma resposta vazia (silêncio) não entra.
export function simulationMessages(turns: SimTurn[]) {
  return turns.filter(turn => turn.text.trim()).slice(-20).map(turn => ({ from: turn.from, text: turn.text }));
}
const detailLabels: Record<string, string> = { reason: 'Motivo', urgent: 'Urgente', pet_name: 'Animal', date: 'Data', time: 'Horário', service: 'Serviço', current: 'Consulta atual' };
export function actionDetails(details: Record<string, string | boolean>): [string, string][] {
  return Object.entries(details).map(([key, value]) => [detailLabels[key] ?? key,
    typeof value === 'boolean' ? (value ? 'Sim' : 'Não') : key === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value.slice(8, 10)}/${value.slice(5, 7)}/${value.slice(0, 4)}` : value]);
}
export const sameConfig = (a: AgentConfig | null | undefined, b: AgentConfig | null | undefined, stable: (value: unknown) => string) =>
  Boolean(a && b) && stable(a) === stable(b);

const toMinutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
// Quantos inícios de atendimento cabem nas faixas livres.
export function freeSlots(availability: AgentAvailability) {
  return availability.days.reduce((total, day) => total + day.ranges.reduce((sum, range) => sum + Math.floor((toMinutes(range.end) - toMinutes(range.start)) / availability.slot), 0), 0);
}
// O que a Nina viu da agenda, numa linha.
export function availabilityLabel(availability: AgentAvailability | null | undefined): { text: string; ok: boolean } | null {
  if (!availability) return null;
  if (availability.status === 'off') return { text: 'Agenda: VetSoft desligado', ok: false };
  if (availability.status !== 'ok') return { text: 'Agenda indisponível: ' + (availability.message ?? 'o VetSoft não respondeu.'), ok: false };
  const slots = freeSlots(availability);
  return slots ? { text: `Agenda do VetSoft: ${slots} ${slots === 1 ? 'horário livre' : 'horários livres'} em ${availability.days.length} ${availability.days.length === 1 ? 'dia' : 'dias'}`, ok: true }
    : { text: `Agenda do VetSoft: nenhum horário livre em ${availability.lookahead} dias`, ok: false };
}
