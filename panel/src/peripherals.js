// Periféricos do caixa (app 1.21+): impressoras, portas COM (pinpad, balança) e aparelhos USB que estão ligados na máquina.
//
// O app manda a lista do que está ligado agora (só leitura, sem administrador): a cada 30 minutos, ou a cada 2 minutos numa máquina com
// aparelho vigiado (a consulta de cada minuto diz isso ao app). A equipe (administrador e técnico) marca, na lista da máquina, o que
// vigiar. Quando um aparelho marcado some (ou a impressora fica offline) por mais de 5 minutos, sai um aviso, uma vez; quando volta,
// outro. Vale para redes com "Avisar" e respeita a pausa. AUTODECLARADO: só exibe e avisa. Abrir a lista no painel pede ao app que
// mande na hora (em até 1 minuto).

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { alertsSilent } from './alert-pause.js';

export const PERIPHERAL_KINDS = { impressora: 'impressora', porta_com: 'porta COM', usb: 'aparelho USB' };
export const MISSING_ALERT_MS = 5 * 60e3;
const FRESH_MS = 10 * 60e3;            // lista mais velha que isso não decide nada (máquina parou de mandar)
const REFRESH_MS = 2 * 60e3;           // pedido de "mande agora" vale por 2 minutos
export const MAX_DEVICES = 100;
export const MAX_WATCH = 20;
const IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export class PeripheralError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Limpa a lista que o app mandou: tipos conhecidos, chave com o prefixo do tipo, sem repetir, no máximo 100. */
export function cleanDevices(raw) {
  const out = [];
  const seen = new Set();
  const prefix = { impressora: 'impressora:', porta_com: 'com:', usb: 'usb:' };
  for (const d of Array.isArray(raw) ? raw.slice(0, MAX_DEVICES * 2) : []) {
    if (!d || typeof d !== 'object' || !Object.hasOwn(PERIPHERAL_KINDS, d.kind)) continue;
    const key = clean(d.key, 220);
    if (!key.startsWith(prefix[d.kind]) || key.length <= prefix[d.kind].length) continue;
    const k = key.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: d.kind, key, name: clean(d.name, 120) || key, ok: d.ok !== false });
    if (out.length >= MAX_DEVICES) break;
  }
  return out;
}

export function createPeripherals({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const refresh = new Map();   // node_id -> instante do pedido de "mande agora"

  async function nodeForIp(ip) {
    if (!IP_RE.test(String(ip || ''))) return null;
    return (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(ip))) || null;
  }

  const present = (devices, key) => devices.find((d) => d.key.toLowerCase() === key.toLowerCase());

  /** O app mandou a lista. Atualiza o que está faltando nos aparelhos vigiados e avisa o que voltou. Devolve quantos aparelhos. */
  async function report(ip, raw) {
    const node = await nodeForIp(ip);
    if (!node) return 0;
    const devices = cleanDevices(raw);
    const t = now();
    const id = String(node.id);
    db.prepare(`INSERT INTO peripheral_snapshots (node_id, ip, devices, reported_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET ip = excluded.ip, devices = excluded.devices, reported_at = excluded.reported_at`)
      .run(id, String(ip), JSON.stringify(devices), sqlTime(t));
    refresh.delete(id);
    const back = [];
    for (const w of db.prepare('SELECT * FROM peripheral_watch WHERE node_id = ?').all(id)) {
      const d = present(devices, w.dkey);
      const ok = !!d && d.ok;
      if (ok && w.missing_since) {
        if (w.alerted) back.push(w);
        db.prepare('UPDATE peripheral_watch SET missing_since = NULL, alerted = 0 WHERE id = ?').run(w.id);
      } else if (!ok && !w.missing_since) {
        db.prepare('UPDATE peripheral_watch SET missing_since = ? WHERE id = ?').run(sqlTime(t), w.id);
      }
    }
    if (back.length) await announce(node, back, 'voltou');
    return devices.length;
  }

  async function announce(node, list, what) {
    const net = db.prepare('SELECT display_name, notify_offline, alerts_paused_until FROM networks WHERE name = ?').get(node.user?.name || '');
    if (!net || !alerts?.enabled || alertsSilent(net, now())) return null;
    const name = escHtml(node.givenName || node.name || '');
    const items = list.map((w) => `<b>${escHtml(w.name)}</b> (${PERIPHERAL_KINDS[w.kind] || w.kind})`).join(', ');
    const html = what === 'sumiu'
      ? `🔌 Sumiu do caixa <b>${name}</b> (${escHtml(net.display_name)}): ${items}. Confira o cabo e se está ligado. <i>Informado pelo app da máquina.</i>`
      : `✅ Voltou no caixa <b>${name}</b> (${escHtml(net.display_name)}): ${items}.`;
    try { await alerts.send(html, { kind: 'periferico' }); } catch (e) { log.error(`Periféricos: ${e.message}`); }
    return html;
  }

  /** Aparelhos vigiados que estão faltando há mais de 5 minutos (com lista recente) e ainda não avisaram. Roda a cada minuto. */
  async function sweep() {
    const t = now();
    const rows = db.prepare(`SELECT w.*, s.reported_at FROM peripheral_watch w JOIN peripheral_snapshots s ON s.node_id = w.node_id
      WHERE w.missing_since IS NOT NULL AND w.alerted = 0 AND w.missing_since <= ? AND s.reported_at >= ?`)
      .all(sqlTime(t - MISSING_ALERT_MS), sqlTime(t - FRESH_MS));
    if (!rows.length) return 0;
    const nodes = await hs.listNodes();
    const byNode = new Map();
    for (const w of rows) {
      db.prepare('UPDATE peripheral_watch SET alerted = 1 WHERE id = ?').run(w.id);
      if (!byNode.has(w.node_id)) byNode.set(w.node_id, []);
      byNode.get(w.node_id).push(w);
    }
    for (const [nodeId, list] of byNode) {
      const node = nodes.find((x) => String(x.id) === nodeId);
      if (node) await announce(node, list, 'sumiu');
    }
    return rows.length;
  }

  /** Para o painel: a última lista da máquina, com o que está vigiado (e faltando). Pede ao app que mande de novo na hora. */
  function forNode(nodeId) {
    const id = String(nodeId);
    refresh.set(id, now());
    const snap = db.prepare('SELECT * FROM peripheral_snapshots WHERE node_id = ?').get(id);
    const devices = snap ? JSON.parse(snap.devices) : [];
    const watched = db.prepare('SELECT * FROM peripheral_watch WHERE node_id = ? ORDER BY id').all(id).map((w) => ({
      id: w.id, key: w.dkey, kind: w.kind, name: w.name, by: w.created_by,
      missingSince: w.missing_since ? isoTime(w.missing_since) : null, alerted: !!w.alerted,
    }));
    const wkeys = new Set(watched.map((w) => w.key.toLowerCase()));
    return {
      reportedAt: snap ? isoTime(snap.reported_at) : null,
      devices: devices.map((d) => ({ ...d, watched: wkeys.has(d.key.toLowerCase()) })),
      watched,
    };
  }

  /** Marca um aparelho da última lista da máquina para vigiar. */
  function watch(nodeId, key, actor) {
    const id = String(nodeId);
    const snap = db.prepare('SELECT devices FROM peripheral_snapshots WHERE node_id = ?').get(id);
    const d = snap ? present(JSON.parse(snap.devices), String(key || '')) : null;
    if (!d) throw new PeripheralError('Esse aparelho não está na última lista da máquina. Atualize a lista e tente de novo.', 404);
    if (db.prepare('SELECT COUNT(*) AS n FROM peripheral_watch WHERE node_id = ?').get(id).n >= MAX_WATCH) throw new PeripheralError(`No máximo ${MAX_WATCH} aparelhos vigiados por máquina.`);
    db.prepare(`INSERT INTO peripheral_watch (node_id, dkey, kind, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id, dkey) DO NOTHING`).run(id, d.key, d.kind, d.name, String(actor || ''), sqlTime(now()));
    return { key: d.key, name: d.name, kind: d.kind };
  }

  function unwatch(nodeId, watchId) {
    const w = db.prepare('SELECT * FROM peripheral_watch WHERE id = ? AND node_id = ?').get(Number(watchId), String(nodeId));
    if (!w) throw new PeripheralError('Aparelho vigiado não encontrado.', 404);
    db.prepare('DELETE FROM peripheral_watch WHERE id = ?').run(w.id);
    return { key: w.dkey, name: w.name };
  }

  /** Campo da consulta de cada minuto: 2 = mande a lista agora (alguém abriu no painel), 1 = máquina vigiada (a cada 2 min), 0 = normal. */
  async function modeFor(ip) {
    if (!IP_RE.test(String(ip || ''))) return 0;
    const t = now();
    const hasWatch = db.prepare('SELECT 1 FROM peripheral_watch LIMIT 1').get();
    if (!hasWatch && !refresh.size) return 0;
    const node = await nodeForIp(ip);
    if (!node) return 0;
    const id = String(node.id);
    const r = refresh.get(id);
    if (r && t - r < REFRESH_MS) return 2;
    if (r) refresh.delete(id);
    return db.prepare('SELECT 1 FROM peripheral_watch WHERE node_id = ? LIMIT 1').get(id) ? 1 : 0;
  }

  /** Máquina removida: some a lista e os vigiados. */
  function forget(nodeId) {
    db.prepare('DELETE FROM peripheral_watch WHERE node_id = ?').run(String(nodeId));
    db.prepare('DELETE FROM peripheral_snapshots WHERE node_id = ?').run(String(nodeId));
  }

  return { report, sweep, forNode, watch, unwatch, modeFor, forget };
}
