// Relatório mensal por loja: uma página para imprimir ou salvar em PDF e mandar ao cliente.
//
// Junta, para uma rede e um mês (horário de Brasília): a disponibilidade de cada máquina (a mesma conta da tela Disponibilidade),
// os pedidos de ajuda do mês, os acessos abertos pelo painel com o motivo informado pela equipe e as conexões que chegaram às
// máquinas da loja (informadas pelo app, autodeclaradas).
// A equipe vê o detalhe; a conta cliente vê só as próprias redes, com os números dos pedidos de ajuda e das conexões, sem o texto
// dos pedidos nem os nomes de quem conectou. Dos acessos com motivo, o cliente vê quando, a máquina e o motivo, sem o nome de quem acessou.
import { availabilityReport, monthRange } from './availability.js';
import { sqlTime, isoTime } from './sessions-log.js';
import { createAccessReasons } from './access-reasons.js';

const MAX_ITEMS = 200;

export function monthlyReport(db, { network, nodes, month, nowMs = Date.now(), staff = false }) {
  const av = availabilityReport(db, { networks: [network], nodes, month, nowMs });
  const net = av.networks[0];
  const { from, to, complete } = monthRange(month, nowMs);
  // mês em andamento: vale até agora, inclusive o que aconteceu neste segundo
  const range = [sqlTime(from), complete ? sqlTime(to) : '9999-12-31 23:59:59'];

  // pedidos de ajuda feitos no mês
  const helpRows = db.prepare(`SELECT * FROM help_requests WHERE network = ? AND created_at >= ? AND created_at < ? ORDER BY id`)
    .all(network.name, ...range);
  const resolved = helpRows.filter((r) => r.handled_at);
  const help = {
    total: helpRows.length,
    resolved: resolved.length,
    open: helpRows.length - resolved.length,
  };
  if (staff) {
    help.items = helpRows.slice(0, MAX_ITEMS).map((r) => ({
      at: isoTime(r.created_at), name: r.node_name, text: r.text,
      handledAt: r.handled_at ? isoTime(r.handled_at) : null, handledBy: r.handled_by || null,
    }));
  }

  // conexões que chegaram às máquinas da loja no mês (informadas pelo app)
  const connRows = db.prepare(`SELECT * FROM peer_sessions WHERE dst_network = ? AND started_at >= ? AND started_at < ? ORDER BY started_at`)
    .all(network.name, ...range);
  const secs = (r) => Math.max(0, Math.round((Date.parse(isoTime(r.ended_at)) - Date.parse(isoTime(r.started_at))) / 1000));
  const sessions = { count: connRows.length, seconds: connRows.reduce((s, r) => s + secs(r), 0), selfReported: true };
  if (staff) {
    sessions.items = connRows.slice(0, MAX_ITEMS).map((r) => ({
      at: isoTime(r.started_at), from: r.src_name || r.src_ip, fromNetwork: r.src_network, to: r.dst_name || r.dst_ip, seconds: secs(r),
    }));
  }

  // acessos abertos pelo painel (Área de Trabalho Remota) com o motivo informado
  const reasonRows = createAccessReasons(db).between(network.name, ...range);
  const reasons = {
    count: reasonRows.length,
    items: reasonRows.slice(0, MAX_ITEMS).map((r) => ({ at: r.at, name: r.name, reason: r.reason, ...(staff ? { by: r.actor } : {}) })),
  };

  return {
    month: av.month, from: av.from, to: av.to, complete: av.complete, historyStart: av.historyStart,
    generatedAt: new Date(nowMs).toISOString(), staff,
    network: { id: network.id, displayName: network.displayName },
    availability: {
      pct: net.pct, drops: net.drops,
      machines: net.machines.map((m) => ({
        name: m.name, pct: m.pct, drops: m.drops, longestOffline: m.longestOffline, partial: m.partial, measuredFrom: m.measuredFrom,
      })),
    },
    help,
    reasons,
    sessions,
  };
}
