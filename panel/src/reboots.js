// Reiniciar uma máquina pelo painel, agora ou num horário marcado (até 7 dias à frente). Só administrador e técnico.
//
// Na hora marcada, o app da máquina (1.15+) recebe o pedido na consulta de cada minuto e mostra um aviso por cima das outras
// janelas com uma contagem de 5 minutos. A pessoa na loja pode adiar UMA vez por 15 minutos (o painel guarda o novo horário e
// entrega de novo, sem o botão de adiar) ou reiniciar na hora. O app avisa o painel quando adia e quando começa a reiniciar.
// Pedido que não foi entregue até 1 hora depois do horário (máquina desligada) vence sozinho.
//
// O app se identifica só pelo IP da VPN que informa: um app falso poderia "gastar" o pedido, nunca reiniciar a máquina real.

import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';

export const REBOOT_MAX_DAYS = 7;
export const REBOOT_COUNTDOWN_S = 300;
export const REBOOT_POSTPONE_MIN = 15;
const EXPIRE_MS = 60 * 60e3;
const IPV4_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export class RebootError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const brasilia = (ms) => new Date(ms).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const toDto = (r) => ({
  id: r.id, nodeId: r.node_id, name: r.node_name, network: r.network, by: r.requested_by, at: isoTime(r.run_at),
  createdAt: isoTime(r.created_at), status: r.status, postponed: !!r.postponed,
  deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null, rebootingAt: r.rebooting_at ? isoTime(r.rebooting_at) : null,
});

export function createReboots({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const send = (html) => { if (alerts?.enabled) alerts.send(html, { kind: 'reinicio' }).catch((e) => log.error(`Aviso de reinício: ${e.message}`)); };

  /** Pede para reiniciar. `at` vazio = agora; senão um instante ISO até 7 dias à frente. Substitui um pedido aberto da mesma máquina. */
  async function request(nodeId, { at, actor }) {
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (!node) throw new RebootError('Máquina não encontrada.', 404);
    const ip = (node.ipAddresses || []).find((a) => a.includes('.'));
    if (!ip) throw new RebootError('A máquina não tem IP na rede.', 404);
    const t = now();
    let runAt = t;
    if (at) {
      runAt = Date.parse(String(at));
      if (!Number.isFinite(runAt)) throw new RebootError('Horário inválido.');
      if (runAt < t - 60e3) throw new RebootError('Esse horário já passou.');
      if (runAt > t + REBOOT_MAX_DAYS * 86400e3) throw new RebootError(`Dá para marcar até ${REBOOT_MAX_DAYS} dias à frente.`);
      runAt = Math.max(runAt, t);
    }
    const name = node.givenName || node.name;
    const network = node.user?.name || '';
    db.prepare("UPDATE reboot_requests SET status = 'substituido' WHERE node_id = ? AND status = 'pendente'").run(String(node.id));
    const info = db.prepare(`INSERT INTO reboot_requests (node_id, node_name, network, ip, requested_by, created_at, run_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pendente')`).run(String(node.id), name, network, ip, String(actor || ''), sqlTime(t), sqlTime(runAt));
    const net = db.prepare('SELECT display_name FROM networks WHERE name = ?').get(network);
    const quando = runAt - t < 90e3 ? 'agora' : `em ${brasilia(runAt)} (Brasília)`;
    send(`🔄 <b>${escHtml(actor)}</b> pediu para reiniciar <b>${escHtml(name)}</b> (${escHtml(net?.display_name || network)}) ${quando}. A loja vê um aviso de 5 minutos antes.`);
    return { ...toDto(db.prepare('SELECT * FROM reboot_requests WHERE id = ?').get(info.lastInsertRowid)), online: !!node.online };
  }

  function cancel(id, actor) {
    const r = db.prepare("SELECT * FROM reboot_requests WHERE id = ? AND status = 'pendente'").get(Number(id));
    if (!r) throw new RebootError('Não há pedido de reinício aberto com esse número.', 404);
    db.prepare("UPDATE reboot_requests SET status = 'cancelado' WHERE id = ?").run(r.id);
    if (r.delivered_at) send(`⏹️ <b>${escHtml(actor)}</b> cancelou o reinício de <b>${escHtml(r.node_name)}</b>, mas o aviso já tinha aparecido na tela: se a contagem estiver correndo, a máquina pode reiniciar mesmo assim.`);
    return { ...toDto(r), status: 'cancelado', wasDelivered: !!r.delivered_at };
  }

  /** Pedido aberto de cada máquina (para a lista de membros). */
  function pendingByNode() {
    return new Map(db.prepare("SELECT * FROM reboot_requests WHERE status = 'pendente'").all().map((r) => [r.node_id, toDto(r)]));
  }

  /** O app pergunta (a cada minuto): há reinício para esta máquina agora? Entrega uma vez; adiado entrega de novo sem o "adiar". */
  async function orderFor(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return null;
    if (!db.prepare("SELECT 1 FROM reboot_requests WHERE status = 'pendente' AND delivered_at IS NULL LIMIT 1").get()) return null;
    const t = now();
    const r = db.prepare("SELECT * FROM reboot_requests WHERE ip = ? AND status = 'pendente' AND delivered_at IS NULL AND run_at <= ? ORDER BY id DESC LIMIT 1")
      .get(String(ip), sqlTime(t));
    if (!r) return null;
    const node = (await hs.listNodes()).find((x) => x.online && String(x.id) === r.node_id && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    db.prepare('UPDATE reboot_requests SET delivered_at = ? WHERE id = ?').run(sqlTime(t), r.id);
    return { id: r.id, by: r.requested_by, seconds: REBOOT_COUNTDOWN_S, canPostpone: !r.postponed };
  }

  /** O app conta o que aconteceu: 'adiado' (uma vez, 15 minutos) ou 'reiniciando'. Só vale do IP da máquina do pedido. */
  async function report(ip, { id, event }) {
    const r = db.prepare("SELECT * FROM reboot_requests WHERE id = ? AND ip = ? AND status = 'pendente' AND delivered_at IS NOT NULL").get(Number(id), String(ip || ''));
    if (!r) return null;
    const t = now();
    if (event === 'adiado' && !r.postponed) {
      db.prepare('UPDATE reboot_requests SET postponed = 1, delivered_at = NULL, run_at = ? WHERE id = ?').run(sqlTime(t + REBOOT_POSTPONE_MIN * 60e3), r.id);
      send(`⏸️ A loja adiou o reinício de <b>${escHtml(r.node_name)}</b> por ${REBOOT_POSTPONE_MIN} minutos (pedido de ${escHtml(r.requested_by)}).`);
      return 'adiado';
    }
    if (event === 'reiniciando') {
      db.prepare("UPDATE reboot_requests SET status = 'reiniciando', rebooting_at = ? WHERE id = ?").run(sqlTime(t), r.id);
      send(`🔄 <b>${escHtml(r.node_name)}</b> está reiniciando agora (pedido de ${escHtml(r.requested_by)}).`);
      return 'reiniciando';
    }
    return null;
  }

  /** Pedidos que não foram entregues até 1 hora depois do horário vencem. Roda a cada minuto. */
  function sweep() {
    const t = now();
    const old = db.prepare("SELECT * FROM reboot_requests WHERE status = 'pendente' AND delivered_at IS NULL AND run_at < ?").all(sqlTime(t - EXPIRE_MS));
    for (const r of old) {
      db.prepare("UPDATE reboot_requests SET status = 'vencido' WHERE id = ?").run(r.id);
      send(`⌛ O reinício de <b>${escHtml(r.node_name)}</b> marcado para ${escHtml(brasilia(Date.parse(isoTime(r.run_at))))} venceu: a máquina não estava ligada com o app.`);
    }
    // entregue há mais de 1 hora sem notícia do app: fecha (o app pode ter reiniciado sem conseguir avisar)
    db.prepare("UPDATE reboot_requests SET status = 'sem_resposta' WHERE status = 'pendente' AND delivered_at IS NOT NULL AND delivered_at < ?").run(sqlTime(t - EXPIRE_MS));
    db.prepare('DELETE FROM reboot_requests WHERE created_at < ?').run(sqlTime(t - 90 * 86400e3));
    return old.map(toDto);
  }

  return { request, cancel, pendingByNode, orderFor, report, sweep };
}
