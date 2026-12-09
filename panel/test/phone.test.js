import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { extractAuthId } from '../src/service.js';
import { openDb } from '../src/db.js';

const SENHA = 'senha-da-rede-1';
const ID = (c = 'a') => 'hskey-authreq-' + c.repeat(24);

async function cenario(extra = {}, envExtra = {}) {
  const avisos = [];
  const notifier = { enabled: true, send: async (html, o) => { avisos.push({ html, kind: o && o.kind }); return true; }, setListener() {}, check() {} };
  const s = await startServer(envExtra, { notifier });
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'celulares', password: SENHA, ...extra })).data;
  const entrar = (body) => s.req('POST', '/api/join/phone', { network: 'celulares', password: SENHA, ...body }, { admin: false });
  return { s, net, entrar, avisos };
}

test('extractAuthId: aceita o código, o endereço da página ou o comando inteiro; recusa o que não é um código', () => {
  const id = 'hskey-authreq-TJVA5sItXupdwqqBMt0IztYi';
  assert.equal(extractAuthId(id), id);
  assert.equal(extractAuthId(`https://hs.rgconnect.tech/register/${id}`), id);
  assert.equal(extractAuthId(`headscale auth register --auth-id ${id} --user USERNAME`), id);
  assert.equal(extractAuthId(`  ${id}\n`), id);
  assert.equal(extractAuthId(id + 'X'), null, 'longo demais: pode ter colado texto junto');
  assert.equal(extractAuthId('hskey-authreq-curto'), null);
  assert.equal(extractAuthId('hskey-api-' + 'a'.repeat(24)), null, 'outro tipo de chave (de API) não serve');
  assert.equal(extractAuthId(''), null);
  assert.equal(extractAuthId(null), null);
  assert.equal(extractAuthId({}), null);
});

test('entrar pelo celular com a senha da rede: registra o celular, uma vez só', async () => {
  const { s, entrar } = await cenario();
  try {
    s.hs._addAuthRequest(ID(), 'galaxy-s24');
    const r = await entrar({ code: `headscale auth register --auth-id ${ID()} --user USERNAME` });
    assert.equal(r.status, 200);
    assert.deepEqual({ phone: r.data.phone, hostname: r.data.hostname, rede: r.data.networkName }, { phone: true, hostname: 'galaxy-s24', rede: 'celulares' });
    assert.match(r.data.ip, /^100\.64\.0\.\d+$/);
    const nodes = await s.hs.listNodes('celulares');
    assert.deepEqual(nodes.map((n) => n.name), ['galaxy-s24']);

    const audit = (await s.req('GET', '/api/admin/audit')).data;
    const a = audit.find((x) => x.action === 'join' && /celular/.test(x.detail));
    assert.ok(a && /"via":"senha"/.test(a.detail) && /celulares/.test(a.detail));
    assert.ok(!JSON.stringify(audit).includes(ID()), 'o código do celular não vai para o registro');

    // o mesmo código não vale de novo
    const again = await entrar({ code: ID() });
    assert.equal(again.status, 410);
    assert.match(again.data.error, /não existe mais ou expirou/);
    assert.equal((await s.hs.listNodes('celulares')).length, 1);
  } finally { s.close(); }
});

test('código inválido, senha errada, rede com entrada fechada e rede cheia', async () => {
  const { s, net, entrar } = await cenario({ maxMembers: 1 });
  try {
    let r = await entrar({ code: 'qualquer-coisa' });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /começa com "hskey-authreq-"/);
    r = await entrar({ code: ID('b') });   // bem formado, mas ninguém pediu (cache de registro vazio)
    assert.equal(r.status, 410);
    r = await s.req('POST', '/api/join/phone', { network: 'celulares', password: 'errada-errada', code: ID() }, { admin: false });
    assert.equal(r.status, 403);
    assert.equal((await s.hs.listNodes('celulares')).length, 0, 'senha errada não registra nada');

    s.hs._addAuthRequest(ID('c'), 'primeiro');
    assert.equal((await entrar({ code: ID('c') })).status, 200);
    s.hs._addAuthRequest(ID('d'), 'segundo');
    r = await entrar({ code: ID('d') });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /limite de 1 membros/);

    await s.req('PATCH', `/api/admin/networks/${net.id}`, { joinEnabled: false, maxMembers: 10 });
    r = await entrar({ code: ID('d') });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /não está aceitando novos membros/);
  } finally { s.close(); }
});

test('senhas erradas pelo celular contam no mesmo limite da rede (e travam)', async () => {
  const { s } = await cenario();
  try {
    let ultimo;
    for (let i = 0; i < 11; i++) ultimo = await s.req('POST', '/api/join/phone', { network: 'celulares', password: 'errada-' + i, code: ID() }, { admin: false });
    assert.equal(ultimo.status, 429);
    // o travamento vale também para a entrada normal da mesma rede
    const normal = await s.req('POST', '/api/join', { network: 'celulares', password: SENHA, hostname: 'pc' }, { admin: false });
    assert.equal(normal.status, 429);
  } finally { s.close(); }
});

test('convite: entra sem senha e o uso só conta quando o celular foi registrado', async () => {
  const { s, net, entrar } = await cenario({ requireApproval: true });
  try {
    const inv = (await s.req('POST', `/api/admin/networks/${net.id}/invites`, { maxUses: 2 })).data;
    const usos = () => s.parts.db.prepare('SELECT uses FROM invites WHERE code = ?').get(inv.code).uses;
    // código que expirou no Headscale: não gasta o convite
    let r = await s.req('POST', '/api/join/phone', { invite: inv.code, code: ID('e') }, { admin: false });
    assert.equal(r.status, 410);
    assert.equal(usos(), 0);
    s.hs._addAuthRequest(ID('f'), 'pixel-9');
    r = await s.req('POST', '/api/join/phone', { invite: inv.code, code: ID('f') }, { admin: false });
    assert.equal(r.status, 200, 'convite dispensa a aprovação, como na entrada normal');
    assert.equal(usos(), 1);
    assert.equal(r.data.hostname, 'pixel-9');
    void entrar;
  } finally { s.close(); }
});

test('rede com aprovação: o pedido fica pendente, o administrador aprova e o celular é registrado na consulta', async () => {
  const { s, net, entrar, avisos } = await cenario({ requireApproval: true });
  try {
    s.hs._addAuthRequest(ID('g'), 'iphone-da-maria');
    const r = await entrar({ code: ID('g') });
    assert.equal(r.status, 202);
    assert.equal(r.data.pending, true);
    assert.match(r.data.hostname, /^celular-[0-9a-f]{4}$/);
    assert.equal((await s.hs.listNodes('celulares')).length, 0, 'ainda não registrou');
    assert.ok(avisos.some((a) => a.kind === 'join_request' && /celular/.test(a.html)), 'avisa o administrador (Telegram)');
    assert.ok(!avisos.some((a) => a.html.includes(ID('g'))), 'o aviso não leva o código');

    const poll = () => s.req('GET', `/api/join/requests/${r.data.requestId}`, null, { admin: false, headers: { 'X-Join-Token': r.data.token } });
    assert.equal((await poll()).status, 202);
    const lista = (await s.req('GET', `/api/admin/networks/${net.id}/requests`)).data;
    assert.equal(lista.length, 1);
    assert.match(lista[0].hostname, /^celular-/);

    assert.equal((await s.req('POST', `/api/admin/networks/${net.id}/requests/${r.data.requestId}`, { approve: true })).status, 200);
    const ok = await poll();
    assert.equal(ok.status, 200);
    assert.equal(ok.data.hostname, 'iphone-da-maria');
    assert.deepEqual((await s.hs.listNodes('celulares')).map((n) => n.name), ['iphone-da-maria']);
    assert.equal((await poll()).status, 410, 'o pedido só vale uma vez');
    assert.ok(s.parts.db.prepare("SELECT 1 FROM audit_log WHERE action = 'join' AND detail LIKE '%aprovação%'").get());
  } finally { s.close(); }
});

test('aprovação: recusa não registra; código que expirou enquanto esperava avisa e gasta o pedido', async () => {
  const { s, net, entrar } = await cenario({ requireApproval: true });
  try {
    s.hs._addAuthRequest(ID('h'));
    const a = (await entrar({ code: ID('h') })).data;
    await s.req('POST', `/api/admin/networks/${net.id}/requests/${a.requestId}`, { approve: false });
    const pa = await s.req('GET', `/api/join/requests/${a.requestId}`, null, { admin: false, headers: { 'X-Join-Token': a.token } });
    assert.equal(pa.status, 403);
    assert.equal((await s.hs.listNodes('celulares')).length, 0);

    // o código expira no Headscale (nunca foi "pedido" no cache) antes do administrador aprovar
    const b = (await entrar({ code: ID('i') })).data;   // sem _addAuthRequest: o Headscale não o conhece mais
    await s.req('POST', `/api/admin/networks/${net.id}/requests/${b.requestId}`, { approve: true });
    const pb = await s.req('GET', `/api/join/requests/${b.requestId}`, null, { admin: false, headers: { 'X-Join-Token': b.token } });
    assert.equal(pb.status, 410);
    assert.match(pb.data.error, /não existe mais ou expirou/);
    const pb2 = await s.req('GET', `/api/join/requests/${b.requestId}`, null, { admin: false, headers: { 'X-Join-Token': b.token } });
    assert.match(pb2.data.error, /já foi usado/, 'o pedido ficou gasto: é preciso gerar outro código');
  } finally { s.close(); }
});

test('Headscale fora do ar na hora de registrar: o pedido aprovado pode ser tentado de novo', async () => {
  const { s, net, entrar } = await cenario({ requireApproval: true });
  try {
    s.hs._addAuthRequest(ID('j'), 'tablet');
    const a = (await entrar({ code: ID('j') })).data;
    await s.req('POST', `/api/admin/networks/${net.id}/requests/${a.requestId}`, { approve: true });
    const orig = s.hs.authRegister;
    s.hs.authRegister = async () => { throw new Error('Headscale: conexão recusada'); };
    const poll = () => s.req('GET', `/api/join/requests/${a.requestId}`, null, { admin: false, headers: { 'X-Join-Token': a.token } });
    assert.ok((await poll()).status >= 500);
    s.hs.authRegister = orig;
    const ok = await poll();
    assert.equal(ok.status, 200, 'o pedido voltou a "aprovado" e agora registra');
    assert.equal(ok.data.hostname, 'tablet');
  } finally { s.close(); }
});

test('a entrada normal (/api/join) segue igual: o corpo "code" não muda nada nela', async () => {
  const { s, entrar } = await cenario();
  try {
    const r = await s.req('POST', '/api/join', { network: 'celulares', password: SENHA, hostname: 'pc-1', code: ID() }, { admin: false });
    assert.equal(r.status, 200);
    assert.ok(r.data.authKey, 'devolve a chave, como sempre');
    void entrar;
  } finally { s.close(); }
});

test('banco antigo (join_requests sem auth_id) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mig2-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, display_name TEXT, password_hash TEXT)");
  old.exec("CREATE TABLE join_requests (id INTEGER PRIMARY KEY AUTOINCREMENT, network_id INTEGER, token_hash TEXT NOT NULL, hostname TEXT NOT NULL, ip TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT (datetime('now')), decided_at TEXT, decided_by TEXT)");
  old.exec("INSERT INTO join_requests (token_hash, hostname) VALUES ('x', 'pc-antigo')");
  old.close();
  const db = openDb(dir);
  assert.ok(db.prepare('PRAGMA table_info(join_requests)').all().some((c) => c.name === 'auth_id'));
  assert.equal(db.prepare('SELECT auth_id FROM join_requests').get().auth_id, '', 'pedidos antigos não são de celular');
  db.close();
});
