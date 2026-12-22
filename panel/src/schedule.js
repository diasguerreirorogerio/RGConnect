// Horário de acesso por rede: fora do horário marcado, ninguém alcança a loja (nem a rede de suporte, nem as redes ligadas,
// nem a rede local dela). Dentro da loja as máquinas continuam se enxergando.
//
// Regras (escolhidas pelo dono do painel):
//  - Só um administrador marca, por rede: dias da semana e um horário de Brasília. Vem sem restrição.
//  - A rede de suporte não tem horário (ela é quem acessa).
//  - Um administrador pode abrir fora do horário por 1 a 24 horas; isso vai para o registro e para o Telegram e o WhatsApp.
//  - Quem decide é a política do Headscale (policy.js), refeita a cada minuto quando a situação de alguma rede muda.

export const TZ = 'America/Sao_Paulo';
export const DAY_NAMES = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
export const OPEN_DEFAULT_HOURS = 4;
export const OPEN_MAX_HOURS = 24;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class ScheduleError extends Error {}

const toMin = (s) => { const m = TIME_RE.exec(String(s ?? '').trim()); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

/**
 * Confere o horário digitado no painel e devolve o texto guardado no banco ('' = sem restrição).
 * Entrada: null/'' (sem restrição) ou { days: [0..6] (0 = domingo), start: 'HH:MM', end: 'HH:MM' }.
 * start igual a end = o dia inteiro nos dias marcados; start depois de end = passa da meia-noite (o dia é o do começo).
 */
export function normalizeSchedule(input) {
  if (input === null || input === undefined || input === '' || input === false) return '';
  if (typeof input !== 'object') throw new ScheduleError('Horário inválido.');
  const days = [...new Set((Array.isArray(input.days) ? input.days : []).map(Number))].sort((a, b) => a - b);
  if (!days.length) throw new ScheduleError('Marque pelo menos um dia da semana.');
  if (days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new ScheduleError('Dia da semana inválido.');
  const start = toMin(input.start);
  const end = toMin(input.end);
  if (start === null || end === null) throw new ScheduleError('Use horas no formato 08:00.');
  const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return JSON.stringify({ days, start: hhmm(start), end: hhmm(end) });
}

/** Horário guardado no banco, ou null (sem restrição ou texto estragado, que não pode trancar ninguém). */
export function parseSchedule(text) {
  if (!text) return null;
  try { const s = JSON.parse(text); return normalizeSchedule(s) ? s : null; } catch { return null; }
}

const fmt = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const WEEK = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Dia da semana (0 = domingo) e minuto do dia em Brasília. */
export function localParts(ms) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: WEEK[p.weekday], minutes: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

/** Está dentro do horário marcado? */
export function withinSchedule(sched, ms) {
  if (!sched) return true;
  const { day, minutes } = localParts(ms);
  const start = toMin(sched.start);
  const end = toMin(sched.end);
  const has = (d) => sched.days.includes(d);
  if (start === end) return has(day);
  if (start < end) return has(day) && minutes >= start && minutes < end;
  return (has(day) && minutes >= start) || (has((day + 6) % 7) && minutes < end);
}

/** Texto curto para a tela: "seg a sex, 08:00 às 18:00". */
export function describeSchedule(sched) {
  if (!sched) return '';
  const d = sched.days;
  let dias;
  const seguidos = d.length > 2 && d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  if (d.length === 7) dias = 'todos os dias';
  else if (seguidos) dias = `${DAY_NAMES[d[0]]} a ${DAY_NAMES[d.at(-1)]}`;
  else dias = d.map((x) => DAY_NAMES[x]).join(', ');
  return sched.start === sched.end ? `${dias}, o dia inteiro` : `${dias}, ${sched.start} às ${sched.end}`;
}

/**
 * Situação de uma rede agora: { restricted, open, override } — override = aberta fora do horário por um administrador.
 * openUntilMs vem do banco (null = sem exceção).
 */
export function accessState(network, ms, openUntilMs = null) {
  const sched = network && !network.is_support ? parseSchedule(network.access_schedule) : null;
  if (!sched) return { restricted: false, open: true, override: false };
  const inside = withinSchedule(sched, ms);
  const override = !inside && openUntilMs !== null && openUntilMs > ms;
  return { restricted: true, open: inside || override, override };
}
