// Grupos de lojas: quem pode, validação, filtro na lista de redes, mensagem e pausa para o grupo, rede apagada e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';

function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  f.entrar = async (username) => { const r = await f('POST', '/api/auth/login', { username, password: SENHA_CONTA }); assert.equal(r.status, 200, JSON.stringify(r.data)); };
  return f;
}

async function cenario() {
  const s = await startServer();
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  const rede = async (name, extra = {}) => (await s.req('POST', '/api/admin/networks', { name, displayName: name.toUpperCase(), password: SENHA, notifyOffline: true, ...extra })).data;
  s.a = await rede('loja-a');
  s.b = await rede('loja-b');
  s.c = await rede('loja-c');
  s.sup = await rede('suporte', { isSupport: true });
  const entra = async (r, nome) => {
    const j = await s.req('POST', '/api/join', { network: r, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(j.status, 200, JSON.stringify(j.data));
    return s.hs._registerWithKey(j.data.authKey, nome);
  };
  s.na = await entra('loja-a', 'caixa-a');
  s.nb = await entra('loja-b', 'caixa-b');
  s.nc = await entra('loja-c', 'caixa-c');
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [s.a.id] });
  return s;
}

test('administrador cria, edita e apaga; técnico só vê; cliente não vê', async () => {
  const s = await cenario();
  try {
    let r = await s.req('POST', '/api/admin/groups', { name: '  Rede  Delícias ', networks: [s.a.id, s.b.id] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const g = r.data;
    assert.equal(g.name, 'Rede Delícias');
    assert.deepEqual(g.networks.sort(), [s.a.id, s.b.id].sort());
    assert.equal((await s.req('POST', '/api/admin/groups', { name: 'rede delícias' })).status, 409);
    assert.equal((await s.req('POST', '/api/admin/groups', { name: '' })).status, 400);
    assert.equal((await s.req('POST', '/api/admin/groups', { name: 'x'.repeat(41) })).status, 400);
    assert.equal((await s.req('POST', '/api/admin/groups', { name: 'Sup', networks: [s.sup.id] })).status, 400, 'rede de suporte não entra');
    assert.equal((await s.req('POST', '/api/admin/groups', { name: 'X', networks: [9999] })).status, 404);

    // lista de redes traz os grupos de cada uma (equipe)
    let nets = (await s.req('GET', '/api/admin/networks')).data;
    assert.deepEqual(nets.find((n) => n.id === s.a.id).groups, ['Rede Delícias']);
    assert.deepEqual(nets.find((n) => n.id === s.c.id).groups, []);

    r = await s.req('PUT', `/api/admin/groups/${g.id}`, { name: 'Delícias', networks: [s.b.id, s.c.id] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    nets = (await s.req('GET', '/api/admin/networks')).data;
    assert.deepEqual(nets.find((n) => n.id === s.a.id).groups, []);
    assert.deepEqual(nets.find((n) => n.id === s.c.id).groups, ['Delícias']);

    const tec = navegador(s.base); await tec.entrar('tec');
    assert.equal((await tec('GET', '/api/admin/groups')).data.length, 1);
    assert.equal((await tec('POST', '/api/admin/groups', { name: 'Y' })).status, 403);
    assert.equal((await tec('PUT', `/api/admin/groups/${g.id}`, { name: 'Y' })).status, 403);
    assert.equal((await tec('POST', `/api/admin/groups/${g.id}/message`, { text: 'oi' })).status, 403);
    assert.equal((await tec('POST', `/api/admin/groups/${g.id}/pause`, { hours: 2 })).status, 403);
    assert.equal((await tec('DELETE', `/api/admin/groups/${g.id}`)).status, 403);

    const cli = navegador(s.base); await cli.entrar('cli');
    assert.equal((await cli('GET', '/api/admin/groups')).status, 403);
    const cnets = (await cli('GET', '/api/admin/networks')).data;
    assert.equal(cnets.length, 1);
    assert.equal(cnets[0].groups, undefined, 'cliente não recebe os grupos');

    assert.equal((await s.req('DELETE', `/api/admin/groups/${g.id}`)).status, 200);
    assert.equal((await s.req('GET', '/api/admin/groups')).data.length, 0);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS n FROM network_group_members').get().n, 0);
  } finally { s.close(); }
});

test('mensagem para o grupo chega só às máquinas das lojas do grupo; pausa e retomada do grupo inteiro', async () => {
  const s = await cenario();
  try {
    const g = (await s.req('POST', '/api/admin/groups', { name: 'Cliente X', networks: [s.a.id, s.b.id] })).data;
    let r = await s.req('POST', `/api/admin/groups/${g.id}/message`, { text: 'Atualização do sistema às 22h' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.count, 2);
    const ipOf = (n) => n.ipAddresses.find((x) => x.includes('.'));
    const recebe = async (n) => (await s.req('POST', '/api/app/wake', { ip: ipOf(n) }, { admin: false })).data.messages;
    assert.equal((await recebe(s.na)).length, 1);
    assert.equal((await recebe(s.nb)).length, 1);
    assert.equal((await recebe(s.nc)).length, 0, 'loja fora do grupo não recebe');

    // grupo vazio não manda nada
    const vazio = (await s.req('POST', '/api/admin/groups', { name: 'Vazio' })).data;
    assert.equal((await s.req('POST', `/api/admin/groups/${vazio.id}/message`, { text: 'x' })).status, 400);

    assert.equal((await s.req('POST', `/api/admin/groups/${g.id}/pause`, { hours: 999 })).status, 400);
    assert.ok(!(await s.req('GET', '/api/admin/networks')).data.some((n) => n.alertsPausedUntil), 'horas inválidas não pausam nada');
    r = await s.req('POST', `/api/admin/groups/${g.id}/pause`, { hours: 3 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let nets = (await s.req('GET', '/api/admin/networks')).data;
    assert.ok(nets.find((n) => n.id === s.a.id).alertsPausedUntil);
    assert.ok(nets.find((n) => n.id === s.b.id).alertsPausedUntil);
    assert.ok(!nets.find((n) => n.id === s.c.id).alertsPausedUntil);
    assert.equal(s.avisos.filter((a) => a.kind === 'pausa_avisos').length, 1, 'um aviso só para o grupo');
    assert.match(s.avisos[0].html, /2 lojas do grupo <b>Cliente X<\/b>/);

    r = await s.req('DELETE', `/api/admin/groups/${g.id}/pause`);
    assert.equal(r.status, 200);
    assert.equal(r.data.networks, 2);
    nets = (await s.req('GET', '/api/admin/networks')).data;
    assert.ok(!nets.some((n) => n.alertsPausedUntil));

    // rede apagada sai do grupo
    assert.equal((await s.req('DELETE', `/api/admin/networks/${s.b.id}`)).status, 200);
    const depois = (await s.req('GET', '/api/admin/groups')).data.find((x) => x.id === g.id);
    assert.deepEqual(depois.networks, [s.a.id]);
  } finally { s.close(); }
});

test('migração: banco antigo ganha as tabelas de grupos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-grp-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  const db = openDb(dir);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  for (const t of ['network_groups', 'network_group_members']) assert.ok(tables.includes(t), t);
});
