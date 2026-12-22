// Backup do banco da loja: só administrador liga (horário 1h a 5h), a política ganha só a regra estreita (máquina -> VPS na porta
// 41680), a consulta de cada minuto entrega a configuração sem senha, resultado só de máquina ligada, avisos de falha e de 26 horas,
// desligar tira a regra, sem BACKUP_SERVIDOR_IP nada acontece, e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanConfig, createPgBackup } from '../src/pg-backup.js';
import { buildPolicy } from '../src/policy.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const H = 3600e3;
const VPS = '100.64.0.250';

test('cleanConfig', () => {
  assert.deepEqual(cleanConfig({ db: 'nca_adm', hour: 2 }), { db: 'nca_adm', user: 'postgres', port: 5432, hour: 2, enabled: true });
  assert.equal(cleanConfig({ db: 'x', user: 'pdv', port: 5433, hour: 5, enabled: false }).enabled, false);
  for (const ruim of [{ db: '', hour: 2 }, { db: 'a b', hour: 2 }, { db: 'x;drop', hour: 2 }, { db: '-x', hour: 2 }, { db: 'x', hour: 0 }, { db: 'x', hour: 6 },
    { db: 'x', hour: 2.5 }, { db: 'x', hour: 2, port: 70000 }, { db: 'x', hour: 2, user: 'a"b' }]) assert.throws(() => cleanConfig(ruim), undefined, JSON.stringify(ruim));
});

test('buildPolicy: regras extras só no fim e nunca sem redes', () => {
  const g = { src: ['100.64.0.1'], dst: [VPS], ip: ['tcp:41680'] };
  assert.deepEqual(buildPolicy([{ name: 'a' }], {}, [], [], [g]).grants.at(-1), g);
  assert.deepEqual(buildPolicy([], {}, [], [], [g]).grants, []);
  assert.equal(buildPolicy([{ name: 'a' }], {}, [], [], [{ src: [], dst: [VPS], ip: ['*'] }]).grants.length, 1, 'regra vazia ignorada');
});

async function cenario(env = { BACKUP_SERVIDOR_IP: VPS }) {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer(env, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  s.loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  const entra = async (nome) => {
    const r = await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: nome }, { admin: false });
    return s.hs._registerWithKey(r.data.authKey, nome);
  };
  s.servidor = await entra('servidor');
  s.caixa = await entra('caixa');
  s.ip = (n) => n.ipAddresses.find((x) => x.includes('.'));
  s.wake = async (n) => (await s.req('POST', '/api/app/wake', { ip: s.ip(n) }, { admin: false })).data.pgBackup;
  s.result = async (n, body) => s.req('POST', '/api/app/pgbackup', { ip: s.ip(n), ...body }, { admin: false });
  s.politica = async () => JSON.parse(await s.hs.getPolicy()).grants;
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [s.loja.id] });
  s.entra = async (u) => {
    let cookie = '';
    const f = async (method, url, body) => {
      const res = await fetch(s.base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    await f('POST', '/api/auth/login', { username: u, password: SENHA_CONTA });
    return f;
  };
  return s;
}

test('ligar: só administrador; política ganha só máquina -> VPS na porta 41680; consulta entrega sem senha; desligar tira', async () => {
  const s = await cenario();
  try {
    assert.equal(await s.wake(s.servidor), null, 'nada ligado');
    const tec = await s.entra('tec');
    assert.equal((await tec('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 2 })).status, 403);
    assert.equal((await tec('GET', `/api/admin/members/${s.servidor.id}/pg-backup`)).status, 200, 'técnico vê');
    const cli = await s.entra('cli');
    assert.equal((await cli('GET', '/api/admin/pg-backups')).status, 403);
    assert.equal((await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 9 })).status, 400);

    const antes = (await s.politica()).length;
    let r = await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', user: 'postgres', port: 5432, hour: 3, password: 'nunca-guardar' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.hour, 3);
    assert.equal(JSON.stringify(r.data).includes('nunca-guardar'), false);
    const g = await s.politica();
    assert.equal(g.length, antes + 1);
    assert.deepEqual(g.at(-1), { src: [s.ip(s.servidor)], dst: [VPS], ip: ['tcp:41680'] });
    // nada sobre senha fica no banco do painel
    const tabela = s.parts.db.prepare('SELECT * FROM pg_backups').all();
    assert.equal(JSON.stringify(tabela).includes('nunca-guardar'), false);

    assert.deepEqual(await s.wake(s.servidor), { db: 'nca_adm', user: 'postgres', port: 5432, hour: 3, server: VPS, serverPort: 41680 });
    assert.equal(await s.wake(s.caixa), null, 'outra máquina não recebe');
    assert.equal(await s.req('POST', '/api/app/wake', { ip: '100.64.99.99' }, { admin: false }).then((x) => x.data.pgBackup), null);

    // mudar o horário não mexe na política; desligar tira a regra e a consulta para
    r = await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 4 });
    assert.equal((await s.wake(s.servidor)).hour, 4);
    await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 4, enabled: false });
    assert.equal((await s.politica()).length, antes);
    assert.equal(await s.wake(s.servidor), null);
    await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 4 });
    assert.equal((await s.politica()).length, antes + 1);
    assert.equal((await s.req('DELETE', `/api/admin/members/${s.servidor.id}/pg-backup`)).status, 200);
    assert.equal((await s.politica()).length, antes);
    assert.equal((await s.req('DELETE', `/api/admin/members/${s.servidor.id}/pg-backup`)).status, 404);

    const audit = (await s.req('GET', '/api/admin/audit')).data.filter((x) => x.action.startsWith('pg_backup'));
    assert.ok(audit.length >= 4);
    assert.equal(JSON.stringify(audit).includes('nunca-guardar'), false);
  } finally { s.close(); }
});

test('resultados: só de máquina ligada; falha avisa; sem senha repetido não enche; 26 horas sem backup avisa uma vez', async () => {
  const s = await cenario();
  try {
    await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 2 });
    await s.result(s.caixa, { status: 'feito', bytes: 10 });
    assert.equal((await s.req('GET', `/api/admin/members/${s.caixa.id}/pg-backup`)).data.runs.length, 0, 'máquina sem backup ligado não registra');

    await s.result(s.servidor, { status: 'feito', bytes: 52428800, file: '20261224-020000-nca_adm.dump.age', durationSec: 95 });
    let v = (await s.req('GET', `/api/admin/members/${s.servidor.id}/pg-backup`)).data;
    assert.equal(v.runs[0].status, 'feito');
    assert.equal(v.runs[0].bytes, 52428800);
    assert.equal(v.config.lastOkAt, '2026-12-24T12:00:00Z');
    assert.equal(s.avisos.length, 0);

    s.avancar(H);
    await s.result(s.servidor, { status: 'sem_senha' });
    await s.result(s.servidor, { status: 'sem_senha' });
    v = (await s.req('GET', `/api/admin/members/${s.servidor.id}/pg-backup`)).data;
    assert.equal(v.runs.filter((x) => x.status === 'sem_senha').length, 1, 'a mesma falha não repete no mesmo dia');
    assert.equal(s.avisos.length, 1);
    assert.match(s.avisos[0].html, /Backup do banco falhou.*servidor.*nca_adm.*senha/);
    assert.equal(s.avisos[0].kind, 'backup_banco');
    await s.result(s.servidor, { status: 'qualquer', detail: 'pg_dump: <erro> de conexão' });
    assert.match(s.avisos[1].html, /&lt;erro&gt;/, 'texto do app escapado');

    // 26 horas depois do último feito: aviso uma vez
    s.avancar(24 * H);
    assert.deepEqual(await s.parts.pgBackup.sweep(), [], 'ainda dentro das 26 horas');
    s.avancar(2 * H);
    assert.deepEqual(await s.parts.pgBackup.sweep(), ['servidor']);
    assert.deepEqual(await s.parts.pgBackup.sweep(), [], 'uma vez');
    assert.match(s.avisos.at(-1).html, /Sem backup do banco<\/b> há mais de 26 horas/);
    // um feito libera o próximo aviso
    await s.result(s.servidor, { status: 'feito', bytes: 1 });
    s.avancar(27 * H);
    assert.deepEqual(await s.parts.pgBackup.sweep(), ['servidor']);

    const lista = (await s.req('GET', '/api/admin/pg-backups')).data;
    assert.equal(lista.serverReady, true);
    assert.equal(lista.machines[0].name, 'servidor');
    assert.equal(lista.machines[0].last.status, 'feito');
  } finally { s.close(); }
});

test('sem BACKUP_SERVIDOR_IP: não liga, nada na consulta, nada na política', async () => {
  const s = await cenario({});
  try {
    const antes = (await s.politica()).length;
    const r = await s.req('PUT', `/api/admin/members/${s.servidor.id}/pg-backup`, { db: 'nca_adm', hour: 2 });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /BACKUP_SERVIDOR_IP/);
    assert.equal(await s.wake(s.servidor), null);
    assert.equal((await s.politica()).length, antes);
    assert.equal((await s.req('GET', '/api/admin/pg-backups')).data.serverReady, false);
  } finally { s.close(); }
});

test('máquina ligada antes e BACKUP_SERVIDOR_IP tirado depois: sem regra e sem pedido', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-pg-'));
  const db = openDb(dir);
  const node = { id: '7', name: 'srv', user: { name: 'loja' }, ipAddresses: ['100.64.0.7'] };
  const hs = { listNodes: async () => [node] };
  createPgBackup({ db, hs, serverIp: VPS }).configure(node, { db: 'nca_adm', hour: 2 }, 'admin');
  const com = createPgBackup({ db, hs, serverIp: VPS });
  assert.equal(com.grants([node]).length, 1);
  const sem = createPgBackup({ db, hs, serverIp: '' });
  assert.deepEqual(sem.grants([node]), []);
  assert.equal(await sem.configFor('100.64.0.7'), null);
  assert.deepEqual(createPgBackup({ db, hs, serverIp: '8.8.8.8' }).grants([node]), [], 'só IP da VPN');
});

test('remover a máquina esquece o backup', async () => {
  const s = await cenario();
  try {
    await s.req('PUT', `/api/admin/members/${s.caixa.id}/pg-backup`, { db: 'nca_adm', hour: 2 });
    assert.equal((await s.req('DELETE', `/api/admin/members/${s.caixa.id}`)).status, 200);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS n FROM pg_backups').get().n, 0);
    assert.equal((await s.politica()).some((g) => g.dst.includes(VPS)), false);
  } finally { s.close(); }
});

test('implantação: BACKUP_SERVIDOR_IP chega ao painel e está no .env.example', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  assert.match(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'), /BACKUP_SERVIDOR_IP: \$\{BACKUP_SERVIDOR_IP:-\}/);
  assert.match(fs.readFileSync(path.join(root, '.env.example'), 'utf8'), /^BACKUP_SERVIDOR_IP=/m);
});

test('migração: banco antigo ganha as tabelas do backup do banco', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-pg-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  const db = openDb(dir);
  for (const t of ['pg_backups', 'pg_backup_runs']) assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(t), t);
});
