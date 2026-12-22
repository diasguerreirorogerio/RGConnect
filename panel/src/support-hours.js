// Horas de suporte por cliente, para cobrança.
//
// Duas fontes:
//  - Automática: conexões que partiram de uma máquina da rede de suporte para uma loja (informadas pelo app do PC de suporte, a
//    mesma lista da tela Sessões). É AUTODECLARADA: serve para o relatório, nunca decide acesso. As conexões da mesma máquina de
//    suporte para a mesma loja que se sobrepõem ou ficam a menos de 5 minutos uma da outra viram um atendimento só (uma sessão de
//    Área de Trabalho Remota costuma aparecer em pedaços). O motivo é o do acesso aberto pelo painel para aquela máquina da loja
//    mais perto do início (de 15 minutos antes até o fim).
//  - Lançamento manual: atendimento por telefone, visita, tela pelo navegador (o Guacamole roda no VPS e não aparece nas
//    conexões do app) ou qualquer correção. Equipe lança; quem lançou ou um administrador apaga.
//
// Cliente = grupo de lojas (veja groups.js). Cada grupo pode ter um valor por hora (só o administrador vê e muda): o relatório
// mostra o total de horas e o valor. Lojas sem grupo aparecem sozinhas, só com as horas. Mês no horário de Brasília.

import { monthRange } from './availability.js';
import { sqlTime, isoTime } from './sessions-log.js';

export const MERGE_GAP_MS = 5 * 60e3;
const REASON_BEFORE_MS = 15 * 60e3;
export const ENTRY_MAX_MINUTES = 24 * 60;
export const ENTRY_TEXT_MAX = 200;
export const RATE_MAX_CENTS = 100000000;   // R$ 1.000.000,00 por hora: só um teto contra erro de digitação
const KEEP_DAYS = 400;

export class HoursError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const clean = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Valor por hora digitado ("150", "150,50", "1.200,00", "") em centavos; '' ou 0 = sem valor. */
export function parseRate(raw) {
  const s = String(raw ?? '').trim().replace(/^R\$\s*/i, '');
  if (!s) return 0;
  const norm = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s;
  if (!/^\d+(\.\d{1,2})?$/.test(norm)) throw new HoursError('Valor por hora inválido: use, por exemplo, 150 ou 150,50.');
  const cents = Math.round(Number(norm) * 100);
  if (cents > RATE_MAX_CENTS) throw new HoursError('Valor por hora alto demais.');
  return cents;
}

/** Junta intervalos [início, fim] (ms) que se sobrepõem ou estão a menos de `gap` um do outro. Devolve grupos com os itens de cada um. */
export function mergeIntervals(items, gap = MERGE_GAP_MS) {
  const sorted = [...items].sort((a, b) => a.start - b.start);
  const out = [];
  for (const it of sorted) {
    const last = out[out.length - 1];
    if (last && it.start <= last.end + gap) {
      last.end = Math.max(last.end, it.end);
      last.parts.push(it);
    } else out.push({ start: it.start, end: it.end, parts: [it] });
  }
  return out;
}

export function createSupportHours(db, { groups, now = () => Date.now() }) {
  const supportNets = () => db.prepare('SELECT name FROM networks WHERE is_support = 1').all().map((r) => r.name);

  /** Atendimentos automáticos de um mês: [{ network, start, end, minutes, machine, from, reason }]. */
  function automatic(from, to) {
    const sup = supportNets();
    if (!sup.length) return [];
    const marks = sup.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM peer_sessions WHERE src_network IN (${marks}) AND dst_network NOT IN (${marks})
      AND ended_at > ? AND started_at < ? ORDER BY started_at`).all(...sup, ...sup, sqlTime(from), sqlTime(to));
    // por máquina de suporte e loja
    const byKey = new Map();
    for (const r of rows) {
      const start = Math.max(Date.parse(isoTime(r.started_at)), from);
      const end = Math.min(Date.parse(isoTime(r.ended_at)), to);
      if (end <= start) continue;
      const k = `${r.src_ip}|${r.dst_network}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push({ start, end, src: r.src_name || r.src_ip, dst: r.dst_name || r.dst_ip, network: r.dst_network });
    }
    const reasons = db.prepare('SELECT * FROM access_reasons WHERE at >= ? AND at < ? ORDER BY at')
      .all(sqlTime(from - REASON_BEFORE_MS), sqlTime(to));
    const out = [];
    for (const list of byKey.values()) {
      for (const m of mergeIntervals(list)) {
        const machines = [...new Set(m.parts.map((p) => p.dst))];
        const net = m.parts[0].network;
        // motivo: acesso aberto pelo painel para uma dessas máquinas da loja, mais perto do início
        const cand = reasons.filter((r) => r.network === net && machines.includes(r.node_name)
          && Date.parse(isoTime(r.at)) >= m.start - REASON_BEFORE_MS && Date.parse(isoTime(r.at)) <= m.end);
        cand.sort((a, b) => Math.abs(Date.parse(isoTime(a.at)) - m.start) - Math.abs(Date.parse(isoTime(b.at)) - m.start));
        out.push({
          kind: 'auto', network: net, start: m.start, end: m.end, minutes: Math.round((m.end - m.start) / 60e3),
          from: m.parts[0].src, machines, reason: cand[0]?.reason || '', by: cand[0]?.actor || '',
        });
      }
    }
    return out.sort((a, b) => a.start - b.start);
  }

  function manual(from, to) {
    return db.prepare('SELECT * FROM support_entries WHERE at >= ? AND at < ? ORDER BY at, id').all(sqlTime(from), sqlTime(to)).map((r) => ({
      kind: 'manual', id: r.id, network: r.network, start: Date.parse(isoTime(r.at)), end: null, minutes: r.minutes,
      reason: r.description, by: r.created_by, from: '', machines: [],
    }));
  }

  /**
   * Relatório do mês. `showValues`: administrador vê valor por hora e total em reais. `groupId`: só um cliente.
   * Devolve { month, from, to, complete, clients: [{ id|null, name, rateCents?, minutes, valueCents?, stores: [{ network, displayName, minutes, entries }] }] }.
   */
  function report({ month, showValues = false, groupId = null }) {
    const t = now();
    const { from, to, complete } = monthRange(month, t);
    db.prepare('DELETE FROM support_entries WHERE at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
    const nets = new Map(db.prepare('SELECT id, name, display_name, is_support FROM networks').all().map((n) => [n.name, n]));
    const entries = [...automatic(from, to), ...manual(from, to)].filter((e) => nets.has(e.network) && !nets.get(e.network).is_support);
    const byNet = new Map();
    for (const e of entries) {
      if (!byNet.has(e.network)) byNet.set(e.network, []);
      byNet.get(e.network).push(e);
    }
    const store = (name) => {
      const list = (byNet.get(name) || []).sort((a, b) => a.start - b.start).map((e) => ({
        kind: e.kind, id: e.id ?? null, at: new Date(e.start).toISOString(), end: e.end ? new Date(e.end).toISOString() : null,
        minutes: e.minutes, from: e.from, machines: e.machines, reason: e.reason, by: e.by,
      }));
      return { network: name, displayName: nets.get(name)?.display_name || name, minutes: list.reduce((s, e) => s + e.minutes, 0), entries: list };
    };
    const rateOf = (gid) => db.prepare('SELECT hourly_rate_cents FROM network_groups WHERE id = ?').get(gid)?.hourly_rate_cents || 0;
    const clients = [];
    const inGroup = new Set();
    for (const g of groups.list()) {
      if (groupId && g.id !== Number(groupId)) continue;
      const stores = g.networkNames.map(store);
      g.networkNames.forEach((n) => inGroup.add(n));
      const minutes = stores.reduce((s, x) => s + x.minutes, 0);
      const c = { id: g.id, name: g.name, minutes, stores };
      if (showValues) { c.rateCents = rateOf(g.id); c.valueCents = Math.round((minutes / 60) * c.rateCents); }
      clients.push(c);
    }
    if (!groupId) {
      // lojas sem grupo, com atendimento no mês
      for (const name of [...byNet.keys()].filter((n) => !inGroup.has(n)).sort()) {
        const st = store(name);
        clients.push({ id: null, name: st.displayName, minutes: st.minutes, stores: [st] });
      }
    }
    return { month, from: new Date(from).toISOString(), to: new Date(to).toISOString(), complete, clients };
  }

  /** Lançamento manual. `day` AAAA-MM-DD (Brasília), `minutes` 1 a 1440. */
  function addEntry({ network, day, minutes, description, actor }) {
    const net = db.prepare('SELECT name, is_support FROM networks WHERE name = ?').get(String(network || ''));
    if (!net || net.is_support) throw new HoursError('Loja não encontrada.', 404);
    const m = DAY_RE.exec(String(day || ''));
    if (!m) throw new HoursError('Data inválida: use AAAA-MM-DD.');
    const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12 + 3);   // meio-dia em Brasília
    if (Number.isNaN(at) || new Date(at - 3 * 3600e3).toISOString().slice(0, 10) !== day) throw new HoursError('Data inválida.');
    if (at > now() + 86400e3) throw new HoursError('A data não pode ser no futuro.');
    const min = Number(minutes);
    if (!Number.isInteger(min) || min < 1 || min > ENTRY_MAX_MINUTES) throw new HoursError(`Informe de 1 a ${ENTRY_MAX_MINUTES} minutos.`);
    const text = clean(description);
    if (text.length < 3) throw new HoursError('Descreva o atendimento (pelo menos 3 letras).');
    if (text.length > ENTRY_TEXT_MAX) throw new HoursError(`Descrição com no máximo ${ENTRY_TEXT_MAX} caracteres.`);
    const r = db.prepare('INSERT INTO support_entries (network, at, minutes, description, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(net.name, sqlTime(at), min, text, String(actor || ''));
    return { id: Number(r.lastInsertRowid), network: net.name, day, minutes: min, description: text };
  }

  function removeEntry(id, { actor, isAdmin }) {
    const r = db.prepare('SELECT * FROM support_entries WHERE id = ?').get(Number(id));
    if (!r) throw new HoursError('Lançamento não encontrado.', 404);
    if (!isAdmin && r.created_by !== actor) throw new HoursError('Só quem lançou ou um administrador apaga.', 403);
    db.prepare('DELETE FROM support_entries WHERE id = ?').run(r.id);
    return { id: r.id, network: r.network, minutes: r.minutes };
  }

  function setRate(groupId, raw) {
    groups.get(groupId);   // lança se o grupo não existe
    const cents = parseRate(raw);
    db.prepare('UPDATE network_groups SET hourly_rate_cents = ? WHERE id = ?').run(cents, Number(groupId));
    return cents;
  }

  return { report, addEntry, removeEntry, setRate };
}

const hm = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
const money = (c) => (c / 100).toFixed(2).replace('.', ',');
const csvCell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;          // planilha não executa fórmula vinda de texto
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** CSV (separado por ponto e vírgula, como o Excel em português abre) com uma linha por atendimento. */
export function supportHoursCsv(r, { showValues = false } = {}) {
  const brt = (iso) => new Date(Date.parse(iso) - 3 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  const head = ['Cliente', 'Loja', 'Data (Brasília)', 'Minutos', 'Horas', 'Origem', 'Máquinas', 'Motivo', 'Quem'];
  const lines = [head];
  for (const c of r.clients) {
    for (const st of c.stores) {
      for (const e of st.entries) {
        lines.push([c.name, st.displayName, brt(e.at), e.minutes, hm(e.minutes), e.kind === 'auto' ? `conexão de ${e.from}` : 'lançamento manual',
          e.machines.join(', '), e.reason, e.by]);
      }
    }
    const total = [c.name, 'TOTAL', '', c.minutes, hm(c.minutes), '', '', '', ''];
    if (showValues && c.rateCents) total[7] = `R$ ${money(c.rateCents)}/h = R$ ${money(c.valueCents)}`;
    lines.push(total);
  }
  return `\ufeff${lines.map((l) => l.map(csvCell).join(';')).join('\r\n')}\r\n`;
}
