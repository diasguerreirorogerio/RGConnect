// Troca de internet da loja: o IP público de onde cada máquina fala com o painel.
//
// O app consulta o painel a cada minuto pelo endereço público (PUBLIC_URL). Atrás do Caddy, com TRUST_PROXY, o painel vê o IP
// público de onde a consulta saiu: não é um dado que o app informa, é o endereço da conexão. A máquina, porém, se identifica pelo
// IP da VPN que ela mesma diz ter, então um app falso poderia fazer parecer que outra loja trocou de internet. Serve só para
// mostrar e avisar, nunca para decidir acesso.
//
// "Internet" é o IPv4 público, ou o prefixo /64 do IPv6 (o fim do endereço IPv6 muda sozinho, o prefixo é da conexão). Uma troca
// só vale depois de aparecer em duas consultas seguidas (um pacote que saiu por outro caminho uma vez não é troca). Os avisos de
// uma loja saem juntos: o painel espera 2 minutos para juntar as máquinas que trocaram ao mesmo tempo e manda uma mensagem só.
// Vale para redes com "Avisar" ligado e respeita a pausa dos avisos. Cada internet vista pode ganhar um nome ("Fibra", "4G").

import net from 'node:net';
import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { alertsSilent } from './alert-pause.js';

const VPN_IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const CONFIRM = 2;                    // consultas seguidas no endereço novo para valer como troca
const GROUP_MS = 2 * 60e3;            // espera para juntar as máquinas da mesma loja num aviso só
const KEEP_DAYS = 90;
export const LABEL_MAX = 30;
const MAX_LABELS = 20;

export class InternetError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/**
 * Chave da internet a partir do endereço de onde a consulta veio: o IPv4 público, ou o prefixo /64 do IPv6. Endereços que não
 * são da internet (rede local, VPN, o próprio servidor) devolvem null: sem TRUST_PROXY, o painel só vê o Caddy e nada é gravado.
 */
export function internetKey(addr) {
  let a = String(addr || '').trim();
  if (a.toLowerCase().startsWith('::ffff:') && net.isIPv4(a.slice(7))) a = a.slice(7);
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    if (x === 0 || x === 10 || x === 127 || x >= 224) return null;
    if (x === 100 && y >= 64 && y <= 127) return null;         // CGNAT e os IPs da própria VPN
    if (x === 169 && y === 254) return null;
    if (x === 172 && y >= 16 && y <= 31) return null;
    if (x === 192 && y === 168) return null;
    return a;
  }
  if (net.isIPv6(a)) {
    const full = expand6(a);
    if (!full) return null;
    const first = parseInt(full[0], 16);
    if ((first & 0xe000) !== 0x2000) return null;              // só endereços globais (2000::/3)
    return `${full.slice(0, 4).map((h) => h.replace(/^0+(?=.)/, '')).join(':')}::/64`;
  }
  return null;
}

function expand6(a) {
  const s = a.split('%')[0].toLowerCase();
  if (s.includes('.')) return null;                            // forma com IPv4 no fim: não vem de um cliente comum
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  const parts = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return parts.length === 8 ? parts.map((p) => p.padStart(4, '0')) : null;
}

/** Nome dado a uma internet: texto curto, sem caracteres de controle. '' apaga o nome. */
export function cleanLabel(text) {
  const s = String(text ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > LABEL_MAX) throw new InternetError(`Nome com no máximo ${LABEL_MAX} caracteres.`);
  return s;
}

export function createPublicIps({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const labelOf = (network, key) => (key ? db.prepare('SELECT label FROM internet_labels WHERE network = ? AND ikey = ?').get(network, key)?.label || '' : '');
  const show = (network, key) => { const l = labelOf(network, key); return l ? `${l} (${key})` : key; };

  /**
   * Uma consulta do app: `vpnIp` é o IP da VPN que o app informou, `from` é o endereço de onde a consulta chegou ao painel.
   * Devolve a troca registrada (ou null). Nunca lança: um problema aqui não pode atrapalhar a consulta do app.
   */
  async function seen(vpnIp, from) {
    try {
      const key = internetKey(from);
      if (!key || !VPN_IP_RE.test(String(vpnIp || ''))) return null;
      const node = (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(vpnIp)));
      if (!node) return null;
      const id = String(node.id);
      const name = node.givenName || node.name || '';
      const network = node.user?.name || '';
      const t = sqlTime(now());
      const row = db.prepare('SELECT * FROM public_ips WHERE node_id = ?').get(id);
      if (!row) {
        db.prepare(`INSERT INTO public_ips (node_id, node_name, network, ikey, since, last_seen) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(id, name, network, key, t, t);
        return null;
      }
      if (row.ikey === key) {
        db.prepare("UPDATE public_ips SET last_seen = ?, node_name = ?, network = ?, cand_key = '', cand_count = 0 WHERE node_id = ?").run(t, name, network, id);
        return null;
      }
      const count = row.cand_key === key ? row.cand_count + 1 : 1;
      if (count < CONFIRM) {
        db.prepare('UPDATE public_ips SET cand_key = ?, cand_count = ?, node_name = ?, network = ? WHERE node_id = ?').run(key, count, name, network, id);
        return null;
      }
      db.prepare(`UPDATE public_ips SET ikey = ?, since = ?, last_seen = ?, cand_key = '', cand_count = 0, node_name = ?, network = ? WHERE node_id = ?`)
        .run(key, t, t, name, network, id);
      db.prepare(`INSERT INTO public_ip_changes (node_id, node_name, network, old_key, new_key, at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, name, network, row.ikey, key, t);
      return { nodeId: id, name, network, from: row.ikey, to: key };
    } catch (e) {
      log.error(`Troca de internet: ${e.message}`);
      return null;
    }
  }

  /** Manda os avisos das trocas que esperaram o tempo de juntar. Roda a cada minuto. Devolve os textos enviados. */
  async function sweep() {
    const t = now();
    db.prepare('DELETE FROM public_ip_changes WHERE at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
    const pending = db.prepare('SELECT * FROM public_ip_changes WHERE notified = 0 ORDER BY id').all();
    if (!pending.length) return [];
    const byNet = new Map();
    for (const c of pending) {
      if (!byNet.has(c.network)) byNet.set(c.network, []);
      byNet.get(c.network).push(c);
    }
    const sent = [];
    for (const [network, list] of byNet) {
      // espera a última troca da loja completar 2 minutos: outras máquinas da mesma loja costumam trocar logo depois
      const last = Math.max(...list.map((c) => Date.parse(isoTime(c.at))));
      if (t - last < GROUP_MS) continue;
      db.prepare(`UPDATE public_ip_changes SET notified = 1 WHERE notified = 0 AND network = ?`).run(network);
      const nrow = db.prepare('SELECT display_name, notify_offline, alerts_paused_until FROM networks WHERE name = ?').get(network);
      if (!nrow || !alerts?.enabled || alertsSilent(nrow, t)) continue;
      // uma linha por internet nova, com as máquinas que foram para ela (e de onde vieram)
      const groups = new Map();
      for (const c of list) {
        const g = groups.get(c.new_key) || { from: new Set(), names: new Set() };
        g.from.add(c.old_key);
        g.names.add(c.node_name);
        groups.set(c.new_key, g);
      }
      const lines = [...groups].map(([to, g]) => `${[...g.from].map((f) => escHtml(show(network, f))).join(' / ')} → <b>${escHtml(show(network, to))}</b>`
        + ` (${[...g.names].map(escHtml).join(', ')})`);
      const html = `🔀 A loja <b>${escHtml(nrow.display_name)}</b> trocou de internet: ${lines.join('; ')}.`;
      try { await alerts.send(html, { kind: 'troca_internet' }); sent.push(html); } catch (e) { log.error(`Aviso de troca de internet: ${e.message}`); }
    }
    return sent;
  }

  /** Internet atual de cada máquina da rede, as trocas do período e as internets vistas (com o nome dado). */
  function report(network, { days = 7 } = {}) {
    const since = sqlTime(now() - days * 86400e3);
    const machines = db.prepare('SELECT * FROM public_ips WHERE network = ? ORDER BY node_name').all(network).map((r) => ({
      nodeId: r.node_id, name: r.node_name, key: r.ikey, label: labelOf(network, r.ikey), since: isoTime(r.since), lastSeen: isoTime(r.last_seen),
    }));
    const changes = db.prepare('SELECT * FROM public_ip_changes WHERE network = ? AND at >= ? ORDER BY id DESC LIMIT 200').all(network, since).map((c) => ({
      at: isoTime(c.at), name: c.node_name, from: c.old_key, fromLabel: labelOf(network, c.old_key), to: c.new_key, toLabel: labelOf(network, c.new_key),
    }));
    const keys = new Set([...machines.map((m) => m.key), ...changes.flatMap((c) => [c.from, c.to])]);
    for (const r of db.prepare('SELECT ikey FROM internet_labels WHERE network = ?').all(network)) keys.add(r.ikey);
    const internets = [...keys].sort().map((k) => ({ key: k, label: labelOf(network, k) }));
    return { machines, changes, internets };
  }

  /** Dá (ou apaga, com '') um nome a uma internet desta rede. A chave tem de ser uma internet que o painel já viu nesta rede. */
  function setLabel(network, key, label) {
    const k = String(key || '');
    const known = db.prepare('SELECT 1 FROM public_ips WHERE network = ? AND (ikey = ? OR cand_key = ?) UNION SELECT 1 FROM public_ip_changes WHERE network = ? AND (old_key = ? OR new_key = ?) UNION SELECT 1 FROM internet_labels WHERE network = ? AND ikey = ?')
      .get(network, k, k, network, k, k, network, k);
    if (!known) throw new InternetError('Essa internet ainda não apareceu nesta rede.', 404);
    const l = cleanLabel(label);
    if (!l) { db.prepare('DELETE FROM internet_labels WHERE network = ? AND ikey = ?').run(network, k); return ''; }
    const count = db.prepare('SELECT COUNT(*) AS n FROM internet_labels WHERE network = ? AND ikey <> ?').get(network, k).n;
    if (count >= MAX_LABELS) throw new InternetError(`No máximo ${MAX_LABELS} nomes por rede.`);
    db.prepare(`INSERT INTO internet_labels (network, ikey, label) VALUES (?, ?, ?) ON CONFLICT(network, ikey) DO UPDATE SET label = excluded.label`).run(network, k, l);
    return l;
  }

  return { seen, sweep, report, setLabel };
}
