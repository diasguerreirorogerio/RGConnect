// Chat com a loja: conversa nos dois sentidos entre a equipe (painel) e a pessoa na máquina da loja (janela do app 1.19+, pela bandeja).
//
// A loja escreve na janela "Conversar com o suporte"; a equipe responde pelo painel, no botão Conversa da máquina ou na lista de
// conversas. Enquanto a janela está aberta, o app pergunta a cada 5 segundos se há mensagem nova; fechada, a resposta da equipe chega na
// consulta de cada minuto e abre a janela. A primeira mensagem da loja depois de 15 minutos sem conversa avisa a equipe (Telegram,
// WhatsApp, e-mail), para não avisar a cada linha.
//
// O app se identifica pelo IP da VPN que ele informa (autodeclarado, como o pedido de ajuda): o painel mostra a conversa com o nome da
// máquina dona daquele IP. Um app falso poderia escrever como outra máquina; nunca recebe a conversa de outra máquina além da do IP
// que informou. Contas cliente não veem nem escrevem. Histórico de 180 dias.

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { cleanText } from './help-desk.js';

export const CHAT_MAX_CHARS = 500;
export const CHAT_GAP_ALERT_MS = 15 * 60e3;
const STORE_MIN_INTERVAL_MS = 1500;       // a loja não manda mais de uma mensagem a cada 1,5 s
const KEEP_DAYS = 180;
const IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export class ChatError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function createChat({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const lastStore = new Map();   // ip -> instante da última mensagem (limite de ritmo)

  const dto = (r) => ({
    id: r.id, from: r.from_store ? 'loja' : 'suporte', author: r.author, text: r.text, at: isoTime(r.created_at),
    deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null, readAt: r.read_at ? isoTime(r.read_at) : null,
  });

  async function nodeForIp(ip) {
    if (!IP_RE.test(String(ip || ''))) return null;
    const node = (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const net = db.prepare('SELECT name, display_name, is_support FROM networks WHERE name = ?').get(node.user?.name || '');
    return net ? { node, net } : null;
  }

  /** A loja escreve. Devolve a mensagem gravada. Máquina desconhecida: responde igual e não grava (não revela nada). */
  async function storeSays(ip, rawText, user = '') {
    const text = cleanText(rawText, CHAT_MAX_CHARS);
    if (!text) throw new ChatError('Escreva a mensagem.');
    const t = now();
    const last = lastStore.get(String(ip)) || 0;
    if (t - last < STORE_MIN_INTERVAL_MS) throw new ChatError('Espere um instante para mandar a próxima.', 429);
    lastStore.set(String(ip), t);
    if (lastStore.size > 5000) lastStore.clear();
    const found = await nodeForIp(ip);
    if (!found) return { ok: true };
    const { node, net } = found;
    const name = node.givenName || node.name || '';
    const prev = db.prepare('SELECT created_at FROM chat_messages WHERE node_id = ? ORDER BY id DESC LIMIT 1').get(String(node.id));
    const author = String(user || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80);
    const r = db.prepare(`INSERT INTO chat_messages (node_id, node_name, network, ip, from_store, author, text, created_at, delivered_at)
      VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(String(node.id), name, net.name, String(ip), author, text, sqlTime(t), sqlTime(t));
    if (alerts?.enabled && (!prev || t - Date.parse(isoTime(prev.created_at)) >= CHAT_GAP_ALERT_MS)) {
      const html = `💬 <b>Conversa</b> de <b>${escHtml(name)}</b> (rede <b>${escHtml(net.display_name)}</b>): “${escHtml(text.slice(0, 200))}”\n`
        + '<i>Responda pelo painel, no botão Conversa da máquina.</i>';
      try { await alerts.send(html, { kind: 'conversa' }); } catch (e) { log.error(`Conversa: ${e.message}`); }
    }
    return { ok: true, message: dto(db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(r.lastInsertRowid))) };
  }

  /** A equipe escreve para uma máquina (node do Headscale). */
  function staffSays(node, rawText, by) {
    const text = cleanText(rawText, CHAT_MAX_CHARS, { links: true });
    if (!text) throw new ChatError('Escreva a mensagem.');
    const ip = ((node && node.ipAddresses) || []).find((x) => x.includes('.')) || '';
    if (!ip) throw new ChatError('Esta máquina não tem endereço na VPN.', 409);
    const t = now();
    const r = db.prepare(`INSERT INTO chat_messages (node_id, node_name, network, ip, from_store, author, text, created_at)
      VALUES (?, ?, ?, ?, 0, ?, ?, ?)`).run(String(node.id), node.givenName || node.name || '', node.user?.name || '', ip, String(by), text, sqlTime(t));
    // a equipe respondeu: o que a loja escreveu até aqui conta como lido
    db.prepare('UPDATE chat_messages SET read_at = ? WHERE node_id = ? AND from_store = 1 AND read_at IS NULL').run(sqlTime(t), String(node.id));
    return dto(db.prepare('SELECT * FROM chat_messages WHERE id = ?').get(Number(r.lastInsertRowid)));
  }

  /** Conversa de uma máquina para o painel (marca as mensagens da loja como lidas quando `markRead`). */
  function history(nodeId, { limit = 100, markRead = false } = {}) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    if (markRead) db.prepare('UPDATE chat_messages SET read_at = ? WHERE node_id = ? AND from_store = 1 AND read_at IS NULL').run(sqlTime(now()), String(nodeId));
    return db.prepare('SELECT * FROM chat_messages WHERE node_id = ? ORDER BY id DESC LIMIT ?').all(String(nodeId), n).reverse().map(dto);
  }

  /** Conversas recentes (última mensagem e quantas da loja ainda não lidas), das redes visíveis (null = todas). */
  function conversations({ networks = null, days = 30 } = {}) {
    const rows = db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM chat_messages u WHERE u.node_id = c.node_id AND u.from_store = 1 AND u.read_at IS NULL) AS unread
      FROM chat_messages c WHERE c.id IN (SELECT MAX(id) FROM chat_messages WHERE created_at >= ? GROUP BY node_id) ORDER BY c.id DESC LIMIT 200`)
      .all(sqlTime(now() - days * 86400e3));
    return rows.filter((r) => !networks || networks.includes(r.network)).map((r) => ({ nodeId: r.node_id, name: r.node_name, network: r.network, unread: r.unread, last: dto(r) }));
  }

  function unreadCount() {
    return db.prepare('SELECT COUNT(DISTINCT node_id) AS c FROM chat_messages WHERE from_store = 1 AND read_at IS NULL').get().c;
  }

  /**
   * Para o app (janela aberta, a cada 5 s): a conversa desta máquina depois do id `after` (as últimas 50 se after = 0). Marca as
   * mensagens da equipe como entregues. IP que não é de nenhuma máquina: lista vazia.
   */
  async function forApp(ip, after = 0) {
    const found = await nodeForIp(ip);
    if (!found) return [];
    const id = String(found.node.id);
    const a = Math.max(0, Math.floor(Number(after) || 0));
    const rows = a > 0
      ? db.prepare('SELECT * FROM chat_messages WHERE node_id = ? AND id > ? ORDER BY id LIMIT 100').all(id, a)
      : db.prepare('SELECT * FROM chat_messages WHERE node_id = ? ORDER BY id DESC LIMIT 50').all(id).reverse();
    const t = sqlTime(now());
    const mark = db.prepare('UPDATE chat_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL');
    for (const r of rows) if (!r.from_store && !r.delivered_at) mark.run(t, r.id);
    return rows.map((r) => ({ id: r.id, from: r.from_store ? 'loja' : 'suporte', author: r.from_store ? '' : r.author, text: r.text, at: isoTime(r.created_at) }));
  }

  /** Na consulta de cada minuto: a máquina tem resposta da equipe que ainda não viu? (o app abre a janela). Só o IP da própria máquina. */
  function pendingForIp(ip) {
    if (!IP_RE.test(String(ip || ''))) return 0;
    if (!db.prepare('SELECT 1 FROM chat_messages WHERE from_store = 0 AND delivered_at IS NULL LIMIT 1').get()) return 0;
    return db.prepare('SELECT COUNT(*) AS c FROM chat_messages WHERE ip = ? AND from_store = 0 AND delivered_at IS NULL AND created_at >= ?')
      .get(String(ip), sqlTime(now() - 7 * 86400e3)).c;
  }

  function sweep() {
    db.prepare('DELETE FROM chat_messages WHERE created_at < ?').run(sqlTime(now() - KEEP_DAYS * 86400e3));
  }

  return { storeSays, staffSays, history, conversations, unreadCount, forApp, pendingForIp, sweep };
}
