import crypto from 'node:crypto';

// ---------- senhas (scrypt) ----------

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return false;
  const [, saltB64, hashB64] = stored.split('$');
  const expected = Buffer.from(hashB64, 'base64');
  const got = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
    N: 16384, r: 8, p: 1,
  });
  return crypto.timingSafeEqual(expected, got);
}

export function safeEqualStrings(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------- TOTP (RFC 6238) ----------

function base32Decode(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(input).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpCode(secret, time = Date.now(), step = 30) {
  const counter = Math.floor(time / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0xf;
  const bin = ((hmac[offset] & 0x7f) << 24) | (hmac[offset + 1] << 16) | (hmac[offset + 2] << 8) | hmac[offset + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

/** Retorna o passo (período de 30 s) em que o código vale, ou null se estiver errado. */
export function totpStep(secret, code, time = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  let found = null;
  for (const drift of [-1, 0, 1]) {
    // Percorre as três janelas sempre, para o tempo de resposta não revelar qual acertou.
    const t = time + drift * 30000;
    if (safeEqualStrings(totpCode(secret, t), c)) found = Math.floor(t / 1000 / 30);
  }
  return found;
}

export function verifyTotp(secret, code, time = Date.now()) {
  return totpStep(secret, code, time) !== null;
}

// ---------- sessões ----------

const SESSION_HOURS = 12;
export const COOKIE_NAME = 'rgc_sess';

export function createSessionStore(db, secret) {
  const sign = (id) => crypto.createHmac('sha256', secret).update(id).digest('base64url');

  return {
    create(username) {
      const id = crypto.randomBytes(32).toString('base64url');
      const expires = Date.now() + SESSION_HOURS * 3600 * 1000;
      db.prepare('INSERT INTO sessions (id, username, expires_at) VALUES (?, ?, ?)').run(id, username, expires);
      db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
      return { token: `${id}.${sign(id)}`, maxAge: SESSION_HOURS * 3600 * 1000 };
    },
    get(token) {
      if (!token || typeof token !== 'string') return null;
      const [id, sig] = token.split('.');
      if (!id || !sig || !safeEqualStrings(sign(id), sig)) return null;
      const row = db.prepare('SELECT username, expires_at FROM sessions WHERE id = ?').get(id);
      if (!row || row.expires_at < Date.now()) return null;
      return { id, username: row.username };
    },
    destroy(token) {
      const [id] = String(token || '').split('.');
      if (id) db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    },
  };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// ---------- limite de tentativas ----------

export function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
  }, 60000).unref();
  function hit(key) {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset < now) {
      e = { count: 0, reset: now + windowMs };
      hits.set(key, e);
    }
    e.count += 1;
    return { allowed: e.count <= max, retryAfterSec: Math.ceil((e.reset - now) / 1000) };
  }
  /** Consulta sem contar: já atingiu o limite nesta janela? */
  hit.blocked = (key) => {
    const now = Date.now();
    const e = hits.get(key);
    if (!e || e.reset < now) return { blocked: false, retryAfterSec: 0 };
    return { blocked: e.count >= max, retryAfterSec: Math.ceil((e.reset - now) / 1000) };
  };
  return hit;
}

export function randomCode(len = 10) {
  // Sem caracteres ambíguos (0/O, 1/l/I).
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += alphabet[bytes[i] % alphabet.length];
  return s;
}
