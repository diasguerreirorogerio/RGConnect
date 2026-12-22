// Ações rápidas na máquina da loja: limpar a fila de impressão e reiniciar um serviço que o administrador cadastrou na rede
// (ex.: o serviço do PDV ou do ERP).
//
// Regras (aprovadas pelo Rogério): administrador e técnico pedem; só os serviços cadastrados pelo administrador para a rede (e a fila
// de impressão, que é o serviço Spooler) podem ser reiniciados. O app roda sem administrador: na primeira vez, alguém na loja aceita o
// UAC uma vez para o app criar uma tarefa do Windows que só sabe fazer estas ações, e só com os serviços que o painel mandou naquele
// momento. O registro guarda quem pediu e o resultado (informado pelo app).
//
// O app se identifica só pelo IP da VPN que informa: um app falso poderia mentir sobre o resultado de um pedido aberto, nunca fazer
// uma ação em outra máquina. O resultado só é aceito para um pedido entregue àquele IP há menos de 15 minutos.

import { sqlTime, isoTime } from './sessions-log.js';

export const QUICK_ACTIONS = { fila_impressao: 'Limpar a fila de impressão', servico: 'Reiniciar o serviço' };
export const MAX_SERVICES = 10;
const SERVICE_RE = /^[A-Za-z0-9_$][A-Za-z0-9 _.$-]{0,79}$/;
const DELIVER_WINDOW_MS = 10 * 60e3;   // pedido que a máquina não busca em 10 minutos (sem o app 1.18) vence
const RESULT_WINDOW_MS = 15 * 60e3;    // depois de entregue, o app tem 15 minutos para contar o resultado
const IPV4_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

export class QuickError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/**
 * Lista de serviços que a equipe pode reiniciar numa rede (nomes do serviço no Windows, como aparecem em services.msc > Nome do
 * serviço). Aceita texto separado por vírgula, ponto e vírgula ou linha, ou uma lista. Devolve o texto normalizado ("A, B").
 */
export function parseServices(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[,;\n]/);
  const out = [];
  for (const raw of list) {
    const s = String(raw ?? '').trim();
    if (!s) continue;
    if (!SERVICE_RE.test(s)) throw new QuickError(`Nome de serviço inválido: "${s.slice(0, 40)}". Use o nome do serviço do Windows (letras, números, espaço, ponto, hífen, sublinhado ou $).`);
    if (s.toLowerCase() === 'spooler') continue;   // a fila de impressão já é uma ação própria
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  if (out.length > MAX_SERVICES) throw new QuickError(`No máximo ${MAX_SERVICES} serviços por rede.`);
  return out.join(', ');
}

const splitServices = (text) => String(text || '').split(',').map((s) => s.trim()).filter(Boolean);

const cleanDetail = (u) => String(u || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);

const toDto = (r) => ({
  id: r.id, nodeId: r.node_id, name: r.node_name, network: r.network, action: r.action, service: r.service || null,
  label: r.action === 'servico' ? `Reiniciar o serviço ${r.service}` : QUICK_ACTIONS[r.action],
  by: r.requested_by, createdAt: isoTime(r.created_at), status: r.status,
  deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null, finishedAt: r.finished_at ? isoTime(r.finished_at) : null,
  detail: r.detail || null,
});

export function createQuickActions({ db, hs, now = () => Date.now() }) {
  function sweep() {
    const t = now();
    db.prepare("UPDATE quick_actions SET status = 'vencido' WHERE status = 'pendente' AND delivered_at IS NULL AND created_at < ?").run(sqlTime(t - DELIVER_WINDOW_MS));
    db.prepare("UPDATE quick_actions SET status = 'sem_resultado' WHERE status = 'pendente' AND delivered_at IS NOT NULL AND delivered_at < ?").run(sqlTime(t - RESULT_WINDOW_MS));
    db.prepare('DELETE FROM quick_actions WHERE created_at < ?').run(sqlTime(t - 400 * 86400e3));
  }

  /** Serviços cadastrados para a rede (lista). */
  function servicesOf(networkName) {
    const r = db.prepare('SELECT quick_services FROM networks WHERE name = ?').get(String(networkName || ''));
    return r ? splitServices(r.quick_services) : [];
  }

  async function request(nodeId, { action, service, actor }) {
    const a = String(action || '');
    if (!Object.hasOwn(QUICK_ACTIONS, a)) throw new QuickError('Ação inválida.');
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (!node) throw new QuickError('Máquina não encontrada.', 404);
    if (!node.online) throw new QuickError('A máquina está offline.', 409);
    const ip = (node.ipAddresses || []).find((x) => x.includes('.'));
    if (!ip) throw new QuickError('A máquina não tem IP na rede.', 404);
    const network = node.user?.name || '';
    let svc = '';
    if (a === 'servico') {
      svc = servicesOf(network).find((s) => s.toLowerCase() === String(service || '').trim().toLowerCase()) || '';
      if (!svc) throw new QuickError('Este serviço não está cadastrado para a rede. O administrador cadastra na configuração da rede.', 403);
    }
    sweep();
    const open = db.prepare("SELECT id FROM quick_actions WHERE node_id = ? AND status = 'pendente'").get(String(node.id));
    if (open) throw new QuickError('Já há uma ação em andamento nesta máquina: espere o resultado.', 409);
    const info = db.prepare(`INSERT INTO quick_actions (node_id, node_name, network, ip, action, service, requested_by, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendente')`).run(String(node.id), node.givenName || node.name, network, ip, a, svc, String(actor || ''), sqlTime(now()));
    return get(info.lastInsertRowid);
  }

  function get(id) {
    sweep();
    const r = db.prepare('SELECT * FROM quick_actions WHERE id = ?').get(Number(id));
    if (!r) throw new QuickError('Ação não encontrada.', 404);
    return toDto(r);
  }

  function list(nodeId, limit = 10) {
    sweep();
    return db.prepare('SELECT * FROM quick_actions WHERE node_id = ? ORDER BY id DESC LIMIT ?').all(String(nodeId), limit).map(toDto);
  }

  /**
   * O app pergunta (a cada minuto): há ação para esta máquina? Entrega uma vez, junto com a lista de serviços da rede (o app usa a
   * lista para preparar a tarefa do Windows, que só reinicia esses serviços).
   */
  async function orderFor(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return null;
    if (!db.prepare("SELECT 1 FROM quick_actions WHERE status = 'pendente' AND delivered_at IS NULL LIMIT 1").get()) return null;
    const t = now();
    const r = db.prepare("SELECT * FROM quick_actions WHERE ip = ? AND status = 'pendente' AND delivered_at IS NULL AND created_at >= ? ORDER BY id LIMIT 1")
      .get(String(ip), sqlTime(t - DELIVER_WINDOW_MS));
    if (!r) return null;
    const node = (await hs.listNodes()).find((x) => x.online && String(x.id) === r.node_id && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    db.prepare('UPDATE quick_actions SET delivered_at = ? WHERE id = ?').run(sqlTime(t), r.id);
    return { id: r.id, action: r.action, service: r.service || null, by: r.requested_by, services: servicesOf(r.network) };
  }

  /**
   * Resultado do app: { id, status: 'feito' | 'falhou' | 'sem_preparo', detail }. Só vale para pedido entregue a este IP há menos
   * de 15 minutos. Devolve o pedido atualizado ou null.
   */
  function report(ip, body) {
    const b = body || {};
    const r = db.prepare("SELECT * FROM quick_actions WHERE id = ? AND ip = ? AND status = 'pendente' AND delivered_at IS NOT NULL")
      .get(Number(b.id), String(ip || ''));
    if (!r) return null;
    const t = now();
    if (t - Date.parse(isoTime(r.delivered_at)) > RESULT_WINDOW_MS) return null;
    const status = ['feito', 'falhou', 'sem_preparo'].includes(b.status) ? b.status : 'falhou';
    db.prepare('UPDATE quick_actions SET status = ?, finished_at = ?, detail = ? WHERE id = ?').run(status, sqlTime(t), cleanDetail(b.detail), r.id);
    return get(r.id);
  }

  return { request, get, list, orderFor, report, servicesOf, sweep };
}
