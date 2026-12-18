// Disponibilidade por loja: quanto do período cada máquina ficou online, quantas vezes caiu e o maior tempo seguido offline.
//
// A fonte são os períodos online que o painel grava a cada minuto (node_sessions), lidos do Headscale: não é autodeclarado.
// O período é um mês no horário de Brasília. Quando a máquina entrou na rede depois do início do mês, ou o histórico do painel
// começa depois (painel instalado ou atualizado no meio do mês), a conta vale só a partir daí ("medido desde").

import { sqlTime, isoTime } from './sessions-log.js';
import { csvCell } from './audit-search.js';

export const FUSO = 'America/Sao_Paulo';
export const KEEP_MONTHS = 6;                       // o registro de sessões guarda 180 dias
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function localParts(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute) };
}
function fromLocal(y, mo, d, h = 0, mi = 0) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = localParts(guess);
  return guess - (Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - guess);
}

/** "AAAA-MM" de agora, no horário de Brasília. */
export function currentMonth(nowMs) {
  const p = localParts(nowMs);
  return `${p.y}-${String(p.mo).padStart(2, '0')}`;
}

/** Os últimos meses que o histórico ainda cobre, do mais recente para o mais antigo. */
export function monthOptions(nowMs) {
  const p = localParts(nowMs);
  return Array.from({ length: KEEP_MONTHS + 1 }, (_, i) => {
    const d = new Date(Date.UTC(p.y, p.mo - 1 - i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

/** Início e fim do mês (ms). O fim nunca passa de agora. Lança erro para mês inválido ou no futuro. */
export function monthRange(month, nowMs) {
  const m = MONTH_RE.exec(String(month || ''));
  if (!m) throw Object.assign(new Error('Mês inválido: use AAAA-MM.'), { status: 400 });
  const y = Number(m[1]); const mo = Number(m[2]);
  const from = fromLocal(y, mo, 1);
  const end = mo === 12 ? fromLocal(y + 1, 1, 1) : fromLocal(y, mo + 1, 1);
  if (from > nowMs) throw Object.assign(new Error('Esse mês ainda não começou.'), { status: 400 });
  return { from, to: Math.min(end, nowMs), complete: end <= nowMs };
}

/**
 * Conta a disponibilidade de cada máquina no intervalo.
 * sessions: [{ start, end|null }] em ms (end null = online agora); measureFrom: início real da medição (ms).
 */
export function machineAvailability(sessions, { from, to, measureFrom, nowMs }) {
  const start = Math.max(from, measureFrom ?? from);
  if (start >= to) return { measured: 0, online: 0, offline: 0, pct: null, drops: 0, longestOffline: 0, measuredFrom: start };
  const ivs = sessions
    .map((s) => [Math.max(s.start, start), Math.min(s.end ?? nowMs, to)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const iv of ivs) {
    const last = merged.at(-1);
    if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1]);
    else merged.push([...iv]);
  }
  const online = merged.reduce((acc, [a, b]) => acc + (b - a), 0);
  let longest = 0; let cursor = start;
  for (const [a, b] of merged) { longest = Math.max(longest, a - cursor); cursor = b; }
  longest = Math.max(longest, to - cursor);
  // queda = um período online que terminou dentro do intervalo (a máquina saiu da VPN)
  const drops = sessions.filter((s) => s.end !== null && s.end > start && s.end <= to && s.end < nowMs).length;
  const measured = to - start;
  return { measured, online, offline: measured - online, pct: Math.round((online / measured) * 1000) / 10, drops, longestOffline: longest, measuredFrom: start };
}

/**
 * Disponibilidade de todas as máquinas atuais, agrupadas por rede.
 * networks: [{ id, name, displayName }] que quem pede pode ver; nodes: máquinas do Headscale.
 */
export function availabilityReport(db, { networks, nodes, month, nowMs = Date.now() }) {
  const { from, to, complete } = monthRange(month, nowMs);
  const first = db.prepare('SELECT MIN(started_at) AS m FROM node_sessions').get()?.m;
  const historyStart = first ? Date.parse(isoTime(first)) : null;
  const rows = db.prepare('SELECT node_id, started_at, ended_at FROM node_sessions WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)')
    .all(sqlTime(to), sqlTime(from));
  const byNode = new Map();
  for (const r of rows) {
    if (!byNode.has(r.node_id)) byNode.set(r.node_id, []);
    byNode.get(r.node_id).push({ start: Date.parse(isoTime(r.started_at)), end: r.ended_at ? Date.parse(isoTime(r.ended_at)) : null });
  }
  const out = [];
  for (const n of networks) {
    const machines = nodes.filter((x) => x.user?.name === n.name).map((x) => {
      const created = Date.parse(x.createdAt || '');
      const measureFrom = Math.max(historyStart ?? to, Number.isNaN(created) ? from : created);
      const a = machineAvailability(byNode.get(String(x.id)) || [], { from, to, measureFrom, nowMs });
      return {
        id: String(x.id), name: x.givenName || x.name, ip: (x.ipAddresses || []).find((ip) => ip.includes('.')) || '',
        online: !!x.online, ...a, measuredFrom: new Date(a.measuredFrom).toISOString(), partial: a.measuredFrom > from,
      };
    }).sort((a, b) => (a.pct ?? 101) - (b.pct ?? 101) || a.name.localeCompare(b.name));
    const measured = machines.filter((m) => m.pct !== null);
    out.push({
      id: n.id, name: n.name, displayName: n.displayName,
      pct: measured.length ? Math.round((measured.reduce((s, m) => s + m.online, 0) / measured.reduce((s, m) => s + m.measured, 0)) * 1000) / 10 : null,
      drops: machines.reduce((s, m) => s + m.drops, 0),
      machines,
    });
  }
  return {
    month, from: new Date(from).toISOString(), to: new Date(to).toISOString(), complete,
    historyStart: historyStart ? new Date(historyStart).toISOString() : null, networks: out,
  };
}

const horas = (ms) => (ms / 3600e3).toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: 1 });
const dataBr = (iso) => new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  .format(new Date(iso)).replace(',', '');

/** Planilha (CSV com ';' e BOM, como o registro de atividades), uma linha por máquina. */
export function availabilityCsv(report) {
  const lines = [['Rede', 'Máquina', 'IP', '% online', 'Horas online', 'Horas offline', 'Quedas', 'Maior tempo offline (h)', 'Medido desde (Brasília)'].join(';')];
  for (const n of report.networks) {
    for (const m of n.machines) {
      lines.push([n.displayName || n.name, m.name, m.ip, m.pct === null ? '' : m.pct.toLocaleString('pt-BR'), horas(m.online), horas(m.offline),
        m.drops, horas(m.longestOffline), m.pct === null ? 'sem medição' : dataBr(m.measuredFrom)].map(csvCell).join(';'));
    }
  }
  return `\ufeff${lines.join('\r\n')}\r\n`;
}
