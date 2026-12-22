// Backup do banco PostgreSQL da loja para o VPS, pela VPN (app 1.24+).
//
// Regras (aprovadas pelo Rogério):
//  - só o administrador liga, por máquina (a que tem o banco): nome do banco, usuário, porta e um horário entre 1h e 5h;
//  - a senha do banco é digitada uma vez na própria máquina da loja e fica cifrada pelo Windows (DPAPI). O painel nunca vê a senha;
//  - o app roda o pg_dump no horário e manda o arquivo pela VPN para o serviço de arquivos do VPS (scripts/rgconnect-arquivos.py,
//    porta 41680), que cifra com a chave pública age do backup externo assim que chega (o original nunca fica no disco) e guarda os
//    últimos 7 de cada máquina, até 4 GB cada. O cliente não baixa backup;
//  - uma falha, ou 26 horas sem backup, gera aviso (Telegram, WhatsApp, e-mail).
//
// A política da VPN ganha uma regra estreita por máquina ligada: só aquele IP alcança o IP do VPS (BACKUP_SERVIDOR_IP), só na porta
// TCP 41680. Sem BACKUP_SERVIDOR_IP, nada é pedido às máquinas. O resultado vem do app (autodeclarado): serve para mostrar e avisar.
import { escHtml } from './notifier.js';
import { sqlTime, isoTime } from './sessions-log.js';

export const BACKUP_PORT = 41680;
export const STALE_HOURS = 26;
const KEEP_DAYS = 120;
const IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const DB_RE = /^[A-Za-z_][A-Za-z0-9_$.-]{0,62}$/;
const STATUSES = ['feito', 'falhou', 'sem_senha', 'sem_pg_dump'];
export const BACKUP_STATUS = {
  feito: 'backup feito', falhou: 'falhou', sem_senha: 'falta digitar a senha do banco na máquina', sem_pg_dump: 'pg_dump não encontrado na máquina',
};

export class PgBackupError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const cleanLine = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** Valida o que o administrador digita. Lança PgBackupError com a mensagem para a tela. */
export function cleanConfig(b) {
  const db = String(b?.db ?? '').trim();
  if (!DB_RE.test(db)) throw new PgBackupError('Nome do banco inválido (letras, números, _ $ . -; até 63 caracteres).');
  const user = String(b?.user ?? 'postgres').trim() || 'postgres';
  if (!DB_RE.test(user)) throw new PgBackupError('Usuário do banco inválido.');
  const port = Number(b?.port ?? 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PgBackupError('Porta inválida.');
  const hour = Number(b?.hour);
  if (!Number.isInteger(hour) || hour < 1 || hour > 5) throw new PgBackupError('Escolha um horário entre 1h e 5h.');
  return { db, user, port, hour, enabled: b?.enabled !== false };
}

export function createPgBackup({ db, hs, alerts, serverIp = '', now = () => Date.now(), log = console }) {
  const server = IP_RE.test(String(serverIp || '').trim()) ? String(serverIp).trim() : '';

  const cfgDto = (r, last, lastOk) => ({
    nodeId: r.node_id, name: r.node_name, network: r.network, db: r.db_name, user: r.db_user, port: r.db_port, hour: r.hour,
    enabled: !!r.enabled, updatedBy: r.updated_by, updatedAt: isoTime(r.updated_at),
    last: last ? runDto(last) : null, lastOkAt: lastOk ? isoTime(lastOk.finished_at) : null,
  });
  const runDto = (r) => ({
    id: r.id, at: isoTime(r.finished_at), status: r.status, statusText: BACKUP_STATUS[r.status] || r.status, bytes: r.bytes,
    file: r.file, detail: r.detail, durationSec: r.duration_sec,
  });
  const lastRun = (nodeId) => db.prepare('SELECT * FROM pg_backup_runs WHERE node_id = ? ORDER BY id DESC LIMIT 1').get(String(nodeId));
  const lastOk = (nodeId) => db.prepare("SELECT * FROM pg_backup_runs WHERE node_id = ? AND status = 'feito' ORDER BY id DESC LIMIT 1").get(String(nodeId));

  function list() {
    return db.prepare('SELECT * FROM pg_backups ORDER BY network, node_name').all().map((r) => cfgDto(r, lastRun(r.node_id), lastOk(r.node_id)));
  }

  function forNode(nodeId) {
    const r = db.prepare('SELECT * FROM pg_backups WHERE node_id = ?').get(String(nodeId));
    const runs = db.prepare('SELECT * FROM pg_backup_runs WHERE node_id = ? ORDER BY id DESC LIMIT 30').all(String(nodeId)).map(runDto);
    return { serverReady: !!server, config: r ? cfgDto(r, lastRun(r.node_id), lastOk(r.node_id)) : null, runs };
  }

  /** Liga ou muda o backup de uma máquina (só administrador). `node` vem do Headscale. Devolve true se a política precisa mudar. */
  function configure(node, body, actor) {
    const c = cleanConfig(body);
    if (!(node.ipAddresses || []).some((a) => a.includes('.'))) throw new PgBackupError('A máquina não tem IP na rede.', 409);
    const before = db.prepare('SELECT enabled FROM pg_backups WHERE node_id = ?').get(String(node.id));
    db.prepare(`INSERT INTO pg_backups (node_id, node_name, network, db_name, db_user, db_port, hour, enabled, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET node_name = excluded.node_name, network = excluded.network, db_name = excluded.db_name,
        db_user = excluded.db_user, db_port = excluded.db_port, hour = excluded.hour, enabled = excluded.enabled,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .run(String(node.id), node.givenName || node.name, node.user?.name || '', c.db, c.user, c.port, c.hour, c.enabled ? 1 : 0, String(actor || ''), sqlTime(now()));
    return { config: forNode(node.id).config, policyChanged: !before || !!before.enabled !== c.enabled };
  }

  function remove(nodeId) {
    const r = db.prepare('DELETE FROM pg_backups WHERE node_id = ?').run(String(nodeId));
    if (!r.changes) throw new PgBackupError('Esta máquina não tem backup do banco ligado.', 404);
    return true;
  }

  /** Esquece a máquina removida da VPN. Devolve true se ela tinha backup (a política precisa perder a regra). */
  function forget(nodeId) {
    return db.prepare('DELETE FROM pg_backups WHERE node_id = ?').run(String(nodeId)).changes > 0;
  }

  /**
   * Regras extras da política: cada máquina ligada alcança só o VPS, só na porta 41680. Recebe a lista de máquinas do Headscale.
   * Sem BACKUP_SERVIDOR_IP, nenhuma.
   */
  function grants(nodes) {
    if (!server) return [];
    const on = new Set(db.prepare('SELECT node_id FROM pg_backups WHERE enabled = 1').all().map((r) => r.node_id));
    const ips = nodes.filter((n) => on.has(String(n.id))).map((n) => (n.ipAddresses || []).find((a) => a.includes('.'))).filter(Boolean);
    if (!ips.length) return [];
    return [{ src: [...new Set(ips)].sort(), dst: [server], ip: [`tcp:${BACKUP_PORT}`] }];
  }

  /** O app pergunta (a cada minuto): esta máquina faz backup do banco? Devolve a configuração (sem senha) ou null. */
  async function configFor(ip) {
    if (!server || !IP_RE.test(String(ip || ''))) return null;
    if (!db.prepare('SELECT 1 FROM pg_backups WHERE enabled = 1 LIMIT 1').get()) return null;
    const node = (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const r = db.prepare('SELECT * FROM pg_backups WHERE node_id = ? AND enabled = 1').get(String(node.id));
    if (!r) return null;
    return { db: r.db_name, user: r.db_user, port: r.db_port, hour: r.hour, server, serverPort: BACKUP_PORT };
  }

  /** Resultado do app. Só de máquina com o backup ligado. Falha avisa (uma vez por dia por máquina). */
  async function report(ip, body) {
    if (!IP_RE.test(String(ip || ''))) return null;
    const node = (await hs.listNodes()).find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const cfg = db.prepare('SELECT * FROM pg_backups WHERE node_id = ? AND enabled = 1').get(String(node.id));
    if (!cfg) return null;
    const b = body || {};
    const t = now();
    const status = STATUSES.includes(b.status) ? b.status : 'falhou';
    const bytes = Number.isSafeInteger(b.bytes) && b.bytes >= 0 ? b.bytes : 0;
    const dur = Number.isInteger(b.durationSec) && b.durationSec >= 0 && b.durationSec < 86400 ? b.durationSec : null;
    // a mesma falha de "sem senha" não enche a lista: uma por dia
    if (status !== 'feito') {
      const prev = lastRun(node.id);
      if (prev && prev.status === status && t - Date.parse(isoTime(prev.finished_at)) < 20 * 3600e3) return runDto(prev);
    }
    const r = db.prepare(`INSERT INTO pg_backup_runs (node_id, node_name, network, finished_at, status, bytes, file, detail, duration_sec)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(String(node.id), cfg.node_name, cfg.network, sqlTime(t), status, bytes,
      cleanLine(b.file, 160), cleanLine(b.detail, 400), dur);
    db.prepare('DELETE FROM pg_backup_runs WHERE finished_at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
    if (status === 'feito') db.prepare('UPDATE pg_backups SET stale_alerted = 0 WHERE node_id = ?').run(String(node.id));
    else await alert(`💾 <b>Backup do banco falhou</b> em <b>${escHtml(cfg.node_name)}</b> (${escHtml(netName(cfg.network))}), banco <b>${escHtml(cfg.db_name)}</b>: ${escHtml(BACKUP_STATUS[status])}${b.detail ? ` (${escHtml(cleanLine(b.detail, 200))})` : ''}. <i>Informado pelo app da máquina.</i>`);
    return runDto(db.prepare('SELECT * FROM pg_backup_runs WHERE id = ?').get(Number(r.lastInsertRowid)));
  }

  const netName = (name) => (db.prepare('SELECT display_name FROM networks WHERE name = ?').get(name) || {}).display_name || name;

  async function alert(html) {
    if (!alerts?.enabled) return;
    try { await alerts.send(html, { kind: 'backup_banco' }); } catch (e) { log.error(`Backup do banco: ${e.message}`); }
  }

  /** De hora em hora: máquina ligada sem backup feito há mais de 26 horas avisa uma vez (até o próximo backup feito). */
  async function sweep() {
    if (!server) return [];
    const t = now();
    const out = [];
    for (const r of db.prepare('SELECT * FROM pg_backups WHERE enabled = 1 AND stale_alerted = 0').all()) {
      const ok = lastOk(r.node_id);
      const since = Date.parse(isoTime(ok ? ok.finished_at : r.updated_at));
      if (t - since < STALE_HOURS * 3600e3) continue;
      db.prepare('UPDATE pg_backups SET stale_alerted = 1 WHERE node_id = ?').run(r.node_id);
      out.push(r.node_name);
      await alert(`💾 <b>Sem backup do banco</b> há mais de ${STALE_HOURS} horas em <b>${escHtml(r.node_name)}</b> (${escHtml(netName(r.network))}), banco <b>${escHtml(r.db_name)}</b>${ok ? '' : ' (nenhum backup feito ainda)'}. Confira se a máquina ficou ligada no horário e se a senha do banco foi digitada nela.`);
    }
    return out;
  }

  return { list, forNode, configure, remove, forget, grants, configFor, report, sweep, serverReady: !!server };
}
