import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'rgconnect.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS networks (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      name          TEXT NOT NULL UNIQUE,          -- nome técnico = usuário no Headscale
      display_name  TEXT NOT NULL,
      description   TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      hs_user_id    TEXT,
      is_support    INTEGER NOT NULL DEFAULT 0,    -- rede de técnicos: acessa todas as redes
      join_enabled  INTEGER NOT NULL DEFAULT 1,
      max_members   INTEGER NOT NULL DEFAULT 50,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS invites (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id  INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      code        TEXT NOT NULL UNIQUE,
      max_uses    INTEGER NOT NULL DEFAULT 1,
      uses        INTEGER NOT NULL DEFAULT 0,
      expires_at  TEXT NOT NULL,
      note        TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id          TEXT PRIMARY KEY,
      username    TEXT NOT NULL,
      expires_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS join_requests (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      network_id  INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      token_hash  TEXT NOT NULL,
      hostname    TEXT NOT NULL,
      ip          TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'pending',   -- pending, approved, rejected, used
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at  TEXT,
      decided_by  TEXT
    );

    -- Versão do app Windows que cada máquina informa (autodeclarada, só para exibição). Chave: IP da máquina na VPN.
    CREATE TABLE IF NOT EXISTS app_versions (
      ip          TEXT PRIMARY KEY,
      version     TEXT NOT NULL,
      reported_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Histórico dos avisos pelo Telegram (enviados e falhos), para notar que ele parou sem entrar no VPS.
    CREATE TABLE IF NOT EXISTS notice_log (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      ts    TEXT NOT NULL DEFAULT (datetime('now')),
      kind  TEXT NOT NULL,
      ok    INTEGER NOT NULL,
      text  TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT ''
    );

    -- Ligações entre redes: as máquinas da rede "de" podem iniciar conexões para a rede "para" (um sentido).
    -- Nos dois sentidos são duas linhas.
    CREATE TABLE IF NOT EXISTS network_links (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      from_id     INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      to_id       INTEGER NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      created_by  TEXT NOT NULL DEFAULT '',
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (from_id, to_id),
      CHECK (from_id <> to_id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      ts      TEXT NOT NULL DEFAULT (datetime('now')),
      actor   TEXT NOT NULL,
      action  TEXT NOT NULL,
      detail  TEXT NOT NULL DEFAULT '',
      ip      TEXT NOT NULL DEFAULT ''
    );
  `);

  // Migrações de bancos criados por versões anteriores.
  const cols = db.prepare('PRAGMA table_info(networks)').all().map((c) => c.name);
  if (!cols.includes('require_approval')) {
    db.exec('ALTER TABLE networks ADD COLUMN require_approval INTEGER NOT NULL DEFAULT 0');
  }
  if (!cols.includes('notify_offline')) {
    db.exec('ALTER TABLE networks ADD COLUMN notify_offline INTEGER NOT NULL DEFAULT 0');
  }
  const reqCols = db.prepare('PRAGMA table_info(join_requests)').all().map((c) => c.name);
  if (!reqCols.includes('auth_id')) {
    // pedido de entrada de um celular: o código de registro (hskey-authreq-...) que o Headscale mostrou no celular
    db.exec("ALTER TABLE join_requests ADD COLUMN auth_id TEXT NOT NULL DEFAULT ''");
  }
  const verCols = db.prepare('PRAGMA table_info(app_versions)').all().map((c) => c.name);
  if (!verCols.includes('health')) {
    // lista JSON de códigos de saúde que o app informou (só exibição)
    db.exec("ALTER TABLE app_versions ADD COLUMN health TEXT NOT NULL DEFAULT '[]'");
  }
  const linkCols = db.prepare('PRAGMA table_info(network_links)').all().map((c) => c.name);
  if (!linkCols.includes('machines')) {
    // '' = todas as máquinas da rede de origem; senão, lista JSON com os ids das máquinas que podem iniciar conexões
    db.exec("ALTER TABLE network_links ADD COLUMN machines TEXT NOT NULL DEFAULT ''");
  }
  return db;
}

export function audit(db, { actor, action, detail = '', ip = '' }) {
  db.prepare('INSERT INTO audit_log (actor, action, detail, ip) VALUES (?, ?, ?, ?)')
    .run(actor, action, typeof detail === 'string' ? detail : JSON.stringify(detail), ip || '');
  db.prepare("DELETE FROM audit_log WHERE ts < datetime('now', '-180 days')").run();
}
