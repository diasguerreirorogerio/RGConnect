// Print da tela sob pedido: alguém da equipe pede, a loja aceita na tela e a imagem chega ao painel.
//
// Regras (aprovadas pelo Rogério): só administrador e técnico pedem; a loja SEMPRE precisa clicar em "Enviar" (sem resposta em 1 minuto,
// nada sai); a imagem fica 7 dias e só a equipe vê (cliente não); o registro guarda quem pediu e se a loja aceitou ou recusou, com o
// usuário do Windows que estava na máquina (informado pelo app).
//
// O app se identifica só pelo IP da VPN que informa: um app falso poderia mandar uma imagem falsa para um pedido aberto, nunca pegar a
// imagem de outra máquina. Por isso a imagem só é aceita para um pedido entregue àquele IP há menos de 3 minutos.

import { sqlTime, isoTime } from './sessions-log.js';

export const SHOT_ANSWER_S = 60;
export const SHOT_MAX_BYTES = 3 * 1024 * 1024;
const KEEP_MS = 7 * 86400e3;
const UPLOAD_WINDOW_MS = 3 * 60e3;
const DELIVER_WINDOW_MS = 10 * 60e3;       // pedido não entregue em 10 minutos (máquina sem o app 1.16) vence
const IPV4_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export class ShotError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Tipo da imagem pelos primeiros bytes (só JPEG e PNG). */
export function imageType(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  return null;
}

const cleanUser = (u) => String(u || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);

const toDto = (r) => ({
  id: r.id, nodeId: r.node_id, name: r.node_name, by: r.requested_by, createdAt: isoTime(r.created_at), status: r.status,
  deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null, answeredAt: r.answered_at ? isoTime(r.answered_at) : null,
  windowsUser: r.win_user || null, hasImage: !!r.has_image,
});

export function createScreenshots({ db, hs, now = () => Date.now() }) {
  function sweep() {
    const t = now();
    db.prepare("UPDATE screenshot_requests SET status = 'vencido' WHERE status = 'pendente' AND delivered_at IS NULL AND created_at < ?").run(sqlTime(t - DELIVER_WINDOW_MS));
    db.prepare("UPDATE screenshot_requests SET status = 'sem_resposta' WHERE status = 'pendente' AND delivered_at IS NOT NULL AND delivered_at < ?").run(sqlTime(t - UPLOAD_WINDOW_MS));
    db.prepare('UPDATE screenshot_requests SET image = NULL, has_image = 0 WHERE has_image = 1 AND created_at < ?').run(sqlTime(t - KEEP_MS));
    db.prepare('DELETE FROM screenshot_requests WHERE created_at < ?').run(sqlTime(t - 90 * 86400e3));
  }

  async function request(nodeId, actor) {
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (!node) throw new ShotError('Máquina não encontrada.', 404);
    if (!node.online) throw new ShotError('A máquina está offline.', 409);
    const ip = (node.ipAddresses || []).find((a) => a.includes('.'));
    if (!ip) throw new ShotError('A máquina não tem IP na rede.', 404);
    sweep();
    const open = db.prepare("SELECT id FROM screenshot_requests WHERE node_id = ? AND status = 'pendente'").get(String(node.id));
    if (open) throw new ShotError('Já há um pedido de print aberto para esta máquina: espere a resposta da loja.', 409);
    const info = db.prepare(`INSERT INTO screenshot_requests (node_id, node_name, network, ip, requested_by, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pendente')`).run(String(node.id), node.givenName || node.name, node.user?.name || '', ip, String(actor || ''), sqlTime(now()));
    return get(info.lastInsertRowid);
  }

  function get(id) {
    sweep();
    const r = db.prepare('SELECT * FROM screenshot_requests WHERE id = ?').get(Number(id));
    if (!r) throw new ShotError('Pedido não encontrado.', 404);
    return toDto(r);
  }

  function list(nodeId, limit = 10) {
    sweep();
    return db.prepare('SELECT * FROM screenshot_requests WHERE node_id = ? ORDER BY id DESC LIMIT ?').all(String(nodeId), limit).map(toDto);
  }

  function image(id) {
    sweep();
    const r = db.prepare('SELECT image, mime FROM screenshot_requests WHERE id = ? AND has_image = 1').get(Number(id));
    if (!r || !r.image) throw new ShotError('Imagem não encontrada (ou já apagada depois de 7 dias).', 404);
    return { data: Buffer.from(r.image), mime: r.mime };
  }

  /** O app pergunta (a cada minuto): há pedido de print para esta máquina? Entrega uma vez. */
  async function orderFor(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return null;
    if (!db.prepare("SELECT 1 FROM screenshot_requests WHERE status = 'pendente' AND delivered_at IS NULL LIMIT 1").get()) return null;
    const t = now();
    const r = db.prepare("SELECT * FROM screenshot_requests WHERE ip = ? AND status = 'pendente' AND delivered_at IS NULL AND created_at >= ? ORDER BY id LIMIT 1")
      .get(String(ip), sqlTime(t - DELIVER_WINDOW_MS));
    if (!r) return null;
    const node = (await hs.listNodes()).find((x) => x.online && String(x.id) === r.node_id && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    db.prepare('UPDATE screenshot_requests SET delivered_at = ? WHERE id = ?').run(sqlTime(t), r.id);
    return { id: r.id, by: r.requested_by, seconds: SHOT_ANSWER_S };
  }

  /**
   * Resposta do app: { id, ok: true, image (base64), user } ou { id, ok: false, reason: 'recusou' | 'sem_resposta', user }.
   * Só vale para pedido entregue a este IP há menos de 3 minutos. Devolve o pedido atualizado ou null.
   */
  function answer(ip, body) {
    const b = body || {};
    const r = db.prepare("SELECT * FROM screenshot_requests WHERE id = ? AND ip = ? AND status = 'pendente' AND delivered_at IS NOT NULL")
      .get(Number(b.id), String(ip || ''));
    if (!r) return null;
    const t = now();
    if (t - Date.parse(isoTime(r.delivered_at)) > UPLOAD_WINDOW_MS) return null;
    const user = cleanUser(b.user);
    if (b.ok === true) {
      const buf = Buffer.from(String(b.image || ''), 'base64');
      const mime = imageType(buf);
      if (!mime || buf.length > SHOT_MAX_BYTES) return null;
      db.prepare("UPDATE screenshot_requests SET status = 'enviado', answered_at = ?, win_user = ?, image = ?, mime = ?, has_image = 1 WHERE id = ?")
        .run(sqlTime(t), user, buf, mime, r.id);
    } else {
      const status = b.reason === 'sem_resposta' ? 'sem_resposta' : 'recusado';
      db.prepare('UPDATE screenshot_requests SET status = ?, answered_at = ?, win_user = ? WHERE id = ?').run(status, sqlTime(t), user, r.id);
    }
    return get(r.id);
  }

  return { request, get, list, image, orderFor, answer, sweep };
}
