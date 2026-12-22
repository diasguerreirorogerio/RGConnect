// Erros do Windows e do PDV pelo log de eventos (app 1.20+).
//
// A cada 15 minutos o app lê os logs Aplicativo e Sistema da máquina e manda só alguns tipos: programa que travou (Application Error
// 1000), que parou de responder (Application Hang 1002), erro do .NET (1026), desligamento inesperado (Kernel-Power 41, EventLog 6008),
// tela azul (BugCheck 1001) e erro de disco (disk 7/51/153, Ntfs 55). AUTODECLARADO: o painel só mostra e avisa.
//
// Avisos (redes com "Avisar", respeitando a pausa): desligamento inesperado, tela azul e disco sempre; programa travando só quando é
// um dos "programas do PDV" que o administrador cadastrou na rede (ex.: NCAPDV.exe), para não avisar a cada programa qualquer. O mesmo
// problema na mesma máquina avisa no máximo uma vez por hora. Guarda 90 dias.

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { alertsSilent } from './alert-pause.js';

export const EVENT_KINDS = {
  travou: 'programa travou',
  nao_responde: 'programa parou de responder',
  dotnet: 'erro do .NET num programa',
  desligou: 'desligou sem desligar direito',
  tela_azul: 'tela azul',
  disco: 'erro de disco',
};
const ALWAYS_ALERT = new Set(['desligou', 'tela_azul', 'disco']);
const APP_KINDS = new Set(['travou', 'nao_responde', 'dotnet']);
export const MAX_EVENTS = 50;
export const MAX_PDV_PROGRAMS = 20;
const ALERT_EVERY_MS = 3600e3;
const MAX_AGE_MS = 8 * 86400e3;
const KEEP_DAYS = 90;
const IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const PROGRAM_RE = /^[\p{L}\p{N} _.()+-]{1,80}$/u;

export class EventsError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const base = (name) => String(name || '').toLowerCase().replace(/\.exe$/, '');

/** Lista de programas do PDV de uma rede: texto separado por vírgula, ponto e vírgula ou linha. Devolve "A.exe, B.exe". */
export function parsePrograms(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,;\n]/);
  const out = [];
  for (const raw of list) {
    const s = clean(raw, 200);
    if (!s) continue;
    if (!PROGRAM_RE.test(s)) throw new EventsError(`Nome de programa inválido: "${s.slice(0, 40)}". Use o nome do arquivo, como NCAPDV.exe.`);
    if (!out.some((x) => base(x) === base(s))) out.push(s);
  }
  if (out.length > MAX_PDV_PROGRAMS) throw new EventsError(`No máximo ${MAX_PDV_PROGRAMS} programas por rede.`);
  return out.join(', ');
}

export function createWindowsEvents({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const lastAlert = new Map();   // node|kind|app -> instante do último aviso

  const programsOf = (network) => String(db.prepare('SELECT pdv_programs FROM networks WHERE name = ?').get(network)?.pdv_programs || '')
    .split(',').map((x) => base(x.trim())).filter(Boolean);

  /** Eventos que o app mandou. Devolve quantos eram novos. Responde igual para IP desconhecido (não revela nada). */
  async function record(ip, events) {
    if (!IP_RE.test(String(ip || '')) || !Array.isArray(events)) return 0;
    const node = (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return 0;
    const net = db.prepare('SELECT name, display_name, notify_offline, alerts_paused_until FROM networks WHERE name = ?').get(node.user?.name || '');
    if (!net) return 0;
    const t = now();
    const name = node.givenName || node.name || '';
    const ins = db.prepare(`INSERT OR IGNORE INTO windows_events (node_id, node_name, network, ip, at, kind, app, detail, reported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const fresh = [];
    for (const e of events.slice(0, MAX_EVENTS)) {
      if (!e || typeof e !== 'object' || !Object.hasOwn(EVENT_KINDS, e.kind)) continue;
      const at = Date.parse(String(e.at || ''));
      if (Number.isNaN(at) || at > t + 5 * 60e3 || at < t - MAX_AGE_MS) continue;
      const app = APP_KINDS.has(e.kind) ? clean(e.app, 80) : '';
      const detail = clean(e.detail, 200);
      const r = ins.run(String(node.id), name, net.name, String(ip), sqlTime(at), e.kind, app, detail, sqlTime(t));
      if (r.changes) fresh.push({ kind: e.kind, app, detail, at });
    }
    db.prepare('DELETE FROM windows_events WHERE at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
    if (fresh.length) await maybeAlert(node, net, name, fresh, t);
    return fresh.length;
  }

  async function maybeAlert(node, net, name, fresh, t) {
    if (!alerts?.enabled || alertsSilent(net, t)) return null;
    const pdv = programsOf(net.name);
    const lines = [];
    const seen = new Set();
    for (const e of fresh) {
      if (!ALWAYS_ALERT.has(e.kind) && !(APP_KINDS.has(e.kind) && pdv.includes(base(e.app)))) continue;
      const k = `${node.id}|${e.kind}|${base(e.app)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      if (t - (lastAlert.get(k) || 0) < ALERT_EVERY_MS) continue;
      lastAlert.set(k, t);
      lines.push(`${EVENT_KINDS[e.kind]}${e.app ? `: <b>${escHtml(e.app)}</b>` : ''}${e.detail ? ` (${escHtml(e.detail)})` : ''}`);
    }
    if (lastAlert.size > 5000) lastAlert.clear();
    if (!lines.length) return null;
    const html = `🧯 <b>${escHtml(name)}</b> (${escHtml(net.display_name)}): ${lines.join('; ')}. <i>Informado pelo app da máquina.</i>`;
    try { await alerts.send(html, { kind: 'erro_windows' }); } catch (e) { log.error(`Erros do Windows: ${e.message}`); }
    return html;
  }

  const dto = (r) => ({ at: isoTime(r.at), kind: r.kind, label: EVENT_KINDS[r.kind] || r.kind, app: r.app, detail: r.detail });

  /** Erros de uma máquina nos últimos `days` dias (mais novos primeiro). */
  function list(nodeId, { days = 30 } = {}) {
    const d = Math.min(Math.max(Math.floor(Number(days) || 30), 1), KEEP_DAYS);
    return db.prepare('SELECT * FROM windows_events WHERE node_id = ? AND at >= ? ORDER BY at DESC LIMIT 500')
      .all(String(nodeId), sqlTime(now() - d * 86400e3)).map(dto);
  }

  /** Quantos erros cada máquina da rede teve nas últimas 24 horas: { nodeId: { count, pdv } }. */
  function summary(network) {
    const pdv = programsOf(network);
    const out = {};
    for (const r of db.prepare('SELECT node_id, kind, app FROM windows_events WHERE network = ? AND at >= ?').all(network, sqlTime(now() - 86400e3))) {
      const s = out[r.node_id] || (out[r.node_id] = { count: 0, pdv: 0, serious: 0 });
      s.count += 1;
      if (APP_KINDS.has(r.kind) && pdv.includes(base(r.app))) s.pdv += 1;
      if (ALWAYS_ALERT.has(r.kind)) s.serious += 1;
    }
    return out;
  }

  function getPrograms(networkId) {
    const r = db.prepare('SELECT pdv_programs FROM networks WHERE id = ?').get(Number(networkId));
    if (!r) throw new EventsError('Rede não encontrada.', 404);
    return r.pdv_programs || '';
  }

  function setPrograms(networkId, input) {
    const r = db.prepare('SELECT id FROM networks WHERE id = ?').get(Number(networkId));
    if (!r) throw new EventsError('Rede não encontrada.', 404);
    const v = parsePrograms(input);
    db.prepare('UPDATE networks SET pdv_programs = ? WHERE id = ?').run(v, r.id);
    return v;
  }

  return { record, list, summary, getPrograms, setPrograms };
}
