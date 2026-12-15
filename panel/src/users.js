// Contas do painel.
//  - O dono (ADMIN_USER / ADMIN_PASSWORD do .env) é sempre administrador e não pode ser removido pelo painel.
//  - Outras contas ficam no banco, com papel "admin", "tecnico" ou "cliente" e 2FA opcional.
//  - "cliente": vê só as redes escolhidas para ele (lista em `networks`), as máquinas delas e as sessões delas. Não altera nada.

import crypto from 'node:crypto';
import { hashPassword, verifyPassword, safeEqualStrings, totpStep } from './auth.js';

export const ROLES = { admin: 'Administrador', tecnico: 'Técnico', cliente: 'Cliente' };
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export class AuthError extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
}

// Códigos de recuperação do 2FA: 10 códigos de uso único (50 bits cada), guardados só como hash. Valem no lugar do código do
// aplicativo autenticador para quem perdeu o celular. 10 letras/números base32 nunca se confundem com os 6 dígitos do TOTP.
export const RECOVERY_COUNT = 10;
const RECOVERY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const newRecoveryCode = () => Array.from({ length: 10 }, () => RECOVERY_ALPHABET[crypto.randomInt(32)]).join('');
export const formatRecovery = (c) => `${c.slice(0, 5)}-${c.slice(5)}`;
/** Aceita minúsculas, espaços e hífen; devolve as 10 letras/números ou null se não tem cara de código de recuperação. */
export function normalizeRecovery(input) {
  const c = String(input || '').toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z2-7]{10}$/.test(c) ? c : null;
}

const needCode = () => new AuthError('Informe o código do aplicativo autenticador.', 401, { needTotp: true });

function newTotpSecret() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = crypto.randomBytes(20);
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  return out;
}

export function createUserStore(db, { ownerUser, ownerPassword, ownerTotp }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      username      TEXT NOT NULL UNIQUE,
      display_name  TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'tecnico',
      totp_secret   TEXT,
      disabled      INTEGER NOT NULL DEFAULT 0,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      last_login    TEXT
    );
    -- Último passo de TOTP aceito por conta: um mesmo código não vale duas vezes.
    CREATE TABLE IF NOT EXISTS totp_used (
      username TEXT PRIMARY KEY,
      step     INTEGER NOT NULL
    );
    -- Códigos de recuperação do 2FA (só o hash). used_at preenchido = já usado.
    CREATE TABLE IF NOT EXISTS recovery_codes (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      username   TEXT NOT NULL,
      code_hash  TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      used_at    TEXT
    );
    CREATE INDEX IF NOT EXISTS recovery_codes_user ON recovery_codes (username);
    -- 2FA sendo ativado pela própria pessoa: o segredo só vale depois que ela confirma um código do aplicativo.
    CREATE TABLE IF NOT EXISTS totp_pending (
      username   TEXT PRIMARY KEY,
      secret     TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // migração: redes que uma conta "cliente" pode ver (JSON com os ids). Vazio para os outros papéis.
  if (!db.prepare('PRAGMA table_info(users)').all().some((c) => c.name === 'networks')) {
    db.exec("ALTER TABLE users ADD COLUMN networks TEXT NOT NULL DEFAULT ''");
  }
  const parseNets = (t) => { try { const a = JSON.parse(t || '[]'); return Array.isArray(a) ? a.map(Number).filter(Number.isInteger) : []; } catch { return []; } };
  /** Lista de ids de rede para uma conta cliente (números inteiros positivos, sem repetição, no máximo 200). */
  function cleanNets(list) {
    if (!Array.isArray(list)) throw new AuthError('Escolha as redes que o cliente pode ver.');
    const ids = [...new Set(list.map(Number))];
    if (ids.some((x) => !Number.isInteger(x) || x < 1) || ids.length > 200) throw new AuthError('Lista de redes inválida.');
    return ids.sort((a, b) => a - b);
  }

  const recKey = (name) => String(name).toLowerCase();

  /**
   * Gasta um código de recuperação da conta. Confere todos os códigos ainda válidos (sem parar no primeiro que bate)
   * para o tempo de resposta não dizer quantos existem. Devolve quantos restam.
   */
  function consumeRecovery(username, code) {
    const key = recKey(username);
    const rows = db.prepare('SELECT id, code_hash FROM recovery_codes WHERE username = ? AND used_at IS NULL').all(key);
    let hit = null;
    for (const r of rows) if (verifyPassword(code, r.code_hash) && !hit) hit = r;
    if (!hit) throw new AuthError('Código de recuperação incorreto ou já usado.', 401, { needTotp: true });
    // atômico: dois logins ao mesmo tempo com o mesmo código não passam os dois
    const r = db.prepare("UPDATE recovery_codes SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL").run(hit.id);
    if (r.changes !== 1) throw new AuthError('Código de recuperação incorreto ou já usado.', 401, { needTotp: true });
    return db.prepare('SELECT COUNT(*) AS c FROM recovery_codes WHERE username = ? AND used_at IS NULL').get(key).c;
  }

  /** Segundo fator: código de recuperação (10 letras/números) ou o do aplicativo (6 dígitos). Devolve `{ recoveryLeft }` se foi recuperação. */
  function checkSecondFactor(username, secret, code) {
    const rec = normalizeRecovery(code);
    if (rec) return { recoveryLeft: consumeRecovery(username, rec) };
    checkTotp(username, secret, code);
    return {};
  }

  const recoveryLeft = (username) =>
    db.prepare('SELECT COUNT(*) AS c FROM recovery_codes WHERE username = ? AND used_at IS NULL').get(recKey(username)).c;

  /** Confere o código e o consome. Lança AuthError se estiver errado ou já tiver sido usado. */
  function checkTotp(username, secret, code) {
    const step = totpStep(secret, code);
    if (step === null) throw new AuthError('Código do autenticador incorreto.', 401, { needTotp: true });
    const r = db.prepare(`
      INSERT INTO totp_used (username, step) VALUES (?, ?)
      ON CONFLICT(username) DO UPDATE SET step = excluded.step WHERE totp_used.step < excluded.step
    `).run(username, step);
    if (r.changes !== 1) throw new AuthError('Esse código já foi usado. Aguarde o próximo código do aplicativo.', 401, { needTotp: true });
  }

  const dto = (u) => ({
    id: u.id, username: u.username, displayName: u.display_name, role: u.role, roleName: ROLES[u.role] || u.role,
    totp: !!u.totp_secret, disabled: !!u.disabled, createdAt: u.created_at, lastLogin: u.last_login,
    recoveryLeft: u.totp_secret ? recoveryLeft(u.username) : null,
    networks: u.role === 'cliente' ? parseNets(u.networks) : [],
  });

  /** Confere usuário, senha e código. Retorna { username, role } ou lança AuthError. */
  function authenticate(username, password, totp) {
    const name = String(username || '').trim().toLowerCase();
    if (safeEqualStrings(name, String(ownerUser).toLowerCase())) {
      const okPass = safeEqualStrings(password || '', ownerPassword);
      if (!okPass) throw new AuthError('Usuário, senha ou código incorretos.', 401);
      if (ownerTotp && !totp) throw needCode();
      const second = ownerTotp ? checkSecondFactor(ownerUser, ownerTotp, totp) : {};
      return { username: ownerUser, role: 'admin', owner: true, ...second };
    }
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(name);
    // Mesmo sem usuário, calcula um hash para o tempo de resposta não revelar quem existe.
    const okPass = verifyPassword(String(password || ''), u ? u.password_hash : hashPassword('x'));
    if (!u || !okPass || u.disabled) throw new AuthError('Usuário, senha ou código incorretos.', 401);
    if (u.totp_secret && !totp) throw needCode();
    const second = u.totp_secret ? checkSecondFactor(u.username, u.totp_secret, totp) : {};
    db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(u.id);
    return { username: u.username, role: u.role, owner: false, ...second };
  }

  /** Encerra as sessões abertas de uma conta (menos, se informada, a sessão atual de quem está fazendo a troca). */
  function endSessions(username, exceptSessionId = null) {
    if (exceptSessionId) db.prepare('DELETE FROM sessions WHERE username = ? AND id != ?').run(username, String(exceptSessionId));
    else db.prepare('DELETE FROM sessions WHERE username = ?').run(username);
  }

  /** Papel atual de uma sessão (conta desativada ou removida perde o acesso na hora). */
  function roleOf(username) {
    if (username === ownerUser) return 'admin';
    const u = db.prepare('SELECT role, disabled FROM users WHERE username = ?').get(username);
    if (!u || u.disabled) return null;
    return u.role;
  }

  /** Redes que a conta pode ver: null = todas (admin e técnico); lista de ids para cliente (pode ser vazia). */
  function networksOf(username) {
    if (username === ownerUser) return null;
    const u = db.prepare('SELECT role, networks FROM users WHERE username = ?').get(username);
    if (!u) return [];
    return u.role === 'cliente' ? parseNets(u.networks) : null;
  }

  /** A conta tem 2FA ativo? */
  function hasTotp(username) {
    if (username === ownerUser) return !!ownerTotp;
    const u = db.prepare('SELECT totp_secret FROM users WHERE username = ?').get(username);
    return !!(u && u.totp_secret);
  }

  function list() {
    const owner = { id: 0, username: ownerUser, displayName: 'Dono (definido no .env)', role: 'admin', roleName: ROLES.admin,
      totp: !!ownerTotp, disabled: false, owner: true, recoveryLeft: ownerTotp ? recoveryLeft(ownerUser) : null };
    return [owner, ...db.prepare('SELECT * FROM users ORDER BY username').all().map(dto)];
  }

  function validatePassword(p) {
    if (!p || String(p).length < 10) throw new AuthError('A senha precisa ter pelo menos 10 caracteres.');
  }

  function create({ username, displayName = '', password, role = 'tecnico', totp = false, networks = [] }) {
    const name = String(username || '').trim().toLowerCase();
    if (!USERNAME_RE.test(name)) throw new AuthError('Usuário inválido: 2 a 32 caracteres, letras minúsculas, números, ponto, hífen ou sublinhado.');
    if (name === String(ownerUser).toLowerCase() || db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
      throw new AuthError('Já existe um usuário com esse nome.', 409);
    }
    if (!ROLES[role]) throw new AuthError('Papel inválido.');
    validatePassword(password);
    const nets = role === 'cliente' ? JSON.stringify(cleanNets(networks)) : '';
    const secret = totp ? newTotpSecret() : null;
    const info = db.prepare(`
      INSERT INTO users (username, display_name, password_hash, role, totp_secret, networks) VALUES (?, ?, ?, ?, ?, ?)
    `).run(name, String(displayName).slice(0, 80), hashPassword(String(password)), role, secret, nets);
    const u = dto(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
    return { ...u, totpSecret: secret, totpUri: secret ? `otpauth://totp/RGConnect:${name}?secret=${secret}&issuer=RGConnect` : null };
  }

  /**
   * ctx = { actor, sessionId }: quem está alterando e a sessão dele. Ninguém desativa, rebaixa ou remove a própria conta
   * pelo painel (evita se trancar para fora por engano; peça a outro administrador). Trocar senha ou 2FA, ou desativar,
   * encerra as sessões da conta: a sessão antiga não pode continuar valendo (nem voltar a valer se a conta for reativada).
   */
  function update(id, { displayName, role, disabled, password, resetTotp, removeTotp, networks }, ctx = {}) {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
    if (!u) throw new AuthError('Usuário não encontrado.', 404);
    const self = !!ctx.actor && ctx.actor === u.username;
    if (self && disabled) throw new AuthError('Você não pode desativar a própria conta. Peça a outro administrador.', 409);
    if (self && role !== undefined && role !== 'admin' && u.role === 'admin') {
      throw new AuthError('Você não pode rebaixar a própria conta. Peça a outro administrador.', 409);
    }
    const sets = [];
    const vals = [];
    if (displayName !== undefined) { sets.push('display_name = ?'); vals.push(String(displayName).slice(0, 80)); }
    if (role !== undefined) {
      if (!ROLES[role]) throw new AuthError('Papel inválido.');
      sets.push('role = ?'); vals.push(role);
    }
    const finalRole = role !== undefined ? role : u.role;
    if (finalRole === 'cliente' && (networks !== undefined || u.role !== 'cliente')) {
      sets.push('networks = ?'); vals.push(JSON.stringify(cleanNets(networks === undefined ? [] : networks)));
    } else if (finalRole !== 'cliente' && u.role === 'cliente') {
      sets.push("networks = ''");
    }
    if (disabled !== undefined) { sets.push('disabled = ?'); vals.push(disabled ? 1 : 0); }
    if (password) { validatePassword(password); sets.push('password_hash = ?'); vals.push(hashPassword(String(password))); }
    let secret = null;
    if (resetTotp) { secret = newTotpSecret(); sets.push('totp_secret = ?'); vals.push(secret); }
    else if (removeTotp) { sets.push('totp_secret = NULL'); }
    if (sets.length) db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, u.id);
    // Códigos de recuperação pertencem ao segredo de 2FA que existia: com outro segredo (ou sem 2FA) eles não valem mais.
    if (resetTotp || removeTotp) db.prepare('DELETE FROM recovery_codes WHERE username = ?').run(recKey(u.username));
    // Quem troca a própria senha/2FA mantém a sessão atual; as outras (outros navegadores) caem.
    // Papel e redes de um cliente valem na próxima requisição (são lidos a cada uma): não precisa derrubar a sessão.
    if (password || resetTotp || removeTotp || disabled) endSessions(u.username, self && !disabled ? ctx.sessionId : null);
    const out = dto(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id));
    if (secret) Object.assign(out, { totpSecret: secret, totpUri: `otpauth://totp/RGConnect:${u.username}?secret=${secret}&issuer=RGConnect` });
    return out;
  }

  function remove(id, ctx = {}) {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id));
    if (!u) throw new AuthError('Usuário não encontrado.', 404);
    if (ctx.actor && ctx.actor === u.username) throw new AuthError('Você não pode remover a própria conta. Peça a outro administrador.', 409);
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    db.prepare('DELETE FROM sessions WHERE username = ?').run(u.username);
    db.prepare('DELETE FROM totp_used WHERE username = ?').run(u.username);
    db.prepare('DELETE FROM recovery_codes WHERE username = ?').run(recKey(u.username));
    db.prepare('DELETE FROM totp_pending WHERE username = ?').run(u.username);
    return dto(u);
  }

  // ---------- 2FA ativado pela própria pessoa ----------
  const PENDING_MINUTES = 15;
  const otpUri = (name, secret) => `otpauth://totp/RGConnect:${name}?secret=${secret}&issuer=RGConnect`;

  /**
   * Primeiro passo: confere a senha (e o código atual, se a conta já tem 2FA, para uma sessão esquecida aberta não bastar para
   * trocar o 2FA) e gera um segredo novo, que só passa a valer quando a pessoa confirmar um código dele.
   */
  function startTotpSetup(username, password, code) {
    if (username === ownerUser) throw new AuthError('O 2FA do dono é definido no .env do servidor (ADMIN_TOTP_SECRET, gerado com scripts/gerar-totp.sh).', 409);
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!u || !verifyPassword(String(password || ''), u.password_hash)) throw new AuthError('Senha atual incorreta.', 403);
    if (u.totp_secret) {
      if (!code) throw new AuthError('Informe o código atual do aplicativo autenticador para trocar o 2FA.', 401, { needTotp: true });
      checkSecondFactor(u.username, u.totp_secret, code);
    }
    const secret = newTotpSecret();
    db.prepare(`INSERT INTO totp_pending (username, secret, created_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(username) DO UPDATE SET secret = excluded.secret, created_at = excluded.created_at`).run(u.username, secret);
    return { secret, uri: otpUri(u.username, secret), minutes: PENDING_MINUTES };
  }

  /**
   * Segundo passo: o código do aplicativo com o segredo novo. Ativa o 2FA, apaga os códigos de recuperação antigos (eram do segredo
   * anterior) e derruba as outras sessões da conta; a sessão de quem confirmou continua.
   */
  function confirmTotpSetup(username, code, keepSessionId = null) {
    const p = db.prepare(`SELECT secret FROM totp_pending WHERE username = ? AND created_at > datetime('now', ?)`)
      .get(username, `-${PENDING_MINUTES} minutes`);
    if (!p) throw new AuthError('A ativação expirou. Comece de novo.', 410);
    if (!/^\d{6}$/.test(String(code || '').trim())) throw new AuthError('Informe os 6 dígitos do aplicativo autenticador.', 400);
    checkTotp(username, p.secret, String(code).trim());
    db.prepare('UPDATE users SET totp_secret = ? WHERE username = ?').run(p.secret, username);
    db.prepare('DELETE FROM totp_pending WHERE username = ?').run(username);
    db.prepare('DELETE FROM recovery_codes WHERE username = ?').run(recKey(username));
    endSessions(username, keepSessionId);
  }

  function changeOwnPassword(username, current, next, keepSessionId = null) {
    if (username === ownerUser) throw new AuthError('A senha do dono é definida no .env do servidor (ADMIN_PASSWORD).');
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!u || !verifyPassword(String(current || ''), u.password_hash)) throw new AuthError('Senha atual incorreta.', 403);
    validatePassword(next);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(String(next)), u.id);
    // Quem tinha a senha antiga (outro navegador, sessão roubada) é desconectado; a sessão de quem trocou continua.
    endSessions(u.username, keepSessionId);
  }

  /** Situação dos códigos de recuperação de quem está logado. */
  function recoveryStatus(username) {
    const isOwner = recKey(username) === recKey(ownerUser);
    const u = isOwner ? null : db.prepare('SELECT totp_secret FROM users WHERE username = ?').get(username);
    const twoFactor = isOwner ? !!ownerTotp : !!(u && u.totp_secret);
    const row = db.prepare('SELECT MAX(created_at) AS at FROM recovery_codes WHERE username = ?').get(recKey(username));
    return { twoFactor, remaining: twoFactor ? recoveryLeft(username) : 0, total: RECOVERY_COUNT, generatedAt: row && row.at ? row.at.replace(' ', 'T') + 'Z' : null };
  }

  /**
   * Gera 10 códigos novos (os antigos deixam de valer) e devolve o texto UMA vez; no banco fica só o hash.
   * Exige a senha atual: uma sessão esquecida aberta não basta para gerar os códigos que contornam o 2FA.
   */
  function createRecoveryCodes(username, password) {
    const st = recoveryStatus(username);
    if (!st.twoFactor) throw new AuthError('Ative o 2FA da conta antes de gerar códigos de recuperação.', 409);
    const isOwner = recKey(username) === recKey(ownerUser);
    const u = isOwner ? null : db.prepare('SELECT password_hash FROM users WHERE username = ?').get(username);
    const ok = isOwner ? safeEqualStrings(String(password || ''), ownerPassword) : !!u && verifyPassword(String(password || ''), u.password_hash);
    if (!ok) throw new AuthError('Senha atual incorreta.', 403);
    const codes = Array.from({ length: RECOVERY_COUNT }, newRecoveryCode);
    const key = recKey(username);
    const hashes = codes.map((c) => hashPassword(c));
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM recovery_codes WHERE username = ?').run(key);
      const ins = db.prepare('INSERT INTO recovery_codes (username, code_hash) VALUES (?, ?)');
      for (const h of hashes) ins.run(key, h);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return codes.map(formatRecovery);
  }

  return {
    authenticate, roleOf, networksOf, hasTotp, list, create, update, remove, changeOwnPassword, recoveryStatus, createRecoveryCodes,
    startTotpSetup, confirmTotpSetup,
  };
}
