import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createNotifier, createMonitor } from '../src/notifier.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';
import { startServer } from './helpers.js';

function fakeTelegram() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, text: async () => '{"ok":true}' };
  };
  return { calls, fetchImpl };
}

test('envia pela API do Telegram com HTML', async () => {
  const tg = fakeTelegram();
  const n = createNotifier({ token: 'T', chatId: '42', fetchImpl: tg.fetchImpl });
  assert.equal(n.enabled, true);
  await n.send('<b>oi</b>');
  assert.equal(tg.calls[0].url, 'https://api.telegram.org/botT/sendMessage');
  assert.deepEqual(tg.calls[0].body, { chat_id: '42', text: '<b>oi</b>', parse_mode: 'HTML', disable_web_page_preview: true });
  assert.equal(createNotifier({}).enabled, false);
});

test('monitor: máquina nova, offline após N minutos e volta', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mon-'));
  const db = openDb(dir);
  db.prepare(`INSERT INTO networks (name, display_name, password_hash, notify_offline) VALUES ('loja', 'Loja <Centro>', 'x', 1)`).run();
  db.prepare(`INSERT INTO networks (name, display_name, password_hash, notify_offline) VALUES ('casa', 'Casa', 'x', 0)`).run();
  const hs = createMockHeadscale();
  const loja = await hs.createUser('loja');
  const casa = await hs.createUser('casa');
  const tg = fakeTelegram();
  const notifier = createNotifier({ token: 'T', chatId: '1', fetchImpl: tg.fetchImpl });
  let t = 0;
  const mon = createMonitor({ hs, db, notifier, offlineMinutes: 10, now: () => t });

  const k1 = await hs.createPreAuthKey({ userId: loja.id, expiresAt: new Date(Date.now() + 1e6) });
  const caixa = hs._registerWithKey(k1.key, 'caixa01');
  await mon.tick();                       // primeira leitura: sem avisos
  assert.equal(tg.calls.length, 0);

  const k2 = await hs.createPreAuthKey({ userId: casa.id, expiresAt: new Date(Date.now() + 1e6) });
  const note = hs._registerWithKey(k2.key, 'notebook');
  await mon.tick();
  assert.match(tg.calls.at(-1).body.text, /notebook.*entrou na rede.*Casa/);

  caixa.online = false; note.online = false;
  t = 1 * 60e3; await mon.tick();         // percebe que ficou offline
  t = 6 * 60e3; await mon.tick();
  assert.equal(tg.calls.length, 1, 'ainda não passou o tempo');
  t = 12 * 60e3; await mon.tick();
  assert.equal(tg.calls.length, 2, 'só a rede com aviso de offline');
  assert.match(tg.calls.at(-1).body.text, /caixa01.*Loja &lt;Centro&gt;.*offline há 11 min/);
  t = 20 * 60e3; await mon.tick();
  assert.equal(tg.calls.length, 2, 'não repete');

  caixa.online = true;
  await mon.tick();
  assert.match(tg.calls.at(-1).body.text, /caixa01.*voltou/);
});

test('pedido de entrada avisa no Telegram e botão de teste', async () => {
  const tg = fakeTelegram();
  const notifier = createNotifier({ token: 'T', chatId: '1', fetchImpl: tg.fetchImpl });
  const { req, login, close } = await startServer({}, { notifier });
  try {
    await login();
    assert.equal((await req('GET', '/api/admin/notifications')).data.telegram, true);
    await req('POST', '/api/admin/networks', { name: 'loja', password: 'abc123-senha', requireApproval: true, notifyOffline: true });
    const r = await req('POST', '/api/join', { network: 'loja', password: 'abc123-senha', hostname: 'caixa09' }, { admin: false });
    assert.equal(r.status, 202);
    assert.match(tg.calls.at(-1).body.text, /caixa09.*pediu para entrar/);
    assert.equal((await req('POST', '/api/admin/notifications/test', {})).status, 200);
    assert.match(tg.calls.at(-1).body.text, /Teste/);
    const nets = (await req('GET', '/api/admin/networks')).data;
    assert.equal(nets[0].notifyOffline, true);
  } finally { close(); }
});

test('monitor: estado sobrevive a reinício e não repete aviso', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mon-'));
  const db = openDb(dir);
  db.prepare(`INSERT INTO networks (name, display_name, password_hash, notify_offline) VALUES ('loja', 'Loja', 'x', 1)`).run();
  const hs = createMockHeadscale();
  const loja = await hs.createUser('loja');
  const tg = fakeTelegram();
  const notifier = createNotifier({ token: 'T', chatId: '1', fetchImpl: tg.fetchImpl });
  let t = 0;
  const make = () => createMonitor({ hs, db, notifier, offlineMinutes: 10, now: () => t });

  const k = await hs.createPreAuthKey({ userId: loja.id, expiresAt: new Date(Date.now() + 1e6) });
  const caixa = hs._registerWithKey(k.key, 'caixa01');
  let mon = make();
  await mon.tick();
  caixa.online = false;
  t = 60e3; await mon.tick();            // ficou offline

  mon = make();                          // painel reiniciou
  t = 5 * 60e3; await mon.tick();
  assert.equal(tg.calls.length, 0, 'ainda não passou o tempo, contado desde antes do reinício');
  t = 12 * 60e3; await mon.tick();
  assert.equal(tg.calls.length, 1);
  assert.match(tg.calls[0].body.text, /offline há 11 min/);

  mon = make();                          // reinicia de novo: não repete o aviso
  t = 30 * 60e3; await mon.tick();
  assert.equal(tg.calls.length, 1);

  // máquina que entrou enquanto o painel estava parado ainda gera aviso de "entrou"
  const k2 = await hs.createPreAuthKey({ userId: loja.id, expiresAt: new Date(Date.now() + 1e6) });
  hs._registerWithKey(k2.key, 'caixa02');
  mon = make();
  await mon.tick();
  assert.match(tg.calls.at(-1).body.text, /caixa02.*entrou/);
});

test('monitor: leituras não se sobrepõem e erro não derruba', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mon-'));
  const db = openDb(dir);
  db.prepare(`INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')`).run();
  let calls = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const hs = { listNodes: async () => { calls++; await gate; return []; } };
  const notifier = { enabled: true, send: async () => true };
  const mon = createMonitor({ hs, db, notifier, log: { error() {} } });
  const a = mon.tick();
  await mon.tick();                      // pulada: a primeira ainda roda
  assert.equal(calls, 1);
  release(); await a;
  await mon.tick();
  assert.equal(calls, 2);

  const bad = createMonitor({ hs: { listNodes: async () => { throw new Error('fora do ar'); } }, db, notifier, log: { error() {} } });
  await bad.tick();                      // não lança
});
