// Scripts aprovados (app 1.22+): biblioteca de scripts PowerShell que só o administrador cadastra, para rodar numa máquina ou em várias
// e ver a saída no painel.
//
// Regras (aprovadas pelo Rogério):
//  - só o administrador cadastra, muda e apaga; cada versão fica guardada (quem e quando) e no registro de atividades;
//  - sem parâmetro livre: o app roda o texto cadastrado, como está;
//  - roda como o usuário da máquina, sem janela; script marcado "precisa de administrador" abre o UAC na loja (alguém aceita);
//  - se a rede pede a autorização da loja, aparece na máquina "O suporte quer rodar o script X" e a loja aceita antes;
//  - administrador e técnico rodam numa máquina; em várias de uma vez, só o administrador; contas cliente não veem;
//  - até 5 minutos por execução; a saída (até 64 KB) fica guardada 90 dias.
//
// O pedido vai ao app na consulta de cada minuto (um por vez por máquina) com o texto e o SHA-256 dele. O app se identifica pelo IP da
// VPN (autodeclarado): um app falso poderia mentir sobre o resultado de um pedido entregue a ele, nunca rodar um script em outra máquina.
import crypto from 'node:crypto';
import { sqlTime, isoTime } from './sessions-log.js';

export const SCRIPT_NAME_MAX = 60;
export const SCRIPT_BODY_MAX = 8000;      // o app passa o script codificado na linha de comando do PowerShell (limite do Windows)
export const OUTPUT_MAX = 64 * 1024;
export const RUN_TIMEOUT_SEC = 300;
export const BULK_MAX = 200;
const DELIVER_WINDOW_MS = 30 * 60e3;      // pedido que a máquina não busca em 30 minutos vence
const RESULT_WINDOW_MS = 20 * 60e3;       // depois de entregue: até 5 min de execução + autorização + UAC
const KEEP_DAYS = 90;
const IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const STATUSES = ['feito', 'falhou', 'negou', 'sem_resposta', 'sem_uac', 'tempo_esgotado'];
export const RUN_STATUS = {
  pendente: 'esperando a máquina', entregue: 'rodando', feito: 'terminou', falhou: 'terminou com erro', negou: 'a loja não autorizou',
  sem_resposta: 'ninguém respondeu na loja', sem_uac: 'o administrador do Windows não foi aceito', tempo_esgotado: 'passou de 5 minutos e foi parado',
  vencido: 'a máquina não buscou o pedido (app 1.22+ ligado?)', sem_resultado: 'a máquina não mandou o resultado',
};

export class ScriptError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const cleanLine = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Texto do script: quebras de linha do Windows viram \n, sem caracteres de controle (menos tab), no máximo 8.000 caracteres. */
export function cleanBody(raw) {
  const s = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\s+$/, '');
  if (!s.trim()) throw new ScriptError('Escreva o script.');
  if (s.length > SCRIPT_BODY_MAX) throw new ScriptError(`Script com no máximo ${SCRIPT_BODY_MAX} caracteres.`);
  return s;
}

export function createScripts({ db, hs, now = () => Date.now() }) {
  const scriptDto = (r, withBody = true) => ({
    id: r.id, name: r.name, description: r.description, admin: !!r.needs_admin, version: r.version, updatedBy: r.updated_by,
    updatedAt: isoTime(r.updated_at), sha256: sha256(r.body), ...(withBody ? { body: r.body } : {}),
  });
  const runDto = (r) => ({
    id: r.id, scriptId: r.script_id, script: r.script_name, version: r.script_version, nodeId: r.node_id, name: r.node_name, network: r.network,
    by: r.requested_by, createdAt: isoTime(r.created_at), deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null,
    finishedAt: r.finished_at ? isoTime(r.finished_at) : null, status: r.status, statusText: RUN_STATUS[r.status] || r.status,
    exitCode: r.exit_code, output: r.output, windowsUser: r.win_user || null,
  });

  function sweep() {
    const t = now();
    db.prepare("UPDATE script_runs SET status = 'vencido' WHERE status = 'pendente' AND created_at < ?").run(sqlTime(t - DELIVER_WINDOW_MS));
    db.prepare("UPDATE script_runs SET status = 'sem_resultado' WHERE status = 'entregue' AND delivered_at < ?").run(sqlTime(t - RESULT_WINDOW_MS));
    db.prepare('DELETE FROM script_runs WHERE created_at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
  }

  const getScript = (id) => {
    const r = db.prepare('SELECT * FROM scripts WHERE id = ? AND deleted = 0').get(Number(id));
    if (!r) throw new ScriptError('Script não encontrado.', 404);
    return r;
  };

  function list() {
    return db.prepare('SELECT * FROM scripts WHERE deleted = 0 ORDER BY name COLLATE NOCASE').all().map((r) => scriptDto(r));
  }

  function validate({ name, description = '', body, admin }) {
    const n = cleanLine(name, SCRIPT_NAME_MAX + 1);
    if (n.length < 3) throw new ScriptError('Dê um nome ao script (pelo menos 3 letras).');
    if (n.length > SCRIPT_NAME_MAX) throw new ScriptError(`Nome com no máximo ${SCRIPT_NAME_MAX} caracteres.`);
    return { name: n, description: cleanLine(description, 200), body: cleanBody(body), admin: admin ? 1 : 0 };
  }

  function saveVersion(id, v, actor, t) {
    db.prepare('INSERT INTO script_versions (script_id, version, name, body, needs_admin, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, v.version, v.name, v.body, v.admin, String(actor || ''), sqlTime(t));
  }

  function create(input, actor) {
    const v = validate(input || {});
    if (db.prepare('SELECT 1 FROM scripts WHERE deleted = 0 AND name = ? COLLATE NOCASE').get(v.name)) throw new ScriptError('Já existe um script com esse nome.', 409);
    const t = now();
    const r = db.prepare(`INSERT INTO scripts (name, description, body, needs_admin, version, updated_by, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)`)
      .run(v.name, v.description, v.body, v.admin, String(actor || ''), sqlTime(t));
    saveVersion(Number(r.lastInsertRowid), { ...v, version: 1 }, actor, t);
    return scriptDto(getScript(r.lastInsertRowid));
  }

  function update(id, input, actor) {
    const old = getScript(id);
    const v = validate({ name: old.name, description: old.description, body: old.body, admin: old.needs_admin, ...(input || {}) });
    if (db.prepare('SELECT 1 FROM scripts WHERE deleted = 0 AND name = ? COLLATE NOCASE AND id <> ?').get(v.name, old.id)) throw new ScriptError('Já existe um script com esse nome.', 409);
    const t = now();
    const version = old.version + 1;
    db.prepare('UPDATE scripts SET name = ?, description = ?, body = ?, needs_admin = ?, version = ?, updated_by = ?, updated_at = ? WHERE id = ?')
      .run(v.name, v.description, v.body, v.admin, version, String(actor || ''), sqlTime(t), old.id);
    saveVersion(old.id, { ...v, version }, actor, t);
    return scriptDto(getScript(old.id));
  }

  function remove(id) {
    const r = getScript(id);
    db.prepare('UPDATE scripts SET deleted = 1 WHERE id = ?').run(r.id);
    // pedidos que ainda não saíram não rodam mais
    db.prepare("UPDATE script_runs SET status = 'vencido' WHERE script_id = ? AND status = 'pendente'").run(r.id);
    return { id: r.id, name: r.name };
  }

  function versions(id) {
    getScript(id);
    return db.prepare('SELECT version, name, needs_admin, created_by, created_at, body FROM script_versions WHERE script_id = ? ORDER BY version DESC LIMIT 50')
      .all(Number(id)).map((v) => ({ version: v.version, name: v.name, admin: !!v.needs_admin, by: v.created_by, at: isoTime(v.created_at), sha256: sha256(v.body) }));
  }

  /** Pede para rodar o script nas máquinas (ids do Headscale). Devolve os pedidos criados e as máquinas que ficaram de fora (e por quê). */
  async function run(id, nodeIds, actor) {
    const sc = getScript(id);
    const ids = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(String))];
    if (!ids.length) throw new ScriptError('Escolha pelo menos uma máquina.');
    if (ids.length > BULK_MAX) throw new ScriptError(`No máximo ${BULK_MAX} máquinas por vez.`);
    sweep();
    const nodes = await hs.listNodes();
    const support = new Set(db.prepare('SELECT name FROM networks WHERE is_support = 1').all().map((r) => r.name));
    const t = now();
    const ins = db.prepare(`INSERT INTO script_runs (script_id, script_name, script_version, node_id, node_name, network, ip, requested_by, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pendente')`);
    const created = []; const skipped = [];
    for (const nid of ids) {
      const node = nodes.find((x) => String(x.id) === nid);
      if (!node) { skipped.push({ nodeId: nid, reason: 'máquina não encontrada' }); continue; }
      const ip = (node.ipAddresses || []).find((a) => a.includes('.'));
      const name = node.givenName || node.name;
      if (!ip) { skipped.push({ nodeId: nid, name, reason: 'sem IP na rede' }); continue; }
      if (support.has(node.user?.name || '')) { skipped.push({ nodeId: nid, name, reason: 'máquina da rede de suporte' }); continue; }
      if (db.prepare("SELECT 1 FROM script_runs WHERE node_id = ? AND status IN ('pendente', 'entregue')").get(nid)) {
        skipped.push({ nodeId: nid, name, reason: 'já tem um script em andamento' }); continue;
      }
      const r = ins.run(sc.id, sc.name, sc.version, nid, name, node.user?.name || '', ip, String(actor || ''), sqlTime(t));
      created.push(runDto(db.prepare('SELECT * FROM script_runs WHERE id = ?').get(Number(r.lastInsertRowid))));
    }
    return { script: { id: sc.id, name: sc.name, version: sc.version }, created, skipped };
  }

  function runs({ scriptId = null, nodeId = null, limit = 100 } = {}) {
    sweep();
    const where = []; const args = [];
    if (scriptId) { where.push('script_id = ?'); args.push(Number(scriptId)); }
    if (nodeId) { where.push('node_id = ?'); args.push(String(nodeId)); }
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return db.prepare(`SELECT * FROM script_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, n).map(runDto);
  }

  /**
   * O app pergunta (a cada minuto): há script para esta máquina? Entrega um, uma vez, com o texto, o SHA-256, se precisa de
   * administrador e se a loja precisa autorizar antes.
   */
  async function orderFor(ip) {
    if (!IP_RE.test(String(ip || ''))) return null;
    if (!db.prepare("SELECT 1 FROM script_runs WHERE status = 'pendente' LIMIT 1").get()) return null;
    sweep();
    const r = db.prepare("SELECT * FROM script_runs WHERE ip = ? AND status = 'pendente' ORDER BY id LIMIT 1").get(String(ip));
    if (!r) return null;
    const node = (await hs.listNodes()).find((x) => x.online && String(x.id) === r.node_id && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const sc = db.prepare('SELECT * FROM scripts WHERE id = ? AND deleted = 0').get(r.script_id);
    if (!sc || sc.version !== r.script_version) {
      // o script mudou ou foi apagado depois do pedido: não roda uma versão diferente da que a equipe escolheu
      db.prepare("UPDATE script_runs SET status = 'vencido', finished_at = ?, output = ? WHERE id = ?").run(sqlTime(now()), 'O script mudou ou foi apagado antes de a máquina buscar o pedido.', r.id);
      return null;
    }
    const confirm = !!db.prepare('SELECT require_consent FROM networks WHERE name = ?').get(r.network)?.require_consent;
    db.prepare("UPDATE script_runs SET status = 'entregue', delivered_at = ? WHERE id = ?").run(sqlTime(now()), r.id);
    return { id: r.id, name: sc.name, body: sc.body, sha256: sha256(sc.body), admin: !!sc.needs_admin, confirm, by: r.requested_by, timeoutSec: RUN_TIMEOUT_SEC };
  }

  /** Resultado do app. Só vale para pedido entregue a este IP há menos de 20 minutos. Devolve o pedido atualizado ou null. */
  function report(ip, body) {
    const b = body || {};
    const r = db.prepare("SELECT * FROM script_runs WHERE id = ? AND ip = ? AND status = 'entregue'").get(Number(b.id), String(ip || ''));
    if (!r) return null;
    const t = now();
    if (t - Date.parse(isoTime(r.delivered_at)) > RESULT_WINDOW_MS) return null;
    const status = STATUSES.includes(b.status) ? b.status : 'falhou';
    const code = Number.isInteger(b.exitCode) && Math.abs(b.exitCode) < 2 ** 31 ? b.exitCode : null;
    let out = String(b.output ?? '').replace(/\u0000/g, '');
    if (Buffer.byteLength(out, 'utf8') > OUTPUT_MAX) out = Buffer.from(out, 'utf8').subarray(0, OUTPUT_MAX).toString('utf8').replace(/\uFFFD$/, '') + '\n[saída cortada em 64 KB]';
    db.prepare('UPDATE script_runs SET status = ?, finished_at = ?, exit_code = ?, output = ?, win_user = ? WHERE id = ?')
      .run(status, sqlTime(t), code, out, cleanLine(b.user, 80), r.id);
    return runDto(db.prepare('SELECT * FROM script_runs WHERE id = ?').get(r.id));
  }

  return { list, create, update, remove, versions, run, runs, orderFor, report, sweep, get: (id) => scriptDto(getScript(id)) };
}
