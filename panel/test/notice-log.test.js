import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createNotifier, createMonitor, plainText } from '../src/notifier.js';
import { createNoticeLog } from '../src/notice-log.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';
import { startServer } from './helpers.js';

const TOKEN = '123456:SEGREDO-DO-BOT';
const quieto = { error() {} };

// Telegram falso com resposta configurável
function telegram(modo = { tipo: 'ok' }) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (modo.tipo === 'rede') throw new Error(`fetch failed (${url})`);
    if (modo.tipo === 'http') {
      return { ok: false, status: modo.status || 401, text: async () => JSON.stringify({ ok: false, description: modo.descricao || 'Unauthorized' }) };
    }
    return { ok: true, status: 200, text: async () => '{"ok":true,"result":{"id":1}}' };
  };
  return { calls, fetchImpl, modo };
}

function montar(modo) {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-nl-')));
  const tg = telegram(modo);
  const notifier = createNotifier({ token: TOKEN, chatId: '42', fetchImpl: tg.fetchImpl, log: quieto });
  const log = createNoticeLog(db);
  notifier.setListener((r) => log.record(r));
  return { db, tg, notifier, log };
}

test('plainText tira as etiquetas e decodifica as entidades', () => {
  assert.equal(plainText('🖥️ <b>pc&lt;x&gt;</b> entrou em <b>Loja &amp; Cia</b>'), '🖥️ pc<x> entrou em Loja & Cia');
});

test('envio que deu certo entra no histórico com o texto puro e o tipo', async () => {
  const { notifier, log } = montar();
  assert.equal(await notifier.send('🔔 <b>caixa01</b> pediu entrada', { kind: 'join_request' }), true);
  const [r] = log.list();
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'join_request');
  assert.equal(r.text, '🔔 caixa01 pediu entrada');
  assert.equal(r.error, '');
  assert.match(r.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
});

test('falha de HTTP entra com o motivo; o token nunca aparece', async () => {
  const { notifier, log } = montar({ tipo: 'http', status: 401, descricao: `Unauthorized (token ${TOKEN})` });
  assert.equal(await notifier.send('teste', { kind: 'teste' }), false);
  const [r] = log.list();
  assert.equal(r.ok, false);
  assert.match(r.error, /HTTP 401: Unauthorized/);
  assert.ok(!JSON.stringify(log.list()).includes('SEGREDO-DO-BOT'), 'o token foi mascarado');
  assert.match(r.error, /\*\*\*/);
});

test('falha de rede entra no histórico, também sem o token', async () => {
  const { notifier, log } = montar({ tipo: 'rede' });
  assert.equal(await notifier.send('x', { kind: 'offline' }), false);
  const [r] = log.list();
  assert.equal(r.ok, false);
  assert.match(r.error, /fetch failed/);
  assert.ok(!r.error.includes('SEGREDO-DO-BOT'), 'a URL com o token foi mascarada');
});

test('sem Telegram configurado nada é registrado', async () => {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-nl-')));
  const notifier = createNotifier({ token: '', chatId: '', log: quieto });
  const log = createNoticeLog(db);
  notifier.setListener((r) => log.record(r));
  assert.equal(await notifier.send('x'), false);
  assert.equal(await notifier.check(), false);
  assert.deepEqual(log.list(), []);
});

test('um histórico com defeito não derruba o envio do aviso', async () => {
  const { notifier } = montar();
  notifier.setListener(() => { throw new Error('banco indisponível'); });
  assert.equal(await notifier.send('x'), true);
});

test('verificação (getMe) registra sucesso e falha sem mandar mensagem ao chat', async () => {
  const bom = montar();
  assert.equal(await bom.notifier.check(), true);
  assert.ok(bom.tg.calls.every((c) => c.url.endsWith('/getMe')), 'só chamou getMe');
  assert.equal(bom.log.list()[0].kind, 'verificacao');
  assert.equal(bom.log.list()[0].ok, true);

  const ruim = montar({ tipo: 'http', status: 401, descricao: 'Unauthorized' });
  assert.equal(await ruim.notifier.check(), false);
  const [r] = ruim.log.list();
  assert.equal(r.ok, false);
  assert.match(r.error, /getMe: Unauthorized/);
});

test('saúde: última falha, falhas em 24 h e "falhando" = última tentativa foi falha', async () => {
  const { db, log } = montar();
  assert.deepEqual(log.health(), { lastOkAt: null, lastFailAt: null, failures24h: 0, failing: false });
  log.record({ kind: 'teste', ok: true, text: 'a' });
  assert.equal(log.health().failing, false);
  log.record({ kind: 'offline', ok: false, text: 'b', error: 'HTTP 500' });
  let h = log.health();
  assert.equal(h.failing, true);
  assert.equal(h.failures24h, 1);
  assert.ok(h.lastOkAt && h.lastFailAt);
  log.record({ kind: 'teste', ok: true, text: 'c' });
  assert.equal(log.health().failing, false, 'voltou a funcionar');
  // falha antiga (3 dias) não conta nas 24 h
  db.prepare("UPDATE notice_log SET ts = datetime('now', '-3 days') WHERE ok = 0").run();
  assert.equal(log.health().failures24h, 0);
});

test('o histórico é limitado: 1000 linhas e 90 dias', async () => {
  const { db, log } = montar();
  for (let i = 0; i < 1010; i++) log.record({ kind: 'teste', ok: true, text: `n${i}` });
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM notice_log').get().c, 1000);
  assert.equal(log.list(500)[0].text, 'n1009', 'o mais novo primeiro');
  db.prepare("UPDATE notice_log SET ts = datetime('now', '-100 days') WHERE id % 2 = 0").run();
  log.record({ kind: 'teste', ok: true, text: 'novo' });
  assert.ok(db.prepare('SELECT COUNT(*) AS c FROM notice_log').get().c < 600, 'os de mais de 90 dias saíram');
  assert.equal(log.list(9999).length, 500, 'a lista tem teto de 500');
});

test('o monitor registra máquina nova, offline e volta com o tipo certo', async () => {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-nl-')));
  db.prepare("INSERT INTO networks (name, display_name, password_hash, notify_offline) VALUES ('loja', 'Loja', 'x', 1)").run();
  const hs = createMockHeadscale();
  const loja = await hs.createUser('loja');
  const tg = telegram();
  const notifier = createNotifier({ token: TOKEN, chatId: '1', fetchImpl: tg.fetchImpl, log: quieto });
  const log = createNoticeLog(db);
  notifier.setListener((r) => log.record(r));
  let t = 0;
  const mon = createMonitor({ hs, db, notifier, offlineMinutes: 10, now: () => t, log: quieto });
  const k0 = await hs.createPreAuthKey({ userId: loja.id, expiresAt: new Date(Date.now() + 1e6) });
  const pc = hs._registerWithKey(k0.key, 'caixa01');
  await mon.tick();
  const k1 = await hs.createPreAuthKey({ userId: loja.id, expiresAt: new Date(Date.now() + 1e6) });
  hs._registerWithKey(k1.key, 'caixa02');
  await mon.tick();
  pc.online = false; t = 60e3; await mon.tick(); t = 12 * 60e3; await mon.tick();
  pc.online = true; await mon.tick();
  const tipos = log.list().map((r) => r.kind).reverse();
  assert.deepEqual(tipos, ['maquina_nova', 'offline', 'online']);
});

test('API: histórico só para administradores, com saúde, limite e o aviso de teste registrado', async () => {
  const tg = telegram();
  const notifier = createNotifier({ token: TOKEN, chatId: '1', fetchImpl: tg.fetchImpl, log: quieto });
  const s = await startServer({}, { notifier });
  try {
    await s.login();
    assert.equal((await s.req('POST', '/api/admin/notifications/test', {})).status, 200);
    await s.req('POST', '/api/admin/networks', { name: 'loja', password: 'senha-da-rede-1', requireApproval: true });
    await s.req('POST', '/api/join', { network: 'loja', password: 'senha-da-rede-1', hostname: 'pc-novo' }, { admin: false });

    const r = await s.req('GET', '/api/admin/notifications/history?limit=1');
    assert.equal(r.status, 200);
    assert.equal(r.data.rows.length, 1);
    assert.equal(r.data.rows[0].kind, 'join_request', 'o mais recente é o pedido de entrada');
    assert.match(r.data.rows[0].text, /pc-novo pediu para entrar/);
    const todos = (await s.req('GET', '/api/admin/notifications/history')).data;
    assert.deepEqual(todos.rows.map((x) => x.kind), ['join_request', 'teste']);
    assert.equal(todos.health.failing, false);

    // o painel mostra a saúde junto com o estado dos avisos
    const n = (await s.req('GET', '/api/admin/notifications')).data;
    assert.equal(n.telegram, true);
    assert.equal(n.telegramHealth.failing, false);

    // técnico não vê
    await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao-1', role: 'tecnico' });
    const t = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'joao', password: 'senha-do-joao-1' }) });
    const cookie = t.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${s.base}/api/admin/notifications/history`, { headers: { Cookie: cookie } })).status, 403);
  } finally { s.close(); }
});

test('API: quando o Telegram falha, o painel marca "falhando" e mostra o erro', async () => {
  const tg = telegram({ tipo: 'http', status: 403, descricao: 'Forbidden: bot was blocked by the user' });
  const notifier = createNotifier({ token: TOKEN, chatId: '1', fetchImpl: tg.fetchImpl, log: quieto });
  const s = await startServer({}, { notifier });
  try {
    await s.login();
    assert.equal((await s.req('POST', '/api/admin/notifications/test', {})).status, 502);
    const h = (await s.req('GET', '/api/admin/notifications/history')).data;
    assert.equal(h.health.failing, true);
    assert.equal(h.health.failures24h, 1);
    assert.equal(h.rows[0].ok, false);
    assert.match(h.rows[0].error, /403.*blocked by the user/);
    assert.equal((await s.req('GET', '/api/admin/notifications')).data.telegramHealth.failing, true);
  } finally { s.close(); }
});

test('sem Telegram configurado, a API não expõe saúde e o histórico vem vazio', async () => {
  const s = await startServer();
  try {
    await s.login();
    const n = (await s.req('GET', '/api/admin/notifications')).data;
    assert.equal(n.telegram, false);
    assert.equal(n.telegramHealth, null);
    assert.deepEqual((await s.req('GET', '/api/admin/notifications/history')).data.rows, []);
  } finally { s.close(); }
});

test('painel: botão, diálogo e marcação de falha existem na página', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'public');
  const html = fs.readFileSync(path.join(root, 'admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'static', 'admin.js'), 'utf8');
  assert.match(html, /id="btnNotices"/);
  assert.match(html, /id="dlgNotices"/);
  assert.match(js, /\/api\/admin\/notifications\/history/);
  assert.match(js, /markNoticeHealth/);
});
