// Qualidade da conexão por loja: histórico de latência, quedas e uso do retransmissor (relé) de cada máquina.
//
// - Latência e relé vêm do app 1.13+ (a cada 15 minutos, junto com CPU e memória): latência até o servidor retransmissor mais
//   próximo, se o UDP passa (sem UDP, tudo vai pelo relé da VPS), se o NAT é "difícil" e quantas conexões ativas estão diretas ou
//   pelo relé. AUTODECLARADO: só exibição.
// - Quedas vêm do próprio painel (os períodos online que ele lê do Headscale a cada minuto), como em Disponibilidade.

import { sqlTime, isoTime } from './sessions-log.js';
import { machineAvailability } from './availability.js';

export const QUALITY_KEEP_DAYS = 31;
export const QUALITY_DAYS = [1, 7, 30];
const MIN_GAP_MS = 10 * 60e3;          // no máximo uma amostra a cada 10 minutos por máquina
const MAX_MS = 60000;
const MAX_POINTS = 300;                // pontos por máquina no gráfico (agrupa quando há mais)

const int = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : null);

/** Só o que interessa da qualidade informada pelo app. null se não vier nada útil. */
export function cleanNet(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.udp !== 'boolean') return null;
  return {
    derpMs: int(raw.derpMs, MAX_MS), udp: raw.udp, hardNat: raw.hardNat === true,
    direct: int(raw.direct, 1000) ?? 0, relay: int(raw.relay, 1000) ?? 0,
  };
}

/** A amostra está "pelo relé" quando não há UDP (nada direto é possível) ou quando nenhuma conexão ativa ficou direta. */
export const viaRelay = (s) => !s.udp || (s.relay > 0 && s.direct === 0);

/** Grava uma amostra (o chamador já conferiu que o IP é de uma máquina da VPN). */
export function recordSample(db, ip, net, t) {
  const last = db.prepare('SELECT at FROM conn_samples WHERE ip = ? ORDER BY at DESC LIMIT 1').get(String(ip));
  if (last && t - Date.parse(isoTime(last.at)) < MIN_GAP_MS) return false;
  db.prepare('INSERT INTO conn_samples (ip, at, derp_ms, udp, hard_nat, direct_peers, relay_peers) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(String(ip), sqlTime(t), net.derpMs, net.udp ? 1 : 0, net.hardNat ? 1 : 0, net.direct, net.relay);
  db.prepare('DELETE FROM conn_samples WHERE at < ?').run(sqlTime(t - QUALITY_KEEP_DAYS * 86400e3));
  return true;
}

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null);

/** Junta amostras demais em grupos (média da latência; relé se a maioria foi pelo relé). */
function downsample(points) {
  if (points.length <= MAX_POINTS) return points;
  const size = Math.ceil(points.length / MAX_POINTS);
  const out = [];
  for (let i = 0; i < points.length; i += size) {
    const g = points.slice(i, i + size);
    const ms = g.filter((p) => p.ms !== null).map((p) => p.ms);
    out.push({ at: g[0].at, ms: ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null, relay: g.filter((p) => p.relay).length * 2 > g.length });
  }
  return out;
}

/**
 * Relatório de uma rede nos últimos `days` dias: por máquina, as amostras (para o gráfico), latência média, típica (mediana) e pior
 * (95%), quanto do tempo ficou pelo relé, as quedas e o tempo offline. Máquinas sem app 1.13 aparecem só com as quedas.
 */
export function qualityReport(db, { network, nodes, days = 7, nowMs = Date.now() }) {
  const d = QUALITY_DAYS.includes(Number(days)) ? Number(days) : 7;
  const from = nowMs - d * 86400e3;
  const mine = nodes.filter((x) => x.user?.name === network.name);
  const sessions = db.prepare('SELECT node_id, started_at, ended_at FROM node_sessions WHERE started_at < ? AND (ended_at IS NULL OR ended_at > ?)')
    .all(sqlTime(nowMs), sqlTime(from));
  const first = db.prepare('SELECT MIN(started_at) AS m FROM node_sessions').get()?.m;
  const historyStart = first ? Date.parse(isoTime(first)) : nowMs;
  const machines = mine.map((x) => {
    const ip = (x.ipAddresses || []).find((a) => a.includes('.')) || '';
    const rows = ip ? db.prepare('SELECT * FROM conn_samples WHERE ip = ? AND at >= ? ORDER BY at').all(ip, sqlTime(from)) : [];
    const samples = rows.map((r) => ({ at: isoTime(r.at), ms: r.derp_ms, udp: !!r.udp, hardNat: !!r.hard_nat, direct: r.direct_peers, relay: r.relay_peers }));
    const lat = samples.filter((s) => s.ms !== null).map((s) => s.ms).sort((a, b) => a - b);
    const created = Date.parse(x.createdAt || '');
    const av = machineAvailability(
      sessions.filter((s) => s.node_id === String(x.id)).map((s) => ({ start: Date.parse(isoTime(s.started_at)), end: s.ended_at ? Date.parse(isoTime(s.ended_at)) : null })),
      { from, to: nowMs, measureFrom: Math.max(historyStart, Number.isNaN(created) ? from : created), nowMs },
    );
    const last = samples.at(-1) || null;
    return {
      id: String(x.id), name: x.givenName || x.name, online: !!x.online,
      samples: downsample(samples.map((s) => ({ at: s.at, ms: s.ms, relay: viaRelay(s) }))),
      count: samples.length,
      avgMs: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : null,
      medianMs: percentile(lat, 0.5),
      p95Ms: percentile(lat, 0.95),
      relayPct: samples.length ? Math.round((samples.filter(viaRelay).length / samples.length) * 100) : null,
      udp: last ? last.udp : null,
      hardNat: last ? last.hardNat : null,
      drops: av.drops,
      offlineMs: av.pct === null ? null : av.offline,
      pct: av.pct,
    };
  }).sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
  return { days: d, from: new Date(from).toISOString(), to: new Date(nowMs).toISOString(), network: { id: network.id, displayName: network.displayName }, machines };
}
