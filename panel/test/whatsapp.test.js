import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createNotifier, createMonitor } from '../src/notifier.js';
import { createWhatsApp, createAlerts, whatsappConfig, toWhatsAppText } from '../src/whatsapp.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';
import { startServer } from './helpers.js';

const quieto = { error() {} };
const CHAVE = 'chave-secreta-123';

// servidor de WhatsApp falso: CallMeBot (GET) ou Evolution (POST), com resposta configurável
function fakeWa({ status = 200, body = 'Message queued. You will receive it in a few seconds.', erroRede = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    if (erroRede) throw new Error(`fetch failed (${url})`);
    return { ok: status < 400, status, text: async () => body };
  };
  return { calls, fetchImpl };
}
function fakeTelegram() {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, text: async () => '{"ok":true}' }; };
  return { calls, fetchImpl };
}
const callmebotEnv = { WHATSAPP_PROVIDER: 'callmebot', WHATSAPP_PHONE: '+55 (62) 99999-8888', WHATSAPP_API_KEY: CHAVE };

test('whatsappConfig: desligado sem provedor e explica o que falta', () => {
  assert.equal(whatsappConfig({}).problem, '');
  assert.equal(createWhatsApp({ env: {} }).enabled, false);
  assert.match(whatsappConfig({ WHATSAPP_PROVIDER: 'zap' }).problem, /não existe/);
  assert.match(whatsappConfig({ WHATSAPP_PROVIDER: 'callmebot', WHATSAPP_API_KEY: 'x' }).problem, /WHATSAPP_PHONE/);
  assert.match(whatsappConfig({ WHATSAPP_PROVIDER: 'callmebot', WHATSAPP_PHONE: '5562999998888' }).problem, /WHATSAPP_API_KEY/);
  assert.match(whatsappConfig({ WHATSAPP_PROVIDER: 'evolution', WHATSAPP_PHONE: '5562999998888', WHATSAPP_API_KEY: 'x' }).problem, /WHATSAPP_API_URL/);
  assert.match(whatsappConfig({ WHATSAPP_PROVIDER: 'evolution', WHATSAPP_PHONE: '5562999998888', WHATSAPP_API_KEY: 'x', WHATSAPP_API_URL: 'http://evo:8080' }).problem, /WHATSAPP_INSTANCE/);
  const erros = [];
  const wa = createWhatsApp({ env: { WHATSAPP_PROVIDER: 'callmebot' }, log: { error: (m) => erros.push(m) } });
  assert.equal(wa.enabled, false);
  assert.match(erros[0], /WhatsApp desligados/);
  assert.equal(whatsappConfig({ ...callmebotEnv, WHATSAPP_AVISOS: 'Todos' }).all, true);
});

test('toWhatsAppText: negrito do WhatsApp e entidades decodificadas', () => {
  assert.equal(toWhatsAppText('⚠️ <b>pc&lt;1&gt;</b> (Loja &amp; Cia) caiu'), '⚠️ *pc<1>* (Loja & Cia) caiu');
});

test('CallMeBot: GET com número com DDI, texto e chave codificados', async () => {
  const wa = fakeWa();
  const w = createWhatsApp({ env: callmebotEnv, fetchImpl: wa.fetchImpl, log: quieto });
  assert.equal(w.enabled, true);
  assert.equal(await w.send('oi & tchau'), true);
  const u = new URL(wa.calls[0].url);
  assert.equal(u.origin + u.pathname, 'https://api.callmebot.com/whatsapp.php');
  assert.equal(u.searchParams.get('phone'), '+5562999998888');
  assert.equal(u.searchParams.get('text'), 'oi & tchau');
  assert.equal(u.searchParams.get('apikey'), CHAVE);
});

test('CallMeBot: resposta 200 com recusa conta como falha e a chave não vaza no histórico', async () => {
  const wa = fakeWa({ body: `<p>APIKey is invalid. apikey=${CHAVE}</p>` });
  const w = createWhatsApp({ env: callmebotEnv, fetchImpl: wa.fetchImpl, log: quieto });
  const regs = [];
  w.setListener((r) => regs.push(r));
  assert.equal(await w.send('oi', { kind: 'offline' }), false);
  assert.equal(regs[0].ok, false);
  assert.equal(regs[0].kind, 'offline');
  assert.match(regs[0].text, /^\[WhatsApp\] oi/);
  assert.match(regs[0].error, /APIKey is invalid/);
  assert.doesNotMatch(regs[0].error, new RegExp(CHAVE));

  const rede = fakeWa({ erroRede: true });
  const w2 = createWhatsApp({ env: callmebotEnv, fetchImpl: rede.fetchImpl, log: quieto });
  const regs2 = [];
  w2.setListener((r) => regs2.push(r));
  assert.equal(await w2.send('oi'), false, 'erro de rede não derruba');
  assert.doesNotMatch(regs2[0].error, new RegExp(CHAVE), 'a URL com a chave não aparece no erro');
});

test('Evolution API: POST em /message/sendText/<instância> com apikey no cabeçalho', async () => {
  const wa = fakeWa({ status: 201, body: '{"key":{"id":"1"}}' });
  const w = createWhatsApp({
    env: { WHATSAPP_PROVIDER: 'evolution', WHATSAPP_PHONE: '5562999998888', WHATSAPP_API_KEY: CHAVE, WHATSAPP_API_URL: 'http://host.docker.internal:8080/', WHATSAPP_INSTANCE: 'suporte rg' },
    fetchImpl: wa.fetchImpl, log: quieto,
  });
  assert.equal(await w.send('*oi*'), true);
  assert.equal(wa.calls[0].url, 'http://host.docker.internal:8080/message/sendText/suporte%20rg');
  assert.equal(wa.calls[0].init.method, 'POST');
  assert.equal(wa.calls[0].init.headers.apikey, CHAVE);
  assert.deepEqual(wa.calls[0].body, { number: '5562999998888', text: '*oi*' });

  const falha = fakeWa({ status: 401, body: '{"message":"Unauthorized"}' });
  const w2 = createWhatsApp({ env: { WHATSAPP_PROVIDER: 'evolution', WHATSAPP_PHONE: '5562999998888', WHATSAPP_API_KEY: CHAVE, WHATSAPP_API_URL: 'http://evo', WHATSAPP_INSTANCE: 'i' }, fetchImpl: falha.fetchImpl, log: quieto });
  assert.equal(await w2.send('oi'), false);
});

test('createAlerts: Telegram recebe tudo; WhatsApp só os avisos de offline, ou tudo com WHATSAPP_AVISOS=todos', async () => {
  const tg = fakeTelegram();
  const telegram = createNotifier({ token: 'T', chatId: '1', fetchImpl: tg.fetchImpl });
  const wa = fakeWa();
  const whatsapp = createWhatsApp({ env: callmebotEnv, fetchImpl: wa.fetchImpl, log: quieto });
  const a = createAlerts({ telegram, whatsapp });
  assert.equal(a.enabled, true);
  await a.send('🖥️ <b>pc</b> entrou', { kind: 'maquina_nova' });
  await a.send('⚠️ <b>pc</b> offline', { kind: 'offline' });
  await a.send('🔴 rede caiu', { kind: 'offline_rede' });
  assert.equal(tg.calls.length, 3);
  assert.equal(wa.calls.length, 2, 'máquina nova não vai para o WhatsApp por padrão');
  assert.equal(new URL(wa.calls[0].url).searchParams.get('text'), '⚠️ *pc* offline');

  const wa2 = fakeWa();
  const todos = createAlerts({ telegram: createNotifier({}), whatsapp: createWhatsApp({ env: { ...callmebotEnv, WHATSAPP_AVISOS: 'todos' }, fetchImpl: wa2.fetchImpl, log: quieto }) });
  assert.equal(todos.enabled, true, 'só WhatsApp, sem Telegram, já liga os avisos');
  assert.equal(await todos.send('🖥️ entrou', { kind: 'maquina_nova' }), true);
  assert.equal(wa2.calls.length, 1);
  assert.deepEqual(await todos.sendEach('x', { kind: 'teste' }), { telegram: null, whatsapp: true, email: null });
  assert.equal(createAlerts({ telegram: createNotifier({}), whatsapp: createWhatsApp({}) }).enabled, false);
});

// ---------- aviso agrupado quando a loja inteira cai ----------

async function montarRede(nomes, { notify = 1 } = {}) {
  const db = openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-grp-')));
  db.prepare(`INSERT INTO networks (name, display_name, password_hash, notify_offline) VALUES ('loja', 'Loja Centro', 'x', ?)`).run(notify);
  const hs = createMockHeadscale();
  const loja = await hs.createUser('loja');
  const maq = {};
  for (const n of nomes) {
    const k = await hs.createPreAuthKey({ userId: loja.id, expiresAt: new Date(Date.now() + 1e6) });
    maq[n] = hs._registerWithKey(k.key, n);
  }
  const tg = fakeTelegram();
  const notifier = createNotifier({ token: 'T', chatId: '1', fetchImpl: tg.fetchImpl });
  const clock = { t: 0 };
  const mon = createMonitor({ hs, db, notifier, offlineMinutes: 10, now: () => clock.t });
  await mon.tick();
  return { maq, tg, mon, clock, msgs: () => tg.calls.map((c) => c.body.text) };
}

test('loja inteira cai: um aviso só, dizendo que a rede toda está offline, e um aviso só quando volta', async () => {
  const { maq, mon, clock, msgs } = await montarRede(['caixa01', 'caixa02', 'servidor']);
  for (const m of Object.values(maq)) m.online = false;
  clock.t = 60e3; await mon.tick();
  clock.t = 12 * 60e3; await mon.tick();
  assert.equal(msgs().length, 1, 'um aviso, não três');
  assert.match(msgs()[0], /rede <b>Loja Centro<\/b> está inteira offline: as 3 máquinas.*há 11 min.*caixa01.*caixa02.*servidor/);
  clock.t = 20 * 60e3; await mon.tick();
  assert.equal(msgs().length, 1, 'não repete');

  for (const m of Object.values(maq)) m.online = true;
  clock.t = 30 * 60e3; await mon.tick();
  assert.equal(msgs().length, 2);
  assert.match(msgs()[1], /rede <b>Loja Centro<\/b> voltou: 3 máquinas/);
});

test('máquinas que caem quase juntas (até 2 min de diferença) entram no mesmo aviso', async () => {
  const { maq, mon, clock, msgs } = await montarRede(['caixa01', 'caixa02', 'servidor']);
  maq.caixa01.online = false;
  clock.t = 60e3; await mon.tick();
  maq.caixa02.online = false;
  clock.t = 2 * 60e3; await mon.tick();      // caiu 1 min depois
  clock.t = 11 * 60e3; await mon.tick();     // caixa01 passou de 10 min; caixa02 está com 9
  assert.equal(msgs().length, 1);
  assert.match(msgs()[0], /2 máquinas da rede <b>Loja Centro<\/b> estão offline há 10 min: <b>caixa01<\/b> e <b>caixa02<\/b>/);
  assert.doesNotMatch(msgs()[0], /inteira/, 'o servidor continua online');
  clock.t = 13 * 60e3; await mon.tick();
  assert.equal(msgs().length, 1, 'caixa02 não gera um segundo aviso');

  maq.caixa01.online = true; maq.caixa02.online = true;
  clock.t = 14 * 60e3; await mon.tick();
  assert.equal(msgs().length, 2);
  assert.match(msgs()[1], /rede <b>Loja Centro<\/b> voltou: 2 máquinas/, 'todas online de novo');
});

test('quem cai bem depois (mais de 2 min) recebe aviso próprio; a última a cair avisa que a rede toda caiu', async () => {
  const { maq, mon, clock, msgs } = await montarRede(['caixa01', 'caixa02']);
  maq.caixa01.online = false;
  clock.t = 60e3; await mon.tick();
  clock.t = 11 * 60e3; await mon.tick();
  assert.match(msgs().at(-1), /<b>caixa01<\/b> \(Loja Centro\) está offline há 10 min/);
  maq.caixa02.online = false;
  clock.t = 12 * 60e3; await mon.tick();
  clock.t = 22 * 60e3; await mon.tick();
  assert.equal(msgs().length, 2);
  assert.match(msgs().at(-1), /inteira offline: as 2 máquinas/);

  maq.caixa01.online = true;
  clock.t = 23 * 60e3; await mon.tick();
  assert.match(msgs().at(-1), /<b>caixa01<\/b> \(Loja Centro\) voltou a ficar online/, 'uma volta sozinha: aviso simples');
});

test('rede com uma máquina só nunca vira "rede inteira"; rede sem aviso de offline continua sem aviso', async () => {
  const um = await montarRede(['caixa01']);
  um.maq.caixa01.online = false;
  um.clock.t = 60e3; await um.mon.tick();
  um.clock.t = 12 * 60e3; await um.mon.tick();
  assert.equal(um.msgs().length, 1);
  assert.doesNotMatch(um.msgs()[0], /inteira/);

  const sem = await montarRede(['a', 'b'], { notify: 0 });
  sem.maq.a.online = false; sem.maq.b.online = false;
  sem.clock.t = 60e3; await sem.mon.tick();
  sem.clock.t = 30 * 60e3; await sem.mon.tick();
  sem.maq.a.online = true; sem.maq.b.online = true;
  sem.clock.t = 31 * 60e3; await sem.mon.tick();
  assert.equal(sem.msgs().length, 0);
});

test('lista longa de máquinas: mostra 10 nomes e "e mais N"', async () => {
  const nomes = Array.from({ length: 12 }, (_, i) => `pc${String(i + 1).padStart(2, '0')}`);
  const { maq, mon, clock, msgs } = await montarRede(nomes);
  for (const m of Object.values(maq)) m.online = false;
  clock.t = 60e3; await mon.tick();
  clock.t = 12 * 60e3; await mon.tick();
  assert.match(msgs()[0], /as 12 máquinas/);
  assert.match(msgs()[0], /<b>pc10<\/b> e mais 2/);
  assert.doesNotMatch(msgs()[0], /pc11/);
});

// ---------- painel ----------

test('API: só com WhatsApp configurado, o teste e a caixa de aviso de offline funcionam', async () => {
  const wa = fakeWa();
  const whatsapp = createWhatsApp({ env: callmebotEnv, fetchImpl: wa.fetchImpl, log: quieto });
  const s = await startServer({}, { whatsapp });
  try {
    await s.login();
    const n = (await s.req('GET', '/api/admin/notifications')).data;
    assert.equal(n.telegram, false);
    assert.equal(n.whatsapp, true);
    assert.equal(n.whatsappProvider, 'callmebot');
    assert.equal(n.alerts, true);
    assert.ok(n.telegramHealth, 'o histórico vale para o WhatsApp também');
    const r = await s.req('POST', '/api/admin/notifications/test', {});
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true, telegram: false, whatsapp: true, email: false });
    assert.match(new URL(wa.calls[0].url).searchParams.get('text'), /Teste de aviso/);
    const h = (await s.req('GET', '/api/admin/notifications/history')).data;
    assert.match(h.rows[0].text, /^\[WhatsApp\] .*Teste de aviso/);
    assert.equal(h.whatsapp, true);
    assert.equal(s.parts.monitor && typeof s.parts.monitor.tick, 'function');
  } finally { s.close(); }
});

test('API: Telegram funciona e WhatsApp falha: o teste diz qual canal recusou', async () => {
  const tg = fakeTelegram();
  const notifier = createNotifier({ token: 'T', chatId: '1', fetchImpl: tg.fetchImpl });
  const wa = fakeWa({ status: 500, body: 'erro interno' });
  const whatsapp = createWhatsApp({ env: callmebotEnv, fetchImpl: wa.fetchImpl, log: quieto });
  const s = await startServer({}, { notifier, whatsapp });
  try {
    await s.login();
    const r = await s.req('POST', '/api/admin/notifications/test', {});
    assert.equal(r.status, 502);
    assert.match(r.data.error, /Enviado pelo Telegram, mas o WhatsApp/);
    assert.equal(tg.calls.length, 1);
  } finally { s.close(); }
});

test('API: sem nenhum canal, o teste explica que falta configurar', async () => {
  const s = await startServer();
  try {
    await s.login();
    const r = await s.req('POST', '/api/admin/notifications/test', {});
    assert.equal(r.status, 400);
    assert.match(r.data.error, /Telegram, WhatsApp ou e-mail/);
    assert.equal((await s.req('GET', '/api/admin/notifications')).data.whatsapp, false);
  } finally { s.close(); }
});

test('docker-compose e .env.example levam as variáveis do WhatsApp para o painel', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  const envEx = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const v of ['WHATSAPP_PROVIDER', 'WHATSAPP_PHONE', 'WHATSAPP_API_KEY', 'WHATSAPP_API_URL', 'WHATSAPP_INSTANCE', 'WHATSAPP_AVISOS']) {
    assert.match(compose, new RegExp(`${v}: \\$\\{${v}:-\\}`), `${v} no docker-compose.yml`);
    assert.match(envEx, new RegExp(`^${v}=`, 'm'), `${v} no .env.example`);
  }
});
