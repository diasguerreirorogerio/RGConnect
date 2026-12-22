// Autorização da loja antes do acesso: com a opção ligada na rede, a equipe só abre a Área de Trabalho Remota ou a tela pelo
// navegador depois que alguém na máquina clica em "Permitir".
//
// Regras (aprovadas pelo Rogério): opção por rede, desligada por padrão. A loja tem até 2 minutos para responder depois que o app
// recebe o pedido; o aceite fica no registro com o usuário do Windows. Numa emergência o administrador pula a etapa informando o
// motivo (vai para o registro e para o Telegram). O print da tela já exige o "Enviar" da loja, que vale como autorização.
// A conta cliente (a própria loja) não precisa pedir.
//
// Limite que deve ser dito: isto é um aviso com registro, não um bloqueio da VPN. O aceite vem do app (autodeclarado, identificado
// só pelo IP da VPN) e quem já está no PC de suporte consegue abrir o RDP direto pelo IP. O que o painel garante é que o arquivo
// .rdp e o link da tela só saem com um aceite (ou um pulo do administrador) daquela máquina, daquela pessoa, para aquele tipo de acesso.

import { sqlTime, isoTime } from './sessions-log.js';

export const CONSENT_ANSWER_S = 120;          // tempo que a loja tem para responder, contado quando o app recebe o pedido
const DELIVER_WINDOW_MS = 2 * 60e3;           // pedido que o app não buscou em 2 minutos (máquina sem o app 1.17) fica sem resposta
const ANSWER_WINDOW_MS = CONSENT_ANSWER_S * 1000 + 60e3;   // resposta aceita até 3 minutos depois da entrega (folga para a rede)
const USE_WINDOW_MS = 10 * 60e3;              // depois do aceite, quem pediu tem 10 minutos para abrir o acesso (uma vez)
const IPV4_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
export const CONSENT_KINDS = { rdp: 'Área de Trabalho Remota', tela: 'tela pelo navegador' };
// como a pergunta aparece na máquina: "O suporte (fulano) quer acessar este computador <frase>. Permitir?"
const ASK_PHRASE = { rdp: 'pela Área de Trabalho Remota', tela: 'pela Área de Trabalho Remota, no navegador' };

export class ConsentError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const cleanText = (u, max) => String(u || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Motivo do pulo de emergência (obrigatório, 5 a 200 caracteres). */
export function cleanSkipReason(v) {
  const s = cleanText(v, 200);
  if (s.length < 5) throw new ConsentError('Informe por que vai pular a autorização da loja (pelo menos 5 letras).');
  return s;
}

const toDto = (r) => ({
  id: r.id, nodeId: r.node_id, name: r.node_name, network: r.network, kind: r.kind, by: r.requested_by, reason: r.reason,
  createdAt: isoTime(r.created_at), status: r.status,
  deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null, answeredAt: r.answered_at ? isoTime(r.answered_at) : null,
  windowsUser: r.win_user || null, skipReason: r.skip_reason || null, usedAt: r.used_at ? isoTime(r.used_at) : null,
});

export function createConsents({ db, hs, now = () => Date.now() }) {
  function sweep() {
    const t = now();
    db.prepare("UPDATE consent_requests SET status = 'sem_resposta' WHERE status = 'pendente' AND delivered_at IS NULL AND created_at < ?").run(sqlTime(t - DELIVER_WINDOW_MS));
    db.prepare("UPDATE consent_requests SET status = 'sem_resposta' WHERE status = 'pendente' AND delivered_at IS NOT NULL AND delivered_at < ?").run(sqlTime(t - ANSWER_WINDOW_MS));
    db.prepare('DELETE FROM consent_requests WHERE created_at < ?').run(sqlTime(t - 400 * 86400e3));
  }

  /** A rede desta máquina exige o aceite da loja? */
  function requiredFor(networkName) {
    const r = db.prepare('SELECT require_consent FROM networks WHERE name = ?').get(String(networkName || ''));
    return !!(r && r.require_consent);
  }

  async function nodeOf(nodeId) {
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (!node) throw new ConsentError('Máquina não encontrada.', 404);
    const ip = (node.ipAddresses || []).find((a) => a.includes('.'));
    if (!ip) throw new ConsentError('A máquina não tem IP na rede.', 404);
    return { node, ip, name: node.givenName || node.name, network: node.user?.name || '' };
  }

  const kindOf = (k) => {
    if (!Object.hasOwn(CONSENT_KINDS, String(k))) throw new ConsentError('Tipo de acesso inválido.');
    return String(k);
  };

  /** Pede o aceite da loja. Devolve { required: false } quando a rede não exige. */
  async function request(nodeId, { kind, actor, reason = '' }) {
    const k = kindOf(kind);
    const { node, ip, name, network } = await nodeOf(nodeId);
    if (!requiredFor(network)) return { required: false };
    if (!node.online) throw new ConsentError('A máquina está offline: a loja não tem como autorizar agora.', 409);
    sweep();
    const open = db.prepare("SELECT id, requested_by FROM consent_requests WHERE node_id = ? AND status = 'pendente'").get(String(node.id));
    // a mesma pessoa pedindo de novo (fechou a janela, mudou o motivo) cancela o pedido anterior; outra pessoa espera
    if (open && open.requested_by !== String(actor || '')) throw new ConsentError('Já há um pedido de autorização aberto para esta máquina: espere a resposta da loja.', 409);
    if (open) db.prepare("UPDATE consent_requests SET status = 'cancelado', answered_at = ? WHERE id = ?").run(sqlTime(now()), open.id);
    const info = db.prepare(`INSERT INTO consent_requests (node_id, node_name, network, ip, kind, requested_by, reason, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendente')`).run(String(node.id), name, network, ip, k, String(actor || ''), cleanText(reason, 200), sqlTime(now()));
    return { required: true, ...get(info.lastInsertRowid) };
  }

  /** Emergência: o administrador pula o aceite informando o motivo. */
  async function skip(nodeId, { kind, actor, reason = '', skipReason }) {
    const k = kindOf(kind);
    const why = cleanSkipReason(skipReason);
    const { node, ip, name, network } = await nodeOf(nodeId);
    if (!requiredFor(network)) throw new ConsentError('Esta rede não exige a autorização da loja.', 409);
    sweep();
    const t = sqlTime(now());
    db.prepare("UPDATE consent_requests SET status = 'cancelado', answered_at = ? WHERE node_id = ? AND status = 'pendente'").run(t, String(node.id));
    const info = db.prepare(`INSERT INTO consent_requests (node_id, node_name, network, ip, kind, requested_by, reason, created_at, answered_at, status, skip_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pulado', ?)`).run(String(node.id), name, network, ip, k, String(actor || ''), cleanText(reason, 200), t, t, why);
    return get(info.lastInsertRowid);
  }

  function get(id) {
    sweep();
    const r = db.prepare('SELECT * FROM consent_requests WHERE id = ?').get(Number(id));
    if (!r) throw new ConsentError('Pedido de autorização não encontrado.', 404);
    return toDto(r);
  }

  function list(nodeId, limit = 10) {
    sweep();
    return db.prepare('SELECT * FROM consent_requests WHERE node_id = ? ORDER BY id DESC LIMIT ?').all(String(nodeId), limit).map(toDto);
  }

  /**
   * Antes de entregar o .rdp ou o link da tela numa rede que exige aceite: confere que o pedido é desta máquina, deste tipo, de
   * quem está pedindo, foi permitido (ou pulado) há menos de 10 minutos e não foi usado. Marca como usado.
   */
  function use(id, { nodeId, kind, actor }) {
    sweep();
    const r = db.prepare('SELECT * FROM consent_requests WHERE id = ?').get(Number(id));
    if (!r || r.node_id !== String(nodeId) || r.kind !== String(kind) || r.requested_by !== String(actor || '')) {
      throw new ConsentError('Esta loja exige autorização antes do acesso: peça a autorização e espere o Permitir.', 403);
    }
    if (r.status !== 'permitido' && r.status !== 'pulado') throw new ConsentError('A loja ainda não permitiu este acesso.', 403);
    if (r.used_at) throw new ConsentError('Esta autorização já foi usada: peça outra.', 403);
    if (now() - Date.parse(isoTime(r.answered_at)) > USE_WINDOW_MS) throw new ConsentError('A autorização venceu (vale 10 minutos): peça outra.', 403);
    db.prepare('UPDATE consent_requests SET used_at = ? WHERE id = ?').run(sqlTime(now()), r.id);
    return toDto({ ...r, used_at: sqlTime(now()) });
  }

  /** O app pergunta (a cada minuto): há pedido de autorização para esta máquina? Entrega uma vez. */
  async function orderFor(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return null;
    if (!db.prepare("SELECT 1 FROM consent_requests WHERE status = 'pendente' AND delivered_at IS NULL LIMIT 1").get()) return null;
    const t = now();
    const r = db.prepare("SELECT * FROM consent_requests WHERE ip = ? AND status = 'pendente' AND delivered_at IS NULL AND created_at >= ? ORDER BY id LIMIT 1")
      .get(String(ip), sqlTime(t - DELIVER_WINDOW_MS));
    if (!r) return null;
    const node = (await hs.listNodes()).find((x) => x.online && String(x.id) === r.node_id && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    db.prepare('UPDATE consent_requests SET delivered_at = ? WHERE id = ?').run(sqlTime(t), r.id);
    return { id: r.id, by: r.requested_by, kind: r.kind, what: ASK_PHRASE[r.kind], reason: r.reason, seconds: CONSENT_ANSWER_S };
  }

  /**
   * Resposta do app: { id, ok: true | false, reason: 'negou' | 'sem_resposta', user }. Só vale para pedido entregue a este IP há
   * menos de 3 minutos. Devolve o pedido atualizado ou null.
   */
  function answer(ip, body) {
    const b = body || {};
    const r = db.prepare("SELECT * FROM consent_requests WHERE id = ? AND ip = ? AND status = 'pendente' AND delivered_at IS NOT NULL")
      .get(Number(b.id), String(ip || ''));
    if (!r) return null;
    const t = now();
    if (t - Date.parse(isoTime(r.delivered_at)) > ANSWER_WINDOW_MS) return null;
    const status = b.ok === true ? 'permitido' : b.reason === 'sem_resposta' ? 'sem_resposta' : 'negado';
    db.prepare('UPDATE consent_requests SET status = ?, answered_at = ?, win_user = ? WHERE id = ?').run(status, sqlTime(t), cleanText(b.user, 80), r.id);
    return get(r.id);
  }

  return { request, skip, get, list, use, orderFor, answer, requiredFor, sweep };
}
