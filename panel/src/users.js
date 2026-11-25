// Contas do painel.
//  - O dono (ADMIN_USER / ADMIN_PASSWORD do .env) é sempre administrador e não pode ser removido pelo painel.
//  - Outras contas ficam no banco, com papel "admin" ou "tecnico" e 2FA opcional.

import crypto from 'node:crypto';
import { hashPassword, verifyPassword, safeEqualStrings, totpStep } from './auth.js';

export const ROLES = { admin: 'Administrador', tecnico: 'Técnico' };
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export class AuthError extends Error {
  constructor(message, status = 400, extra = {}) { super(message); this.status = status; Object.assign(this, extra); }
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
  `);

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
  });

  /** Confere usuário, senha e código. Retorna { username, role } ou lança AuthError. */
  function authenticate(username, password, totp) {
    const name = String(username || '').trim().toLowerCase();
    if (safeEqualStrings(name, String(ownerUser).toLowerCase())) {
      const okPass = safeEqualStrings(password || '', ownerPassword);
      if (!okPass) throw new AuthError('Usuário, senha ou código incorretos.', 401);
      if (ownerTotp && !totp) throw needCode();
      if (ownerTotp) checkTotp(String(ownerUser).toLowerCase(), ownerTotp, totp);
      return { username: ownerUser, role: 'admin', owner: true };
    }
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(name);
    // Mesmo sem usuário, calcula um hash para o tempo de resposta não revelar quem existe.
    const okPass = verifyPassword(String(password || ''), u ? u.password_hash : hashPassword('x'));
    if (!u || !okPass || u.disabled) throw new AuthError('Usuário, senha ou código incorretos.', 401);
    if (u.totp_secret && !totp) throw needCode();
    if (u.totp_secret) checkTotp(u.username, u.totp_secret, totp);
    db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(u.id);
    return { username: u.username, role: u.role, owner: false };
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

  function list() {
    const owner = { id: 0, username: ownerUser, displayName: 'Dono (definido no .env)', role: 'admin', roleName: ROLES.admin,
      totp: !!ownerTotp, disabled: false, owner: true };
    return [owner, ...db.prepare('SELECT * FROM users ORDER BY username').all().map(dto)];
  }

  function validatePassword(p) {
    if (!p || String(p).length < 10) throw new AuthError('A senha precisa ter pelo menos 10 caracteres.');
  }

  function create({ username, displayName = '', password, role = 'tecnico', totp = false }) {
    const name = String(username || '').trim().toLowerCase();
    if (!USERNAME_RE.test(name)) throw new AuthError('Usuário inválido: 2 a 32 caracteres, letras minúsculas, números, ponto, hífen ou sublinhado.');
    if (name === String(ownerUser).toLowerCase() || db.prepare('SELECT 1 FROM users WHERE username = ?').get(name)) {
      throw new AuthError('Já existe um usuário com esse nome.', 409);
    }
    if (!ROLES[role]) throw new AuthError('Papel inválido.');
    validatePassword(password);
    const secret = totp ? newTotpSecret() : null;
    const info = db.prepare(`
      INSERT INTO users (username, display_name, password_hash, role, totp_secret) VALUES (?, ?, ?, ?, ?)
    `).run(name, String(displayName).slice(0, 80), hashPassword(String(password)), role, secret);
    const u = dto(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
    return { ...u, totpSecret: secret, totpUri: secret ? `otpauth://totp/RGConnect:${name}?secret=${secret}&issuer=RGConnect` : null };
  }

  /**
   * ctx = { actor, sessionId }: quem está alterando e a sessão dele. Ninguém desativa, rebaixa ou remove a própria conta
   * pelo painel (evita se trancar para fora por engano; peça a outro administrador). Trocar senha ou 2FA, ou desativar,
   * encerra as sessões da conta: a sessão antiga não pode continuar valendo (nem voltar a valer se a conta for reativada).
   */
  function update(id, { displayName, role, disabled, password, resetTotp, removeTotp }, ctx = {}) {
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
    if (disabled !== undefined) { sets.push('disabled = ?'); vals.push(disabled ? 1 : 0); }
    if (password) { validatePassword(password); sets.push('password_hash = ?'); vals.push(hashPassword(String(password))); }
    let secret = null;
    if (resetTotp) { secret = newTotpSecret(); sets.push('totp_secret = ?'); vals.push(secret); }
    else if (removeTotp) { sets.push('totp_secret = NULL'); }
    if (sets.length) db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals, u.id);
    // Quem troca a própria senha/2FA mantém a sessão atual; as outras (outros navegadores) caem.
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
    return dto(u);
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

  return { authenticate, roleOf, list, create, update, remove, changeOwnPassword };
}
