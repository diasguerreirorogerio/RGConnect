// CPU, memória e tempo ligado das máquinas (o app 1.7.0 informa a cada 5 minutos). Autodeclarado: só exibição, nunca decide
// acesso. Só aparece na tela enquanto é recente (15 minutos); máquina desligada ou app antigo simplesmente não mostra.

import { sqlTime, isoTime } from './sessions-log.js';
import { cleanNet, recordSample } from './conn-quality.js';

export const METRICS_FRESH_MS = 15 * 60e3;
const METRICS_MAX_AGE_MS = 7 * 86400e3;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const MAX_UPTIME_S = 10 * 365 * 86400;

const int = (v, max) => {
  if (typeof v !== 'number' && typeof v !== 'string') return null;
  if (typeof v === 'string' && !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= max ? n : null;
};

/** Só os três números, dentro dos limites. null se não sobrar nenhum. */
export function cleanMetrics(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = { cpu: int(raw.cpu, 100), mem: int(raw.mem, 100), uptimeS: int(raw.uptime, MAX_UPTIME_S) };
  return m.cpu === null && m.mem === null && m.uptimeS === null ? null : m;
}

export function createMetrics({ db, hs, now = () => Date.now() }) {
  async function record(ip, raw) {
    const m = cleanMetrics(raw);
    if (!m || !IPV4_RE.test(String(ip || ''))) return false;
    const nodes = await hs.listNodes();
    if (!nodes.some((x) => (x.ipAddresses || []).includes(String(ip)))) return false;
    // qualidade da conexão (app 1.13+), a cada 15 minutos
    const net = cleanNet(raw.net);
    if (net) recordSample(db, ip, net, now());
    db.prepare(`INSERT INTO app_metrics (ip, cpu, mem, uptime_s, reported_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET cpu = excluded.cpu, mem = excluded.mem, uptime_s = excluded.uptime_s, reported_at = excluded.reported_at`)
      .run(String(ip), m.cpu, m.mem, m.uptimeS, sqlTime(now()));
    db.prepare('DELETE FROM app_metrics WHERE reported_at < ?').run(sqlTime(now() - METRICS_MAX_AGE_MS));
    return true;
  }

  /** Últimos números da máquina, se forem recentes. */
  function forIp(ip) {
    if (!ip) return null;
    const r = db.prepare('SELECT cpu, mem, uptime_s, reported_at FROM app_metrics WHERE ip = ? AND reported_at >= ?')
      .get(String(ip), sqlTime(now() - METRICS_FRESH_MS));
    return r ? { cpu: r.cpu, mem: r.mem, uptimeS: r.uptime_s, reportedAt: isoTime(r.reported_at) } : null;
  }

  return { record, forIp };
}
