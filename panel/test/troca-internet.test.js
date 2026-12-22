// Troca de internet da loja: chave do endereço, confirmação em duas consultas, aviso juntando as máquinas, nomes e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { internetKey, cleanLabel } from '../src/public-ip.js';

const SENHA = 'senha-da-rede-1';
const MIN = 60e3;

test('internetKey: só endereços da internet; IPv6 vira o prefixo /64', () => {
  assert.equal(internetKey('200.150.10.20'), '200.150.10.20');
  assert.equal(internetKey('::ffff:200.150.10.20'), '200.150.10.20');
  for (const ip of ['10.0.0.1', '192.168.1.10', '172.20.0.1', '127.0.0.1', '100.64.0.5', '100.100.1.1', '169.254.1.1', '0.0.0.0', '', 'abc', undefined]) {
    assert.equal(internetKey(ip), null, String(ip));
  }
  assert.equal(internetKey('2804:14c:65a1:4000:1234:5678:9abc:def0'), '2804:14c:65a1:4000::/64');
  assert.equal(internetKey('2804:14c:65a1:4000::99'), '2804:14c:65a1:4000::/64');
  assert.equal(internetKey('2804:0014c::1'), null);   // inválido
  assert.equal(internetKey('fd00::1'), null);
  assert.equal(internetKey('fe80::1'), null);
  assert.equal(internetKey('::1'), null);
});

test('cleanLabel limita o tamanho e limpa caracteres de controle', () => {
  assert.equal(cleanLabel('  Fibra\n Vivo '), 'Fibra Vivo');
  assert.throws(() => cleanLabel('x'.repeat(31)), /30 caracteres/);
});

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({ TRUST_PROXY: '1' }, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  s.loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA, notifyOffline: true })).data;
  s.quieta = (await s.req('POST', '/api/admin/networks', { name: 'quieta', displayName: 'Quieta', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return node.ipAddresses.find((x) => x.includes('.'));
  };
  s.caixa = await entra('loja', 'caixa');
  s.gerencia = await entra('loja', 'gerencia');
  s.outra = await entra('quieta', 'pdv');
  // a consulta de cada minuto do app, saindo pelo IP público `pub` (o Caddy põe o X-Forwarded-For)
  s.consulta = async (ip, pub) => {
    const r = await s.req('POST', '/api/app/wake', { ip }, { admin: false, headers: { 'X-Forwarded-For': pub } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  return s;
}

test('troca confirmada em duas consultas, um aviso só para a loja, e nada para rede sem "Avisar"', async () => {
  const s = await cenario();
  try {
    for (const ip of [s.caixa, s.gerencia]) await s.consulta(ip, '200.1.1.1');
    await s.consulta(s.outra, '187.5.5.5');
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.length, 0, 'primeira vez não é troca');

    // uma consulta só por outro caminho não é troca
    await s.consulta(s.caixa, '177.9.9.9');
    await s.consulta(s.caixa, '200.1.1.1');
    s.avancar(5 * MIN);
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.length, 0);

    // a loja cai para o 4G: as duas máquinas, duas consultas cada
    for (let i = 0; i < 2; i++) for (const ip of [s.caixa, s.gerencia]) await s.consulta(ip, '177.9.9.9');
    await s.consulta(s.outra, '191.2.2.2');
    await s.consulta(s.outra, '191.2.2.2');
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.length, 0, 'espera 2 minutos para juntar');
    s.avancar(2 * MIN + 1000);
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.length, 1, JSON.stringify(s.avisos));
    assert.equal(s.avisos[0].kind, 'troca_internet');
    assert.match(s.avisos[0].html, /Loja &lt;Centro&gt;/);
    assert.match(s.avisos[0].html, /200\.1\.1\.1 → <b>177\.9\.9\.9<\/b> \((caixa, gerencia|gerencia, caixa)\)/);
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.length, 1, 'não repete');

    // tela: internet atual, trocas e nomes
    const q = (await s.req('GET', `/api/admin/networks/${s.loja.id}/quality?days=7`)).data;
    assert.deepEqual(q.internet.machines.map((m) => [m.name, m.key]).sort(), [['caixa', '177.9.9.9'], ['gerencia', '177.9.9.9']]);
    assert.equal(q.internet.changes.length, 2);
    assert.deepEqual(q.internet.internets.map((x) => x.key), ['177.9.9.9', '200.1.1.1']);
    const q2 = (await s.req('GET', `/api/admin/networks/${s.quieta.id}/quality?days=7`)).data;
    assert.equal(q2.internet.changes.length, 1, 'rede sem Avisar registra, só não avisa');
  } finally { s.close(); }
});

test('nomes das internets aparecem no aviso; só para internet já vista; cliente não muda', async () => {
  const s = await cenario();
  try {
    await s.consulta(s.caixa, '200.1.1.1');
    let r = await s.req('PUT', `/api/admin/networks/${s.loja.id}/internet-label`, { key: '9.9.9.9', label: 'x' });
    assert.equal(r.status, 404);
    r = await s.req('PUT', `/api/admin/networks/${s.loja.id}/internet-label`, { key: '200.1.1.1', label: 'Fibra' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    // IPv6: o fim muda a cada consulta, o prefixo é o mesmo; a troca é para o 4G (IPv6 de outro prefixo)
    await s.consulta(s.caixa, '2804:7f0:1:2:aaaa::1');
    await s.consulta(s.caixa, '2804:7f0:1:2:bbbb::2');
    r = await s.req('PUT', `/api/admin/networks/${s.loja.id}/internet-label`, { key: '2804:7f0:1:2::/64', label: '4G <Claro>' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    s.avancar(3 * MIN);
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.length, 1);
    assert.match(s.avisos[0].html, /Fibra \(200\.1\.1\.1\) → <b>4G &lt;Claro&gt; \(2804:7f0:1:2::\/64\)<\/b>/);
    // apagar o nome
    r = await s.req('PUT', `/api/admin/networks/${s.loja.id}/internet-label`, { key: '200.1.1.1', label: '' });
    assert.equal(r.status, 200);
    const q = (await s.req('GET', `/api/admin/networks/${s.loja.id}/quality?days=7`)).data;
    assert.equal(q.internet.internets.find((x) => x.key === '200.1.1.1').label, '');

    // cliente vê a internet da própria loja, mas não dá nome
    await s.req('POST', '/api/admin/users', { username: 'cli', password: 'senha-longa-123', role: 'cliente', networks: [s.loja.id] });
    const cli = await startCliente(s);
    const qc = await cli('GET', `/api/admin/networks/${s.loja.id}/quality?days=7`);
    assert.equal(qc.status, 200);
    assert.ok(qc.data.internet.machines.length);
    const pc = await cli('PUT', `/api/admin/networks/${s.loja.id}/internet-label`, { key: '200.1.1.1', label: 'x' });
    assert.equal(pc.status, 403);
  } finally { s.close(); }
});

async function startCliente(s) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(s.base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  const r = await f('POST', '/api/auth/login', { username: 'cli', password: 'senha-longa-123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return f;
}

test('pausa dos avisos silencia a troca; sem TRUST_PROXY nada é gravado', async () => {
  const s = await cenario();
  try {
    await s.consulta(s.caixa, '200.1.1.1');
    let r = await s.req('POST', `/api/admin/networks/${s.loja.id}/pause`, { hours: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    await s.consulta(s.caixa, '177.9.9.9');
    await s.consulta(s.caixa, '177.9.9.9');
    s.avancar(3 * MIN);
    await s.parts.publicIps.sweep();
    assert.equal(s.avisos.filter((a) => a.kind === 'troca_internet').length, 0);
  } finally { s.close(); }

  const s2 = await startServer({});
  try {
    await s2.login();
    await s2.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA });
    const j = await s2.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa' }, { admin: false });
    const ip = s2.hs._registerWithKey(j.data.authKey, 'caixa').ipAddresses.find((x) => x.includes('.'));
    await s2.req('POST', '/api/app/wake', { ip }, { admin: false, headers: { 'X-Forwarded-For': '200.1.1.1' } });
    assert.equal(s2.parts.db.prepare('SELECT COUNT(*) AS n FROM public_ips').get().n, 0);
  } finally { s2.close(); }
});

test('migração: banco antigo ganha as tabelas da troca de internet', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-ip-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  const db = openDb(dir);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const t of ['public_ips', 'public_ip_changes', 'internet_labels']) assert.ok(tables.includes(t), t);
});
