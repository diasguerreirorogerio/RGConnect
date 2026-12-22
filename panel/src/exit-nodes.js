// Navegar pela internet de uma loja: a rede de suporte usa uma máquina de loja como saída para a internet (exit node).
//
// Regras (escolhidas pelo dono do painel):
//  - Só um administrador liga, por máquina de loja (nunca uma máquina da rede de suporte). Vem desligado em todas.
//  - Cada liberação dura de 1 a 24 horas (4 por padrão) e desliga sozinha.
//  - Quem pode usar: só a rede de suporte. A política (policy.js) não dá a nenhuma loja o destino "internet", e as rotas de
//    saída (0.0.0.0/0 e ::/0) nunca entram nas regras das lojas; o suporte já alcança tudo ("*").
//  - O que decide é a aprovação das rotas de saída no Headscale, feita aqui. O app da loja só anuncia a saída enquanto o painel
//    diz que está liberado (e mostra isso na bandeja); um app que anunciasse por conta própria não ganharia nada sem a aprovação.

import { sqlTime, isoTime } from './sessions-log.js';

export const EXIT_ROUTES = ['0.0.0.0/0', '::/0'];
export const EXIT_DEFAULT_HOURS = 4;
export const EXIT_MAX_HOURS = 24;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

class ExitError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function createExitNodes({ db, hs, now = () => Date.now(), isClosed = () => false }) {
  const networkOf = (node) => db.prepare('SELECT id, name, display_name, is_support FROM networks WHERE name = ?').get(node.user?.name || '');
  const rowOf = (nodeId) => db.prepare('SELECT * FROM exit_nodes WHERE node_id = ?').get(String(nodeId));
  const nameOf = (node) => node.givenName || node.name || String(node.id);
  const withoutExit = (routes) => (routes || []).filter((r) => !EXIT_ROUTES.includes(r));

  async function findNode(nodeId) {
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (!node) throw new ExitError('Máquina não encontrada.', 404);
    return node;
  }

  /** Libera a saída pela máquina por `hours` horas (ou muda o fim, se já estava liberada). */
  async function enable(nodeId, hours, actor) {
    const h = hours === undefined || hours === null || hours === '' ? EXIT_DEFAULT_HOURS : Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > EXIT_MAX_HOURS) throw new ExitError(`Informe de 1 a ${EXIT_MAX_HOURS} horas.`);
    const node = await findNode(nodeId);
    const net = networkOf(node);
    if (!net) throw new ExitError('A máquina não pertence a uma rede do painel.');
    if (net.is_support) throw new ExitError('Só máquinas de lojas podem servir de saída para a internet, não as da rede de suporte.');
    if (isClosed(net.name)) throw new ExitError('Esta loja está fora do horário de acesso. Abra fora do horário primeiro, se precisar.', 409);
    const until = now() + h * 3600e3;
    const before = rowOf(node.id);
    db.prepare(`INSERT INTO exit_nodes (node_id, node_name, network, until, enabled_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET until = excluded.until, enabled_by = excluded.enabled_by, node_name = excluded.node_name`)
      .run(String(node.id), nameOf(node), net.name, sqlTime(until), String(actor || ''));
    try {
      await hs.setApprovedRoutes(node.id, [...new Set([...withoutExit(node.approvedRoutes), ...EXIT_ROUTES])]);
    } catch (e) {
      // não ficou aprovado no Headscale: o registro volta a ser o que era
      if (before) db.prepare('UPDATE exit_nodes SET until = ?, enabled_by = ? WHERE node_id = ?').run(before.until, before.enabled_by, before.node_id);
      else db.prepare('DELETE FROM exit_nodes WHERE node_id = ?').run(String(node.id));
      throw e;
    }
    return { id: String(node.id), name: nameOf(node), network: net.display_name || net.name, until: isoTime(sqlTime(until)), extended: !!before };
  }

  async function removeApproval(node) {
    if ((node.approvedRoutes || []).some((r) => EXIT_ROUTES.includes(r))) await hs.setApprovedRoutes(node.id, withoutExit(node.approvedRoutes));
  }

  /** Desliga agora. */
  async function disable(nodeId) {
    const row = rowOf(nodeId);
    if (!row) throw new ExitError('A saída para a internet não está liberada nesta máquina.', 404);
    const node = (await hs.listNodes()).find((x) => String(x.id) === String(nodeId));
    if (node) await removeApproval(node);
    db.prepare('DELETE FROM exit_nodes WHERE node_id = ?').run(String(nodeId));
    const net = node ? networkOf(node) : null;
    return { id: String(nodeId), name: node ? nameOf(node) : row.node_name, network: net ? (net.display_name || net.name) : row.network };
  }

  /** Liberações vencidas (roda a cada minuto). Se o Headscale falhar, tenta de novo no minuto seguinte. */
  async function sweep() {
    const rows = db.prepare('SELECT * FROM exit_nodes').all();
    if (!rows.length) return [];
    const t = now();
    const nodes = await hs.listNodes();
    const ended = [];
    for (const row of rows) {
      const node = nodes.find((x) => String(x.id) === row.node_id);
      if (!node) {
        db.prepare('DELETE FROM exit_nodes WHERE node_id = ?').run(row.node_id);
        ended.push({ id: row.node_id, name: row.node_name, network: row.network, reason: 'removida' });
        continue;
      }
      const net = networkOf(node);
      // fora do horário de acesso da loja, a saída pela internet dela também para (ninguém de fora passa pela loja)
      const shut = !!net && isClosed(net.name);
      if (Date.parse(isoTime(row.until)) > t && !shut) continue;
      await removeApproval(node);
      db.prepare('DELETE FROM exit_nodes WHERE node_id = ?').run(row.node_id);
      ended.push({ id: row.node_id, name: nameOf(node), network: net ? (net.display_name || net.name) : row.network, reason: shut && Date.parse(isoTime(row.until)) > t ? 'fora_do_horario' : 'expirou' });
    }
    return ended;
  }

  /** Mapa node_id -> { until (ISO), by } das liberações em vigor. */
  function all() {
    const t = now();
    const out = new Map();
    for (const r of db.prepare('SELECT * FROM exit_nodes').all()) {
      const until = isoTime(r.until);
      if (Date.parse(until) > t) out.set(r.node_id, { until, by: r.enabled_by });
    }
    return out;
  }

  /** Para o app da própria máquina: até quando a saída está liberada (ISO) ou null. */
  async function forIp(ip) {
    if (!IPV4_RE.test(String(ip || ''))) return null;
    if (!db.prepare('SELECT 1 FROM exit_nodes LIMIT 1').get()) return null;   // nada liberado: nem consulta o Headscale
    const node = (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const r = all().get(String(node.id));
    return r ? r.until : null;
  }

  return { enable, disable, sweep, all, forIp };
}
