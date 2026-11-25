// Busca e exportação do registro de atividades (tabela audit_log).
import { UserError } from './service.js';

export const MAX_PAGE = 500;
export const MAX_EXPORT = 50000;

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const pad = (n) => String(n).padStart(2, '0');
// ts é gravado em UTC no formato 'AAAA-MM-DD HH:MM:SS'
const toSqlUtc = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};

function parseDate(value, label) {
  const ms = Date.parse(String(value));
  if (Number.isNaN(ms)) throw new UserError(`Data inválida em "${label}".`);
  return ms;
}

const likeEscape = (s) => String(s).replace(/[\\%_]/g, (c) => `\\${c}`);

/** Monta o WHERE a partir dos filtros: action (exata), actor, q (texto livre), from, to. */
export function buildWhere({ action, actor, q, from, to } = {}) {
  const where = [];
  const args = [];
  if (action) { where.push('action = ?'); args.push(String(action).slice(0, 60)); }
  if (actor) { where.push("actor LIKE ? ESCAPE '\\'"); args.push(`%${likeEscape(String(actor).slice(0, 80))}%`); }
  if (q) {
    const like = `%${likeEscape(String(q).slice(0, 120))}%`;
    where.push("(actor LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\')");
    args.push(like, like, like, like);
  }
  if (from) { where.push('ts >= ?'); args.push(toSqlUtc(parseDate(from, 'de'))); }
  if (to) {
    const ms = parseDate(to, 'até');
    if (DATE_ONLY.test(String(to))) { where.push('ts < ?'); args.push(toSqlUtc(ms + 86400e3)); } // dia inteiro
    else { where.push('ts <= ?'); args.push(toSqlUtc(ms)); }
  }
  return { sql: where.length ? `WHERE ${where.join(' AND ')}` : '', args };
}

export function searchAudit(db, filters = {}) {
  const limit = Math.max(1, Math.min(Number(filters.limit) || 100, MAX_PAGE));
  const offset = Math.max(0, Math.floor(Number(filters.offset) || 0));
  const { sql, args } = buildWhere(filters);
  const total = db.prepare(`SELECT COUNT(*) AS c FROM audit_log ${sql}`).get(...args).c;
  const rows = db.prepare(`SELECT * FROM audit_log ${sql} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  return { rows, total, hasMore: offset + rows.length < total, limit, offset };
}

export function auditActions(db) {
  return db.prepare('SELECT DISTINCT action FROM audit_log ORDER BY action').all().map((r) => r.action);
}

/**
 * Uma célula de CSV. Texto que começa com = + - @ (ou tab/CR) vira fórmula no Excel: parte do registro vem de
 * quem não tem login (nome de máquina em pedido de entrada), então é neutralizado com um apóstrofo na frente.
 */
export function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV com ';' (o Excel em português usa ';') e BOM UTF-8 (para os acentos abrirem certo). Datas em UTC, formato ISO. */
export function auditCsv(db, filters = {}) {
  const { sql, args } = buildWhere(filters);
  const rows = db.prepare(`SELECT * FROM audit_log ${sql} ORDER BY id DESC LIMIT ?`).all(...args, MAX_EXPORT);
  const lines = [['Data (UTC)', 'Quem', 'Acao', 'Detalhes', 'IP'].join(';')];
  for (const r of rows) {
    lines.push([`${r.ts.replace(' ', 'T')}Z`, r.actor, r.action, r.detail, r.ip].map(csvCell).join(';'));
  }
  return { csv: `﻿${lines.join('\r\n')}\r\n`, count: rows.length, truncated: rows.length === MAX_EXPORT };
}
