// Pedido de ajuda (a loja pede pelo app) e mensagem do suporte para a tela da loja.
//
// O pedido vem do app e diz de qual IP da VPN é: o painel não tem como provar isso, então ele é sempre "informado pelo app"
// e nunca decide nada (só avisa a equipe). Por isso: texto curto, sem links, no máximo um pedido a cada 5 minutos por IP
// (contado pelo IP informado, exista ele ou não, para não revelar quais IPs da VPN existem).
// A mensagem do suporte é entregue uma vez, na próxima consulta do app daquela máquina, e vale por 24 horas. Quem souber o IP
// da VPN de uma máquina consegue pedir as mensagens dela, então a mensagem não é lugar de senha nem de dado sigiloso.

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';

export const HELP_MAX_CHARS = 300;
export const MESSAGE_MAX_CHARS = 300;
export const HELP_COOLDOWN_MS = 5 * 60e3;
export const MESSAGE_TTL_MS = 24 * 3600e3;
// uma mensagem para várias máquinas: no máximo tantas por envio
export const BULK_MAX = 500;
// Por quanto tempo guardar. Os pedidos ficam mais de um ano por causa do relatório mensal; as mensagens, 180 dias como as
// sessões; a espera de 5 minutos entre pedidos não precisa ficar (sem limpar, crescia uma linha por IP informado, para sempre).
export const HELP_KEEP_DAYS = 400;
export const MESSAGE_KEEP_DAYS = 180;

export class HelpError extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

/** Texto limpo: sem caracteres de controle, espaços juntos, links trocados, cortado no limite. */
export function cleanText(raw, max, { links = false } = {}) {
  let t = String(raw ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');
  t = t.replace(/[ \t]+/g, ' ').replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!links) t = t.replace(/\b(?:https?|ftp):\/\/\S+/gi, '[link removido]').replace(/\bwww\.\S+/gi, '[link removido]');
  return [...t].slice(0, max).join('');
}

export function createHelpDesk({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const ipOk = (ip) => /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(String(ip || ''));

  async function nodeForIp(ip) {
    const nodes = await hs.listNodes();
    const node = nodes.find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const net = db.prepare('SELECT id, name, display_name FROM networks WHERE name = ?').get(node.user?.name || '');
    return { node, net };
  }

  /** A loja pede ajuda. Devolve { ok } ou lança HelpError (texto vazio, ou espera). */
  async function request(ip, rawText) {
    const text = cleanText(rawText, HELP_MAX_CHARS);
    if (!text) throw new HelpError('Escreva o que está acontecendo.');
    if (!ipOk(ip)) return { ok: true }; // igual para todos: não revela nada
    const t = now();
    const last = db.prepare('SELECT at FROM help_cooldown WHERE ip = ?').get(String(ip));
    if (last && t - Date.parse(isoTime(last.at)) < HELP_COOLDOWN_MS) {
      const retryAfterSec = Math.ceil((HELP_COOLDOWN_MS - (t - Date.parse(isoTime(last.at)))) / 1000);
      throw new HelpError('Você já pediu ajuda há pouco. Aguarde alguns minutos para pedir de novo.', 429, { retryAfterSec });
    }
    db.prepare('INSERT INTO help_cooldown (ip, at) VALUES (?, ?) ON CONFLICT(ip) DO UPDATE SET at = excluded.at').run(String(ip), sqlTime(t));
    const found = await nodeForIp(ip);
    if (!found || !found.net) return { ok: true };
    const { node, net } = found;
    const name = node.givenName || node.name;
    const r = db.prepare(`INSERT INTO help_requests (ip, node_id, node_name, network, text, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(String(ip), String(node.id), name, net.name, text, sqlTime(t));
    if (alerts?.enabled) {
      const html = `🆘 <b>Pedido de ajuda</b> de <b>${escHtml(name)}</b> (rede <b>${escHtml(net.display_name)}</b>, ${escHtml(String(ip))}):\n` +
        `“${escHtml(text)}”\n<i>Informado pelo app da máquina.</i>`;
      try { await alerts.send(html, { kind: 'pedido_ajuda' }); } catch (e) { log.error(`Pedido de ajuda: ${e.message}`); }
    }
    return { ok: true, id: Number(r.lastInsertRowid) };
  }

  /** Pedidos recentes (os abertos primeiro). networks: lista de nomes visíveis, ou null para todas. */
  function list({ networks = null, limit = 50 } = {}) {
    const rows = db.prepare(`SELECT h.*, n.display_name AS network_display, n.id AS network_id FROM help_requests h
      LEFT JOIN networks n ON n.name = h.network ORDER BY (h.handled_at IS NOT NULL), h.id DESC LIMIT ?`).all(Math.min(200, limit * 4));
    return rows.filter((r) => !networks || networks.includes(r.network)).slice(0, limit).map((r) => ({
      id: r.id, ip: r.ip, nodeId: r.node_id, name: r.node_name, network: r.network_display || r.network, networkId: r.network_id ?? null,
      text: r.text, at: isoTime(r.created_at), handledAt: r.handled_at ? isoTime(r.handled_at) : null, handledBy: r.handled_by || null,
    }));
  }

  function openCount() {
    return db.prepare('SELECT COUNT(*) AS c FROM help_requests WHERE handled_at IS NULL').get().c;
  }

  function markDone(id, by) {
    const r = db.prepare('SELECT * FROM help_requests WHERE id = ?').get(Number(id));
    if (!r) throw new HelpError('Pedido não encontrado.', 404);
    if (!r.handled_at) db.prepare('UPDATE help_requests SET handled_at = ?, handled_by = ? WHERE id = ?').run(sqlTime(now()), String(by), r.id);
    return { id: r.id, name: r.node_name, network: r.network };
  }

  /** Mensagem do suporte para a tela de uma máquina (entregue na próxima consulta do app). */
  function sendMessage(node, rawText, by) {
    const text = cleanText(rawText, MESSAGE_MAX_CHARS, { links: true });
    if (!text) throw new HelpError('Escreva a mensagem.');
    const ip = ((node && node.ipAddresses) || []).find((x) => x.includes('.')) || '';
    if (!ip) throw new HelpError('Esta máquina não tem endereço na VPN.', 409);
    const t = now();
    const r = db.prepare('INSERT INTO machine_messages (node_id, ip, text, sent_by, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(node.id), ip, text, String(by), sqlTime(t));
    return { id: Number(r.lastInsertRowid), text, until: new Date(t + MESSAGE_TTL_MS).toISOString() };
  }

  /**
   * A mesma mensagem para várias máquinas (uma loja inteira ou todas as lojas), numa transação só.
   * Máquina sem endereço na VPN fica de fora. Devolve quantas receberam e quantas estão online agora.
   */
  function sendBulk(nodes, rawText, by) {
    const text = cleanText(rawText, MESSAGE_MAX_CHARS, { links: true });
    if (!text) throw new HelpError('Escreva a mensagem.');
    const targets = (nodes || []).map((n) => ({ n, ip: ((n && n.ipAddresses) || []).find((x) => x.includes('.')) || '' })).filter((x) => x.ip);
    if (!targets.length) throw new HelpError('Nenhuma máquina para receber a mensagem.', 409);
    if (targets.length > BULK_MAX) throw new HelpError(`São ${targets.length} máquinas; o máximo por envio é ${BULK_MAX}.`);
    const t = now();
    const ins = db.prepare('INSERT INTO machine_messages (node_id, ip, text, sent_by, created_at) VALUES (?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    try {
      for (const x of targets) ins.run(String(x.n.id), x.ip, text, String(by), sqlTime(t));
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return { text, count: targets.length, online: targets.filter((x) => x.n.online).length, until: new Date(t + MESSAGE_TTL_MS).toISOString() };
  }

  /** Mensagens ainda não entregues para o IP (das últimas 24 horas); marca como entregues. */
  function takeMessages(ip) {
    if (!ipOk(ip)) return [];
    const has = db.prepare('SELECT 1 FROM machine_messages WHERE delivered_at IS NULL LIMIT 1').get();
    if (!has) return [];
    const t = now();
    const rows = db.prepare('SELECT * FROM machine_messages WHERE ip = ? AND delivered_at IS NULL AND created_at >= ? ORDER BY id')
      .all(String(ip), sqlTime(t - MESSAGE_TTL_MS));
    const mark = db.prepare('UPDATE machine_messages SET delivered_at = ? WHERE id = ?');
    for (const m of rows) mark.run(sqlTime(t), m.id);
    return rows.map((m) => ({ id: m.id, text: m.text, by: m.sent_by, at: isoTime(m.created_at) }));
  }

  /** Últimas mensagens mandadas para uma máquina (para mostrar no painel). */
  function messagesFor(nodeId, limit = 10) {
    return db.prepare('SELECT * FROM machine_messages WHERE node_id = ? ORDER BY id DESC LIMIT ?').all(String(nodeId), limit).map((m) => ({
      id: m.id, text: m.text, by: m.sent_by, at: isoTime(m.created_at), deliveredAt: m.delivered_at ? isoTime(m.delivered_at) : null,
    }));
  }

  /** Na varredura de cada minuto: apaga o que passou do prazo. */
  function sweep() {
    const t = now();
    db.prepare('DELETE FROM help_cooldown WHERE at < ?').run(sqlTime(t - HELP_COOLDOWN_MS - 3600e3));
    db.prepare('DELETE FROM help_requests WHERE created_at < ?').run(sqlTime(t - HELP_KEEP_DAYS * 86400e3));
    db.prepare('DELETE FROM machine_messages WHERE created_at < ?').run(sqlTime(t - MESSAGE_KEEP_DAYS * 86400e3));
  }

  return { request, list, openCount, markDone, sendMessage, sendBulk, takeMessages, messagesFor, sweep };
}
