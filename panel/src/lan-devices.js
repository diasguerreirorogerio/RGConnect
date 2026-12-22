// Vigiar aparelhos da rede local de uma loja (impressora fiscal, servidor do ERP, câmeras).
//
// Só administrador cadastra, por rede: nome, endereço da rede local (10.x, 172.16 a 172.31, 192.168.x) e porta.
// Uma máquina da loja com o app 1.10 ou mais novo testa cada aparelho a cada minuto: só tenta abrir a conexão naquela
// porta, sem mandar dado, e só se o endereço estiver numa rede local dela (nunca pela VPN).
// O resultado vem do app (autodeclarado): serve para mostrar e avisar, nunca para decidir acesso.
// Aviso depois de 3 testes seguidos sem resposta, e de novo quando volta, só nas redes marcadas com "Avisar".
//
// Quem testa: entre as máquinas da rede que perguntaram ao painel nos últimos 150 segundos, a de menor IP da VPN. Só ela
// recebe a lista e só o resultado dela vale. Quando ela some, a próxima assume sozinha.

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { alertsSilent } from './alert-pause.js';

export const FAIL_THRESHOLD = 3;              // testes seguidos sem resposta antes de avisar
export const CHECKER_WINDOW_MS = 150e3;       // máquina que perguntou há menos que isso conta como "disponível para testar"
export const STALE_MS = 3 * 60e3;             // sem teste há mais que isso: "sem verificação"
export const MAX_DEVICES = 20;                // por rede
export const NAME_MAX = 60;

export class LanDeviceError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Endereço IPv4 de rede local (10/8, 172.16/12, 192.168/16), normalizado; null se não for. */
export function privateIpv4(raw) {
  const s = String(raw ?? '').trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map((x) => (x.length > 1 && x.startsWith('0') ? NaN : Number(x)));
  if (o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
  const priv = o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
  if (!priv || o[3] === 0 || o[3] === 255) return null;
  return o.join('.');
}

const ipKey = (ip) => String(ip).split('.').map((x) => x.padStart(3, '0')).join('.');
const cleanName = (raw) => [...String(raw ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
  .replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('');

export function createLanDevices({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const seen = new Map(); // IP da VPN -> { at, network }

  const netRow = (id) => db.prepare('SELECT id, name, display_name, notify_offline, alerts_paused_until FROM networks WHERE id = ?').get(Number(id));

  function stateOf(r, t) {
    if (r.down_alerted) return 'sem_resposta';
    if (!r.last_check_at || t - Date.parse(isoTime(r.last_check_at)) > STALE_MS) return 'sem_verificacao';
    if (r.outside) return 'fora_da_rede';
    if (r.fails > 0) return 'falhando';
    return 'ok';
  }

  function list(networkId) {
    const t = now();
    return db.prepare('SELECT * FROM lan_devices WHERE network_id = ? ORDER BY name COLLATE NOCASE, id').all(Number(networkId)).map((r) => ({
      id: r.id, name: r.name, ip: r.ip, port: r.port, createdBy: r.created_by, createdAt: isoTime(r.created_at),
      state: stateOf(r, t), fails: r.fails, lastOkAt: r.last_ok_at ? isoTime(r.last_ok_at) : null,
      lastCheckAt: r.last_check_at ? isoTime(r.last_check_at) : null, checkerIp: r.checker_ip || null,
    }));
  }

  function add(networkId, body, by) {
    const net = netRow(networkId);
    if (!net) throw new LanDeviceError('Rede não encontrada.', 404);
    const name = cleanName(body?.name);
    if (!name) throw new LanDeviceError('Dê um nome ao aparelho (ex.: impressora fiscal).');
    const ip = privateIpv4(body?.ip);
    if (!ip) throw new LanDeviceError('Use um endereço da rede local da loja: 10.x.x.x, 172.16.x.x a 172.31.x.x ou 192.168.x.x.');
    const port = Number(body?.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new LanDeviceError('A porta vai de 1 a 65535 (ex.: 9100 para impressora).');
    const count = db.prepare('SELECT COUNT(*) AS n FROM lan_devices WHERE network_id = ?').get(net.id).n;
    if (count >= MAX_DEVICES) throw new LanDeviceError(`Cada rede vigia no máximo ${MAX_DEVICES} aparelhos.`);
    if (db.prepare('SELECT 1 FROM lan_devices WHERE network_id = ? AND ip = ? AND port = ?').get(net.id, ip, port)) {
      throw new LanDeviceError('Este endereço e porta já estão na lista desta rede.', 409);
    }
    const r = db.prepare('INSERT INTO lan_devices (network_id, name, ip, port, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(net.id, name, ip, port, String(by || ''), sqlTime(now()));
    return { id: Number(r.lastInsertRowid), name, ip, port, network: net.name };
  }

  function remove(networkId, id) {
    const r = db.prepare('SELECT name, ip, port FROM lan_devices WHERE id = ? AND network_id = ?').get(Number(id), Number(networkId));
    if (!r) throw new LanDeviceError('Aparelho não encontrado.', 404);
    db.prepare('DELETE FROM lan_devices WHERE id = ?').run(Number(id));
    return { ...r };
  }

  function removeAllFor(networkId) {
    db.prepare('DELETE FROM lan_devices WHERE network_id = ?').run(Number(networkId));
  }

  /** Máquina da VPN com este IP, online, e a rede dela no painel. */
  async function machine(ip) {
    if (!/^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(ip || ''))) return null;
    const nodes = await hs.listNodes();
    const node = nodes.find((x) => x.online && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const net = db.prepare('SELECT id, name, display_name, notify_offline, alerts_paused_until FROM networks WHERE name = ?').get(node.user?.name || '');
    return net ? { node, net, nodes } : null;
  }

  /** IP da máquina que testa a rede agora (a de menor IP entre as que perguntaram há pouco e seguem online). */
  function checkerOf(networkName, nodes, t) {
    const online = new Set(nodes.filter((x) => x.online).flatMap((x) => x.ipAddresses || []));
    const candidates = [...seen.entries()]
      .filter(([ip, s]) => s.network === networkName && t - s.at <= CHECKER_WINDOW_MS && online.has(ip))
      .map(([ip]) => ip)
      .sort((a, b) => ipKey(a).localeCompare(ipKey(b)));
    return candidates[0] || null;
  }

  /** O app pergunta (junto com o Wake-on-LAN): devolve o que esta máquina deve testar, ou lista vazia. */
  async function checksFor(ip) {
    const m = await machine(ip);
    if (!m) return [];
    const t = now();
    seen.set(String(ip), { at: t, network: m.net.name });
    if (seen.size > 5000) for (const [k, s] of seen) if (t - s.at > CHECKER_WINDOW_MS) seen.delete(k);
    if (checkerOf(m.net.name, m.nodes, t) !== String(ip)) return [];
    return db.prepare('SELECT id, ip, port FROM lan_devices WHERE network_id = ? ORDER BY id').all(m.net.id).map((r) => ({ ...r }));
  }

  /**
   * Resultado dos testes: [{ id, ok }] ou [{ id, outside: true }] (endereço fora das redes locais da máquina).
   * Só vale o da máquina que testa agora. Devolve o aviso enviado (ou null).
   */
  async function report(ip, results) {
    if (!Array.isArray(results) || !results.length) return null;
    const m = await machine(ip);
    if (!m) return null;
    const t = now();
    if (checkerOf(m.net.name, m.nodes, t) !== String(ip)) return null;
    const rows = new Map(db.prepare('SELECT * FROM lan_devices WHERE network_id = ?').all(m.net.id).map((r) => [r.id, r]));
    const down = []; const back = [];
    const done = new Set();
    for (const x of results.slice(0, MAX_DEVICES)) {
      const id = Number(x?.id);
      const r = rows.get(id);
      if (!r || done.has(id)) continue;
      done.add(id);
      const at = sqlTime(t);
      if (x.outside === true) {
        db.prepare('UPDATE lan_devices SET outside = 1, last_check_at = ?, checker_ip = ? WHERE id = ?').run(at, String(ip), id);
      } else if (x.ok === true) {
        db.prepare('UPDATE lan_devices SET outside = 0, fails = 0, down_alerted = 0, last_ok_at = ?, last_check_at = ?, checker_ip = ? WHERE id = ?')
          .run(at, at, String(ip), id);
        if (r.down_alerted) back.push(r);
      } else if (x.ok === false) {
        const fails = r.fails + 1;
        const alertNow = fails >= FAIL_THRESHOLD && !r.down_alerted;
        db.prepare('UPDATE lan_devices SET outside = 0, fails = ?, down_alerted = ?, last_check_at = ?, checker_ip = ? WHERE id = ?')
          .run(fails, alertNow || r.down_alerted ? 1 : 0, at, String(ip), id);
        if (alertNow) down.push(r);
      }
    }
    // a rede não avisa (ou está pausada): guarda o estado e não manda nada
    if (!alerts?.enabled || alertsSilent(m.net, t) || (!down.length && !back.length)) return null;
    const loja = escHtml(m.net.display_name);
    const who = escHtml(m.node.givenName || m.node.name);
    const dev = (r) => `<b>${escHtml(r.name)}</b> (${escHtml(r.ip)}:${r.port})`;
    const lines = [];
    if (down.length) lines.push(`🔌 Na loja <b>${loja}</b>, não responde há ${FAIL_THRESHOLD} testes: ${down.map(dev).join('; ')}. Testado por <b>${who}</b>.`);
    if (back.length) lines.push(`✅ Na loja <b>${loja}</b>, voltou a responder: ${back.map(dev).join('; ')}.`);
    const html = `${lines.join('\n')}\n<i>Informado pelo app da máquina.</i>`;
    try { await alerts.send(html, { kind: 'aparelho_local' }); } catch (e) { log.error(`Aviso de aparelho: ${e.message}`); }
    return html;
  }

  return { list, add, remove, removeAllFor, checksFor, report };
}
