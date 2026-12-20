// Teste de velocidade da internet da loja, de madrugada.
//
// Rede com "Testar a velocidade da internet de madrugada" ligado: uma vez por dia, entre 2h e 5h (Brasília, num minuto fixo por
// loja, para não testarem todas juntas), o painel pede a UMA máquina da loja com o app 1.14+ que meça download e upload. O app
// baixa e envia alguns MB de um servidor público de teste (Cloudflare) e manda o resultado. Se o download cair para menos da metade
// do normal da loja (mediana dos últimos 7 testes, com pelo menos 3), sai um aviso. Autodeclarado: só exibe e avisa.

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { alertsSilent } from './alert-pause.js';

const BRT_OFFSET_MS = 3 * 3600e3;
const WINDOW_START_MIN = 2 * 60;       // 02:00
const WINDOW_MINUTES = 150;            // a loja começa entre 02:00 e 04:30; o teste vale até 05:00
const WINDOW_END_MIN = 5 * 60;
const SEEN_MS = 5 * 60e3;              // máquina que consultou o painel nos últimos 5 minutos
const ASSIGN_MS = 30 * 60e3;           // a máquina escolhida tem 30 minutos para mandar o resultado
const KEEP_DAYS = 90;
export const SLOW_RATIO = 0.5;
export const MIN_HISTORY = 3;
export const MIN_APP = '1.14.0';
const IPV4_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

const verNum = (v) => String(v || '').split('.').map((x) => Number(x) || 0).reduce((acc, n) => acc * 1000 + n, 0);
const ipKey = (ip) => ip.split('.').map((n) => n.padStart(3, '0')).join('.');
const mbps = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 100000 ? Math.round(n * 10) / 10 : null; };
const fmt = (n) => n.toLocaleString('pt-BR', { maximumFractionDigits: 1 });

/** Minuto do dia (Brasília) em que esta loja testa: fixo por loja, entre 02:00 e 04:30. */
export function startMinute(networkName) {
  let h = 0;
  for (const c of String(networkName)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return WINDOW_START_MIN + (h % WINDOW_MINUTES);
}

/** Dia (AAAA-MM-DD) e minuto do dia no horário de Brasília. */
function brt(t) {
  const d = new Date(t - BRT_OFFSET_MS);
  return { day: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() };
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

export class SpeedError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function createSpeedTests({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const seen = new Map();        // ip -> { at, network }
  const assigned = new Map();    // rede -> { ip, at }
  const forced = new Map();      // rede -> pedido "testar agora" (instante)

  async function machine(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return null;
    const nodes = await hs.listNodes();
    const node = nodes.find((x) => x.online && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const net = db.prepare('SELECT id, name, display_name, notify_offline, alerts_paused_until, speed_test FROM networks WHERE name = ?').get(node.user?.name || '');
    return net ? { node, net, nodes } : null;
  }

  const appVersion = (ip) => db.prepare('SELECT version FROM app_versions WHERE ip = ?').get(String(ip))?.version || '';

  /** Quem testa a loja agora: a de menor IP entre as que consultaram há pouco, seguem online e têm o app 1.14+. */
  function testerOf(network, nodes, t) {
    const online = new Set(nodes.filter((x) => x.online).flatMap((x) => x.ipAddresses || []));
    return [...seen.entries()]
      .filter(([ip, s]) => s.network === network && t - s.at <= SEEN_MS && online.has(ip) && verNum(appVersion(ip)) >= verNum(MIN_APP))
      .map(([ip]) => ip).sort((a, b) => ipKey(a).localeCompare(ipKey(b)))[0] || null;
  }

  const testedToday = (network, day) => db.prepare('SELECT 1 FROM speed_tests WHERE network = ? AND day = ?').get(network, day);

  /** O app pergunta (a cada minuto, junto com o Wake-on-LAN): deve testar agora? */
  async function dueFor(ip) {
    const m = await machine(ip);
    if (!m) return false;
    const t = now();
    seen.set(String(ip), { at: t, network: m.net.name });
    if (seen.size > 5000) for (const [k, s] of seen) if (t - s.at > SEEN_MS) seen.delete(k);
    const force = forced.has(m.net.name) && t - forced.get(m.net.name) <= ASSIGN_MS;
    if (!m.net.speed_test && !force) return false;
    if (testerOf(m.net.name, m.nodes, t) !== String(ip)) return false;
    const a = assigned.get(m.net.name);
    if (a && t - a.at <= ASSIGN_MS) return false;            // já pediu e está esperando o resultado
    if (!force) {
      const { day, minute } = brt(t);
      if (minute < startMinute(m.net.name) || minute >= WINDOW_END_MIN || testedToday(m.net.name, day)) return false;
    }
    assigned.set(m.net.name, { ip: String(ip), at: t });
    forced.delete(m.net.name);
    return true;
  }

  /** "Testar agora" pelo painel: a máquina escolhida recebe o pedido na próxima consulta (até 1 minuto). */
  function requestNow(networkId) {
    const n = db.prepare('SELECT name, display_name FROM networks WHERE id = ?').get(Number(networkId));
    if (!n) throw new SpeedError('Rede não encontrada.', 404);
    forced.set(n.name, now());
    assigned.delete(n.name);
    return { name: n.name, displayName: n.display_name };
  }

  /** Resultado do app. Só vale da máquina a quem o painel pediu, dentro de 30 minutos. Devolve o teste gravado ou null. */
  async function report(ip, raw) {
    const m = await machine(ip);
    if (!m) return null;
    const t = now();
    const a = assigned.get(m.net.name);
    if (!a || a.ip !== String(ip) || t - a.at > ASSIGN_MS) return null;
    const down = mbps(raw?.down); const up = mbps(raw?.up);
    if (down === null) return null;
    assigned.delete(m.net.name);
    const history = db.prepare('SELECT down_mbps FROM speed_tests WHERE network = ? ORDER BY id DESC LIMIT 7').all(m.net.name).map((r) => r.down_mbps);
    db.prepare('INSERT INTO speed_tests (network, ip, node_name, day, at, down_mbps, up_mbps) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(m.net.name, String(ip), m.node.givenName || m.node.name, brt(t).day, sqlTime(t), down, up);
    db.prepare('DELETE FROM speed_tests WHERE at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
    const normal = history.length >= MIN_HISTORY ? median(history) : null;
    const slow = normal !== null && down < normal * SLOW_RATIO;
    if (slow && alerts?.enabled && !alertsSilent(m.net, t)) {
      const html = `🐢 A internet da loja <b>${escHtml(m.net.display_name)}</b> está lenta: <b>${fmt(down)} Mbps</b> de download no teste da madrugada`
        + ` (o normal é ${fmt(normal)} Mbps)${up !== null ? `, ${fmt(up)} Mbps de upload` : ''}. Medido em ${escHtml(m.node.givenName || m.node.name)}.`;
      try { await alerts.send(html, { kind: 'velocidade' }); } catch (e) { log.error(`Aviso de velocidade: ${e.message}`); }
    }
    return { down, up, normal, slow };
  }

  /** Testes de uma rede nos últimos `days` dias, do mais antigo para o mais novo. */
  function history(network, days, t = now()) {
    return db.prepare('SELECT * FROM speed_tests WHERE network = ? AND at >= ? ORDER BY id').all(network, sqlTime(t - days * 86400e3))
      .map((r) => ({ at: isoTime(r.at), name: r.node_name, down: r.down_mbps, up: r.up_mbps }));
  }

  return { dueFor, report, requestNow, history, testerOf };
}
