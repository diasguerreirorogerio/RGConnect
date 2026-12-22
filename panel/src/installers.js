// Instalar programas em várias máquinas (app 1.23+).
//
// Regras (aprovadas pelo Rogério):
//  - só o administrador cadastra instaladores (.msi ou .exe, até 300 MB) com os parâmetros de instalação silenciosa; o painel guarda o
//    arquivo em DATA_DIR/instaladores (fora do backup do VPS) e o SHA-256, e o app confere o SHA-256 antes de rodar;
//  - administrador e técnico mandam para máquinas de uma loja; para várias lojas de uma vez, só o administrador;
//  - toda instalação abre o aviso de administrador do Windows (UAC) na loja e alguém aceita. O app pergunta antes ("O suporte quer
//    instalar X. Permitir?"). Não há tarefa do Windows com privilégio para isso (qualquer programa da máquina poderia usá-la);
//  - contas cliente não veem.
//
// O pedido vai na consulta de cada minuto (um por vez por máquina) com um link de download de uso da própria instalação (token
// aleatório, vale 30 minutos) e o SHA-256. O app se identifica pelo IP da VPN (autodeclarado): um app falso poderia mentir sobre o
// resultado de um pedido entregue a ele, nunca instalar em outra máquina.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sqlTime, isoTime } from './sessions-log.js';

export const MAX_INSTALLER_BYTES = 300 * 1024 * 1024;
export const INSTALL_TIMEOUT_SEC = 1800;
export const BULK_MAX = 200;
const DELIVER_WINDOW_MS = 60 * 60e3;       // pedido que a máquina não busca em 1 hora vence
const TOKEN_MS = 45 * 60e3;               // link de download vale 45 minutos depois de entregue
const RESULT_WINDOW_MS = 60 * 60e3;       // pergunta + UAC + download + instalação (até 30 min)
const KEEP_DAYS = 180;
const IP_RE = /^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const ARGS_RE = /^[\p{L}\p{N} _\-/=:.,"'\\@+%{}()[\]]{0,300}$/u;
const STATUSES = ['feito', 'falhou', 'negou', 'sem_resposta', 'sem_uac', 'tempo_esgotado', 'reiniciar'];
export const INSTALL_STATUS = {
  pendente: 'esperando a máquina', entregue: 'instalando', feito: 'instalado', reiniciar: 'instalado (o Windows pede para reiniciar)',
  falhou: 'falhou', negou: 'a loja não autorizou', sem_resposta: 'ninguém respondeu na loja', sem_uac: 'o administrador do Windows não foi aceito',
  tempo_esgotado: 'passou de 30 minutos', vencido: 'a máquina não buscou o pedido (app 1.23+ ligado?)', sem_resultado: 'a máquina não mandou o resultado',
};

export class InstallerError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const cleanLine = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

/** Parâmetros de instalação silenciosa: texto curto, sem caracteres de controle nem os que mudam o sentido no terminal (&, |, <, >). */
export function cleanArgs(raw) {
  const s = cleanLine(raw, 400);
  if (s.length > 300 || !ARGS_RE.test(s)) throw new InstallerError('Parâmetros inválidos: use só letras, números, espaço e / - _ = : . , " \' \\ @ + % { } ( ) [ ] (até 300 caracteres).');
  return s;
}

/** Tipo do arquivo pelo começo dele: MZ = .exe; D0 CF 11 E0 = .msi (formato de documento composto). */
export function detectKind(head) {
  if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) return 'exe';
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) return 'msi';
  return null;
}

export function createInstallers({ db, hs, dataDir, now = () => Date.now() }) {
  const dir = path.join(dataDir, 'instaladores');
  const fileOf = (name) => path.join(dir, name);
  const instDto = (r) => ({
    id: r.id, name: r.name, fileName: r.original_name, kind: r.kind, args: r.args, bytes: r.size, sha256: r.sha256,
    uploadedBy: r.uploaded_by, uploadedAt: isoTime(r.uploaded_at),
  });
  const runDto = (r) => ({
    id: r.id, installerId: r.installer_id, installer: r.installer_name, nodeId: r.node_id, name: r.node_name, network: r.network,
    by: r.requested_by, createdAt: isoTime(r.created_at), deliveredAt: r.delivered_at ? isoTime(r.delivered_at) : null,
    finishedAt: r.finished_at ? isoTime(r.finished_at) : null, status: r.status, statusText: INSTALL_STATUS[r.status] || r.status,
    exitCode: r.exit_code, detail: r.detail, windowsUser: r.win_user || null,
  });

  function sweep() {
    const t = now();
    db.prepare("UPDATE install_runs SET status = 'vencido' WHERE status = 'pendente' AND created_at < ?").run(sqlTime(t - DELIVER_WINDOW_MS));
    db.prepare("UPDATE install_runs SET status = 'sem_resultado', token_hash = '' WHERE status = 'entregue' AND delivered_at < ?").run(sqlTime(t - RESULT_WINDOW_MS));
    db.prepare('DELETE FROM install_runs WHERE created_at < ?').run(sqlTime(t - KEEP_DAYS * 86400e3));
  }

  const getInst = (id) => {
    const r = db.prepare('SELECT * FROM installers WHERE id = ? AND deleted = 0').get(Number(id));
    if (!r) throw new InstallerError('Instalador não encontrado.', 404);
    return r;
  };

  function list() {
    return db.prepare('SELECT * FROM installers WHERE deleted = 0 ORDER BY name COLLATE NOCASE').all().map(instDto);
  }

  /**
   * Recebe o arquivo (stream da requisição) e cadastra. Confere o tamanho (até 300 MB), o tipo pelo começo do arquivo e calcula o
   * SHA-256 enquanto grava. Arquivo com problema é apagado.
   */
  async function upload(stream, { name, fileName, args, actor, declaredBytes = 0 }) {
    const n = cleanLine(name, 61);
    if (n.length < 3 || n.length > 60) throw new InstallerError('Dê um nome ao instalador (3 a 60 caracteres).');
    const orig = cleanLine(path.basename(String(fileName || '')), 120);
    const ext = path.extname(orig).toLowerCase();
    if (ext !== '.msi' && ext !== '.exe') throw new InstallerError('Só arquivos .msi ou .exe.');
    const a = cleanArgs(args);
    if (declaredBytes > MAX_INSTALLER_BYTES) throw new InstallerError('O arquivo passa de 300 MB.', 413);
    if (db.prepare('SELECT 1 FROM installers WHERE deleted = 0 AND name = ? COLLATE NOCASE').get(n)) throw new InstallerError('Já existe um instalador com esse nome.', 409);
    fs.mkdirSync(dir, { recursive: true, mode: 0o750 });
    const stored = `inst-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;
    const tmp = fileOf(`${stored}.parcial`);
    const hash = crypto.createHash('sha256');
    let size = 0;
    let head = Buffer.alloc(0);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmp, { mode: 0o640 });
      let failed = null;
      const fail = (e) => { if (failed) return; failed = e; stream.unpipe?.(out); out.destroy(); stream.resume?.(); reject(e); };
      stream.on('data', (chunk) => {
        if (failed) return;
        size += chunk.length;
        if (head.length < 8) head = Buffer.concat([head, chunk]).subarray(0, 8);
        if (size > MAX_INSTALLER_BYTES) { fail(new InstallerError('O arquivo passa de 300 MB.', 413)); return; }
        hash.update(chunk);
        if (!out.write(chunk)) { stream.pause(); out.once('drain', () => stream.resume()); }
      });
      let ended = false;
      stream.on('end', () => { ended = true; if (!failed) out.end(); });
      stream.on('close', () => { if (!ended) fail(new InstallerError('O envio foi interrompido.')); });
      stream.on('error', fail);
      out.on('error', fail);
      out.on('finish', () => { if (!failed) resolve(); });
    }).catch((e) => { try { fs.rmSync(tmp, { force: true }); } catch { /* nada */ } throw e; });
    const kind = detectKind(head);
    if (!size || !kind || `.${kind}` !== ext) {
      fs.rmSync(tmp, { force: true });
      throw new InstallerError(size ? `O arquivo não parece um ${ext} de verdade.` : 'O arquivo veio vazio.');
    }
    fs.renameSync(tmp, fileOf(stored));
    const r = db.prepare(`INSERT INTO installers (name, file, original_name, kind, args, size, sha256, uploaded_by, uploaded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n, stored, orig, kind, a, size, hash.digest('hex'), String(actor || ''), sqlTime(now()));
    return instDto(getInst(r.lastInsertRowid));
  }

  function setArgs(id, args) {
    const r = getInst(id);
    db.prepare('UPDATE installers SET args = ? WHERE id = ?').run(cleanArgs(args), r.id);
    return instDto(getInst(r.id));
  }

  function remove(id) {
    const r = getInst(id);
    db.prepare('UPDATE installers SET deleted = 1 WHERE id = ?').run(r.id);
    db.prepare("UPDATE install_runs SET status = 'vencido', token_hash = '' WHERE installer_id = ? AND status IN ('pendente', 'entregue')").run(r.id);
    try { fs.rmSync(fileOf(r.file), { force: true }); } catch { /* nada */ }
    return { id: r.id, name: r.name };
  }

  /**
   * Pede a instalação nas máquinas. `oneStore`: técnico só manda para máquinas de uma mesma loja. Devolve os pedidos criados e as
   * máquinas que ficaram de fora (e por quê).
   */
  async function install(id, nodeIds, { actor, oneStore }) {
    const inst = getInst(id);
    const ids = [...new Set((Array.isArray(nodeIds) ? nodeIds : []).map(String))];
    if (!ids.length) throw new InstallerError('Escolha pelo menos uma máquina.');
    if (ids.length > BULK_MAX) throw new InstallerError(`No máximo ${BULK_MAX} máquinas por vez.`);
    sweep();
    const nodes = await hs.listNodes();
    const support = new Set(db.prepare('SELECT name FROM networks WHERE is_support = 1').all().map((r) => r.name));
    if (oneStore) {
      // máquinas da rede de suporte ficam de fora de qualquer jeito (abaixo) e não contam como outra loja
      const stores = new Set(ids.map((nid) => nodes.find((x) => String(x.id) === nid)?.user?.name).filter((n) => n && !support.has(n)));
      if (stores.size > 1) throw new InstallerError('Técnico manda para máquinas de uma loja por vez. Para várias lojas, só administradores.', 403);
    }
    const t = now();
    const ins = db.prepare(`INSERT INTO install_runs (installer_id, installer_name, node_id, node_name, network, ip, requested_by, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendente')`);
    const created = []; const skipped = [];
    for (const nid of ids) {
      const node = nodes.find((x) => String(x.id) === nid);
      if (!node) { skipped.push({ nodeId: nid, reason: 'máquina não encontrada' }); continue; }
      const ip = (node.ipAddresses || []).find((a) => a.includes('.'));
      const name = node.givenName || node.name;
      if (!ip) { skipped.push({ nodeId: nid, name, reason: 'sem IP na rede' }); continue; }
      if (support.has(node.user?.name || '')) { skipped.push({ nodeId: nid, name, reason: 'máquina da rede de suporte' }); continue; }
      if (db.prepare("SELECT 1 FROM install_runs WHERE node_id = ? AND status IN ('pendente', 'entregue')").get(nid)) {
        skipped.push({ nodeId: nid, name, reason: 'já tem uma instalação em andamento' }); continue;
      }
      const r = ins.run(inst.id, inst.name, nid, name, node.user?.name || '', ip, String(actor || ''), sqlTime(t));
      created.push(runDto(db.prepare('SELECT * FROM install_runs WHERE id = ?').get(Number(r.lastInsertRowid))));
    }
    return { installer: { id: inst.id, name: inst.name }, created, skipped };
  }

  function runs({ installerId = null, nodeId = null, limit = 100 } = {}) {
    sweep();
    const where = []; const args = [];
    if (installerId) { where.push('installer_id = ?'); args.push(Number(installerId)); }
    if (nodeId) { where.push('node_id = ?'); args.push(String(nodeId)); }
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return db.prepare(`SELECT * FROM install_runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, n).map(runDto);
  }

  /** O app pergunta (a cada minuto): há instalação para esta máquina? Entrega uma, uma vez, com o link de download de uso dela. */
  async function orderFor(ip, publicUrl) {
    if (!IP_RE.test(String(ip || ''))) return null;
    if (!db.prepare("SELECT 1 FROM install_runs WHERE status = 'pendente' LIMIT 1").get()) return null;
    sweep();
    const r = db.prepare("SELECT * FROM install_runs WHERE ip = ? AND status = 'pendente' ORDER BY id LIMIT 1").get(String(ip));
    if (!r) return null;
    const node = (await hs.listNodes()).find((x) => x.online && String(x.id) === r.node_id && (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const inst = db.prepare('SELECT * FROM installers WHERE id = ? AND deleted = 0').get(r.installer_id);
    if (!inst) { db.prepare("UPDATE install_runs SET status = 'vencido' WHERE id = ?").run(r.id); return null; }
    const token = crypto.randomBytes(24).toString('base64url');
    db.prepare("UPDATE install_runs SET status = 'entregue', delivered_at = ?, token_hash = ? WHERE id = ?").run(sqlTime(now()), tokenHash(token), r.id);
    return {
      id: r.id, name: inst.name, kind: inst.kind, args: inst.args, fileName: inst.original_name, bytes: inst.size, sha256: inst.sha256,
      url: `${publicUrl}/api/app/installer/${r.id}?t=${token}`, by: r.requested_by, timeoutSec: INSTALL_TIMEOUT_SEC,
    };
  }

  /** Download do instalador pelo app: só com o token do pedido entregue, nos 45 minutos depois da entrega. Devolve o caminho do arquivo. */
  function fileForToken(runId, token) {
    const r = db.prepare("SELECT * FROM install_runs WHERE id = ? AND status = 'entregue'").get(Number(runId));
    if (!r || !r.token_hash || !token) throw new InstallerError('Link inválido ou vencido.', 404);
    const a = Buffer.from(r.token_hash, 'hex');
    const b = Buffer.from(tokenHash(token), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new InstallerError('Link inválido ou vencido.', 404);
    if (now() - Date.parse(isoTime(r.delivered_at)) > TOKEN_MS) throw new InstallerError('Link inválido ou vencido.', 404);
    const inst = db.prepare('SELECT * FROM installers WHERE id = ? AND deleted = 0').get(r.installer_id);
    if (!inst || !fs.existsSync(fileOf(inst.file))) throw new InstallerError('O instalador não existe mais.', 404);
    return { path: fileOf(inst.file), fileName: inst.original_name, bytes: inst.size };
  }

  /** Resultado do app. Só vale para pedido entregue a este IP há menos de 1 hora; apaga o token. */
  function report(ip, body) {
    const b = body || {};
    const r = db.prepare("SELECT * FROM install_runs WHERE id = ? AND ip = ? AND status = 'entregue'").get(Number(b.id), String(ip || ''));
    if (!r) return null;
    const t = now();
    if (t - Date.parse(isoTime(r.delivered_at)) > RESULT_WINDOW_MS) return null;
    const status = STATUSES.includes(b.status) ? b.status : 'falhou';
    const code = Number.isInteger(b.exitCode) && Math.abs(b.exitCode) < 2 ** 31 ? b.exitCode : null;
    db.prepare("UPDATE install_runs SET status = ?, finished_at = ?, exit_code = ?, detail = ?, win_user = ?, token_hash = '' WHERE id = ?")
      .run(status, sqlTime(t), code, cleanLine(b.detail, 400), cleanLine(b.user, 80), r.id);
    return runDto(db.prepare('SELECT * FROM install_runs WHERE id = ?').get(r.id));
  }

  return { list, upload, setArgs, remove, install, runs, orderFor, fileForToken, report, sweep, dir };
}
