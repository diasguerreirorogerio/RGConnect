// Registro de sessões.
//  - Períodos online de cada máquina: o painel lê o Headscale uma vez por minuto (sempre, com ou sem Telegram) e grava quando
//    a máquina ficou online e quando saiu. É a fonte confiável: vem do servidor de controle.
//  - Conexões entre máquinas: o app Windows informa para quais máquinas houve tráfego, quando e por quanto tempo. É
//    AUTODECLARADO (qualquer um poderia mandar): serve só para exibir, nunca para decidir acesso.

const KEEP_DAYS = 180;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const MAX_REPORT = 50;
const MIN_SECONDS = 30;          // tráfego mais curto que isso é ruído (um ping, uma consulta de nome)
const MAX_AGE_MS = 7 * 86400e3;  // o app não guarda mais que alguns dias; mais velho que isso é recusado

/** Data no formato do SQLite (UTC, "AAAA-MM-DD HH:MM:SS"). */
export const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
/** Data do SQLite para ISO com Z (o navegador mostra no fuso de quem vê). */
export const isoTime = (s) => (s ? `${String(s).replace(' ', 'T')}Z` : null);

const validTime = (iso) => {
  const t = Date.parse(iso || '');
  return Number.isNaN(t) || new Date(t).getFullYear() < 2000 ? null : t;
};

export function createSessionTracker({ db, hs, now = () => Date.now(), log = console }) {
  let running = false;

  async function runTick() {
    const nodes = await hs.listNodes();
    const t = now();
    const open = new Map(db.prepare('SELECT id, node_id, started_at FROM node_sessions WHERE ended_at IS NULL').all()
      .map((r) => [r.node_id, r]));
    const ins = db.prepare('INSERT INTO node_sessions (node_id, node_name, network, ip, started_at) VALUES (?, ?, ?, ?, ?)');
    const close = db.prepare('UPDATE node_sessions SET ended_at = ? WHERE id = ?');
    // fim da sessão: o último contato que o Headscale conhece, se for confiável (entre o início e agora); senão, agora
    const endOf = (node, row) => {
      const start = Date.parse(isoTime(row.started_at));
      const seen = node ? validTime(node.lastSeen) : null;
      return sqlTime(seen !== null && seen >= start && seen <= t ? seen : t);
    };
    db.exec('BEGIN');
    try {
      for (const node of nodes) {
        const id = String(node.id);
        const row = open.get(id);
        open.delete(id);
        if (node.online && !row) {
          ins.run(id, node.givenName || node.name || '', node.user?.name || '',
            (node.ipAddresses || []).find((x) => x.includes('.')) || '', sqlTime(t));
        } else if (!node.online && row) {
          close.run(endOf(node, row), row.id);
        }
      }
      // máquina removida do Headscale com sessão aberta: encerra agora
      for (const row of open.values()) close.run(sqlTime(t), row.id);
      db.prepare('DELETE FROM node_sessions WHERE ended_at IS NOT NULL AND started_at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
      db.prepare('DELETE FROM peer_sessions WHERE started_at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  async function tick() {
    if (running) return;
    running = true;
    try { await runTick(); } finally { running = false; }
  }

  let timer = null;
  const safeTick = () => tick().catch((e) => log.error(`Registro de sessões: ${e.message}`));
  return {
    tick,
    start(intervalMs = 60000) {
      if (timer) return;
      timer = setInterval(safeTick, intervalMs);
      timer.unref();
      safeTick();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}

/**
 * Conexões informadas pelo app de uma máquina. Só grava se o IP de origem e o de destino são máquinas conhecidas e se as datas fazem
 * sentido. Devolve quantas foram gravadas (repetidas são ignoradas). Autodeclarado: só exibição.
 */
export async function recordPeerSessions(db, hs, { ip, sessions }, nowMs = Date.now()) {
  if (!IPV4_RE.test(String(ip || '')) || !Array.isArray(sessions)) return 0;
  const nodes = await hs.listNodes();
  const byIp = new Map();
  for (const n of nodes) for (const a of n.ipAddresses || []) if (a.includes('.')) byIp.set(a, n);
  const src = byIp.get(String(ip));
  if (!src) return 0;
  const ins = db.prepare(`INSERT OR IGNORE INTO peer_sessions (src_ip, src_name, src_network, dst_ip, dst_name, dst_network, started_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  let count = 0;
  for (const s of sessions.slice(0, MAX_REPORT)) {
    if (!s || typeof s !== 'object') continue;
    const dst = byIp.get(String(s.peer || ''));
    if (!dst || dst === src) continue;
    const start = Date.parse(String(s.start || ''));
    const end = Date.parse(String(s.end || ''));
    if (Number.isNaN(start) || Number.isNaN(end) || end < start) continue;
    if (end > nowMs + 5 * 60e3 || start < nowMs - MAX_AGE_MS || end - start < MIN_SECONDS * 1000) continue;
    const r = ins.run(String(ip), src.givenName || src.name || '', src.user?.name || '',
      String(s.peer), dst.givenName || dst.name || '', dst.user?.name || '', sqlTime(start), sqlTime(end));
    count += r.changes;
  }
  return count;
}

/**
 * Sessões dos últimos `days` dias. `networks`: nomes técnicos das redes que quem pede pode ver (null = todas). `node`: só uma máquina.
 * Conexões aparecem se a origem ou o destino está numa rede visível (um cliente vê quem entrou nas máquinas dele).
 */
export function listSessions(db, { days = 7, networks = null, node = null, nowMs = Date.now() } = {}) {
  const d = Math.min(Math.max(Math.floor(Number(days) || 7), 1), KEEP_DAYS);
  const since = sqlTime(nowMs - d * 86400e3);
  const netList = networks ? [...networks] : null;
  if (netList && !netList.length) return { days: d, online: [], connections: [] };
  const inNets = (col) => (netList ? ` AND ${col} IN (${netList.map(() => '?').join(',')})` : '');

  const onlineArgs = [since, since];
  let onlineSql = 'SELECT * FROM node_sessions WHERE (ended_at IS NULL OR ended_at >= ? OR started_at >= ?)';
  onlineSql += inNets('network');
  if (netList) onlineArgs.push(...netList);
  if (node) { onlineSql += ' AND node_id = ?'; onlineArgs.push(String(node)); }
  onlineSql += ' ORDER BY started_at DESC LIMIT 1000';
  const nowSql = sqlTime(nowMs);
  const online = db.prepare(onlineSql).all(...onlineArgs).map((r) => {
    const end = r.ended_at || nowSql;
    return {
      nodeId: r.node_id, name: r.node_name, network: r.network, ip: r.ip,
      startedAt: isoTime(r.started_at), endedAt: isoTime(r.ended_at), online: !r.ended_at,
      seconds: Math.max(0, Math.round((Date.parse(isoTime(end)) - Date.parse(isoTime(r.started_at))) / 1000)),
    };
  });

  let connSql = 'SELECT * FROM peer_sessions WHERE started_at >= ?';
  const connArgs = [since];
  if (netList) {
    const marks = netList.map(() => '?').join(',');
    connSql += ` AND (src_network IN (${marks}) OR dst_network IN (${marks}))`;
    connArgs.push(...netList, ...netList);
  }
  if (node) {
    // máquina escolhida: conexões que partiram dela ou chegaram nela (pelo IP que ela tem agora)
    const ips = db.prepare('SELECT DISTINCT ip FROM node_sessions WHERE node_id = ? AND ip != \'\'').all(String(node)).map((r) => r.ip);
    if (!ips.length) return { days: d, online, connections: [] };
    const marks = ips.map(() => '?').join(',');
    connSql += ` AND (src_ip IN (${marks}) OR dst_ip IN (${marks}))`;
    connArgs.push(...ips, ...ips);
  }
  connSql += ' ORDER BY started_at DESC LIMIT 1000';
  const connections = db.prepare(connSql).all(...connArgs).map((r) => ({
    from: { ip: r.src_ip, name: r.src_name, network: r.src_network },
    to: { ip: r.dst_ip, name: r.dst_name, network: r.dst_network },
    startedAt: isoTime(r.started_at), endedAt: isoTime(r.ended_at),
    seconds: Math.round((Date.parse(isoTime(r.ended_at)) - Date.parse(isoTime(r.started_at))) / 1000),
    selfReported: true,
  }));
  return { days: d, online, connections };
}
