// Motivo do acesso: quem da equipe abre a Área de Trabalho Remota de uma máquina informa o porquê.
//
// O motivo vai para o registro de atividades e para o relatório mensal da loja. A conta cliente acessa as próprias máquinas
// sem precisar informar motivo (se informar, fica registrado do mesmo jeito). No relatório, o cliente vê quando, em qual
// máquina e o motivo, sem o nome de quem acessou (como já acontece com as conexões).

export const REASON_MIN = 3;
export const REASON_MAX = 200;
const KEEP_DAYS = 400;              // mais de um ano: dá para tirar o relatório do mesmo mês do ano anterior
const SUGGESTIONS = ['Atualização do sistema', 'Problema na impressora', 'Erro na emissão de nota', 'Pedido da loja', 'Manutenção'];

export class ReasonError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Limpa o motivo: uma linha só, sem caracteres de controle, espaços repetidos viram um. Vazio devolve ''. */
export function cleanReason(text) {
  if (text === null || text === undefined) return '';
  if (typeof text !== 'string') throw new ReasonError('O motivo precisa ser um texto.');
  const t = text
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return '';
  const n = [...t].length;
  if (n < REASON_MIN) throw new ReasonError(`Escreva o motivo com pelo menos ${REASON_MIN} letras.`);
  if (n > REASON_MAX) throw new ReasonError(`O motivo pode ter no máximo ${REASON_MAX} caracteres.`);
  return t;
}

const sqlNow = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const iso = (s) => String(s).replace(' ', 'T') + 'Z';

export function createAccessReasons(db, { now = () => Date.now() } = {}) {
  return {
    /** Grava um acesso com motivo. kind: 'rdp' (por enquanto o único jeito de conectar pelo painel). */
    record({ actor, kind = 'rdp', nodeId, nodeName, network, reason }) {
      db.prepare(`INSERT INTO access_reasons (at, actor, kind, node_id, node_name, network, reason) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(sqlNow(now()), String(actor || ''), String(kind), String(nodeId || ''), String(nodeName || ''), String(network || ''), String(reason || ''));
      db.prepare('DELETE FROM access_reasons WHERE at < ?').run(sqlNow(now() - KEEP_DAYS * 86400e3));
    },
    /** Motivos que esta pessoa usou por último (sem repetir), seguidos das sugestões padrão: alimentam a lista da caixa de motivo. */
    suggestions(actor, limit = 8) {
      const mine = db.prepare(`SELECT reason, MAX(id) AS last FROM access_reasons WHERE actor = ? AND reason <> '' GROUP BY reason ORDER BY last DESC LIMIT ?`)
        .all(String(actor || ''), limit).map((r) => r.reason);
      const seen = new Set(mine.map((r) => r.toLowerCase()));
      return [...mine, ...SUGGESTIONS.filter((s) => !seen.has(s.toLowerCase()))].slice(0, limit + SUGGESTIONS.length);
    },
    /** Acessos de uma rede num intervalo [de, até) em texto SQL (UTC), do mais antigo para o mais novo. */
    between(network, fromSql, toSql) {
      return db.prepare(`SELECT * FROM access_reasons WHERE network = ? AND at >= ? AND at < ? ORDER BY id`)
        .all(String(network), fromSql, toSql)
        .map((r) => ({ at: iso(r.at), actor: r.actor, kind: r.kind, nodeId: r.node_id, name: r.node_name, reason: r.reason }));
    },
  };
}
