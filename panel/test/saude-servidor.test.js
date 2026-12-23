// Tela "Saúde do servidor": o que o painel junta sozinho (backup, monitoramento, disco, Headscale, certificados, versões)
// e quem pode ver.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServerHealth, createServerHealthAlerts, HEALTH_REMIND_MS } from '../src/server-health.js';
import { WHATSAPP_OFFLINE_KINDS } from '../src/whatsapp.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';
import { startServer } from './helpers.js';

const NOW = Date.parse('2026-12-23T12:00:00Z');
const H = 3600e3;
const DAY = 24 * H;

function setup({ env = { PUBLIC_URL: 'https://vpn.exemplo', LOGIN_SERVER: 'https://hs.exemplo' }, certProbe, hs = createMockHeadscale() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-saude-'));
  const calls = [];
  const probe = certProbe || (async (host) => { calls.push(host); return { validTo: NOW + 60 * DAY, authorized: true, error: '' }; });
  const health = createServerHealth({ dataDir: dir, hs, env, now: () => NOW, certProbe: probe, appVersion: () => '1.24.0', startedAt: NOW - 2 * H });
  const write = (name, obj) => fs.writeFileSync(path.join(dir, name), JSON.stringify(obj));
  const item = async (key) => (await health.collect()).items.find((i) => i.key === key);
  return { dir, health, write, item, calls };
}

test('saúde: sem backup e sem monitoramento registrados, pede para configurar', async () => {
  const { item } = setup();
  const b = await item('backup');
  assert.equal(b.level, 'warn');
  assert.match(b.detail, /backup-configurar\.sh/);
  const m = await item('heartbeat');
  assert.equal(m.level, 'warn');
  assert.match(m.detail, /monitor-configurar\.sh/);
});

test('saúde: backup recente com cópia externa é ok; antigo, com envio falho ou sem cópia externa, não', async () => {
  const { write, item } = setup();
  const s = (h) => Math.floor((NOW - h * H) / 1000);
  write('backup-status.json', { local: s(3), externo: 'ok', externoEm: s(3) });
  let b = await item('backup');
  assert.equal(b.level, 'ok', JSON.stringify(b));
  assert.match(b.value, /há 3 h · cópia externa ok/);

  write('backup-status.json', { local: s(40), externo: 'ok', externoEm: s(40) });
  b = await item('backup');
  assert.equal(b.level, 'bad');
  assert.match(b.detail, /parou/);

  write('backup-status.json', { local: s(3), externo: 'falhou', externoEm: 0 });
  b = await item('backup');
  assert.equal(b.level, 'bad');
  assert.match(b.detail, /fora do VPS falhou/);

  write('backup-status.json', { local: s(3), externo: 'desligado', externoEm: 0 });
  b = await item('backup');
  assert.equal(b.level, 'warn');
  assert.match(b.detail, /BACKUP_REMOTE/);
});

test('saúde: monitoramento recente é ok; parado ou com falha, não (e mostra o que falhou)', async () => {
  const { write, item, dir } = setup();
  const s = (min) => Math.floor((NOW - min * 60e3) / 1000);
  write('heartbeat-status.json', { em: s(4), ok: true, problemas: [] });
  assert.equal((await item('heartbeat')).level, 'ok');

  write('heartbeat-status.json', { em: s(45), ok: true, problemas: [] });
  const parado = await item('heartbeat');
  assert.equal(parado.level, 'bad');
  assert.match(parado.value, /parou há 45 min/);

  write('heartbeat-status.json', { em: s(4), ok: false, problemas: ['rgconnect-panel: true starting', 'disco com 95% de uso (limite 90%)'] });
  const falhou = await item('heartbeat');
  assert.equal(falhou.level, 'bad');
  assert.match(falhou.detail, /rgconnect-panel: true starting; disco com 95%/);

  fs.writeFileSync(path.join(dir, 'heartbeat-status.json'), '{quebrado');
  assert.equal((await item('heartbeat')).level, 'warn', 'arquivo estragado conta como não configurado, sem derrubar a tela');
});

test('saúde: certificados pelos endereços HTTPS, com prazo, confiança e cache', async () => {
  let validTo = NOW + 60 * DAY;
  let authorized = true;
  let fail = null;
  const calls = [];
  const { health } = setup({ certProbe: async (host) => { calls.push(host); if (fail) throw new Error(fail); return { validTo, authorized, error: authorized ? '' : 'CERT_HAS_EXPIRED' }; } });
  let r = await health.collect();
  const certs = r.items.filter((i) => i.key.startsWith('cert:'));
  assert.deepEqual(certs.map((c) => c.key), ['cert:vpn.exemplo', 'cert:hs.exemplo']);
  assert.ok(certs.every((c) => c.level === 'ok' && /vence em 60 dias/.test(c.value)), JSON.stringify(certs));
  await health.collect();
  assert.equal(calls.length, 2, 'o resultado fica guardado por algumas horas (não abre conexão a cada vez)');

  const fresh = async (opts) => {
    ({ validTo, authorized, fail } = { validTo: NOW + 60 * DAY, authorized: true, fail: null, ...opts });
    const s = setup({ certProbe: async () => { if (fail) throw new Error(fail); return { validTo, authorized, error: authorized ? '' : 'CERT_HAS_EXPIRED' }; } });
    return (await s.health.collect()).items.find((i) => i.key === 'cert:vpn.exemplo');
  };
  assert.equal((await fresh({ validTo: NOW + 10 * DAY })).level, 'warn');
  assert.equal((await fresh({ validTo: NOW + 3 * DAY })).level, 'bad');
  const ruim = await fresh({ authorized: false });
  assert.equal(ruim.level, 'bad');
  assert.match(ruim.detail, /não confia/);
  const fora = await fresh({ fail: 'connect ECONNREFUSED' });
  assert.equal(fora.level, 'info', 'sem conseguir conferir daqui não é alarme (alguns VPS não alcançam o próprio IP)');
  assert.match(fora.value, /não deu para conferir/);

  const semHttps = setup({ env: { PUBLIC_URL: 'http://vpn.x', LOGIN_SERVER: 'http://hs.x' } });
  r = await semHttps.health.collect();
  assert.equal(r.items.find((i) => i.key === 'cert').value, 'sem HTTPS configurado');
  assert.equal(semHttps.calls.length, 0);
});

test('saúde: Headscale no ar com a versão; fora do ar é o pior estado', async () => {
  const { item } = setup();
  const ok = await item('headscale');
  assert.equal(ok.level, 'ok');
  assert.match(ok.value, /no ar · v0\.0\.0-simulado/);

  const hs = createMockHeadscale();
  hs.health = async () => { throw new Error('Headscale: conexão recusada'); };
  const s = setup({ hs });
  const r = await s.health.collect();
  assert.equal(r.items.find((i) => i.key === 'headscale').level, 'bad');
  assert.equal(r.worst, 'bad');

  const semVersao = createMockHeadscale();
  semVersao.version = async () => { throw new Error('404'); };
  assert.equal((await setup({ hs: semVersao }).item('headscale')).value, 'no ar', 'Headscale antigo sem /version continua ok');
});

test('saúde: disco, banco e versões aparecem; o pior estado resume a tela', async () => {
  const { item, health, write } = setup();
  const disk = await item('disk');
  assert.match(disk.value, /% usado · .* livres de /);
  assert.ok(['ok', 'warn', 'bad'].includes(disk.level));
  assert.equal((await item('db')).level, 'info');
  const v = await item('versions');
  assert.match(v.value, /painel \d+\.\d+\.\d+ · Node \d+.* · app Windows 1\.24\.0/);
  assert.match(v.detail, /há 2 h/);

  const s = (h) => Math.floor((NOW - h * H) / 1000);
  write('backup-status.json', { local: s(3), externo: 'ok', externoEm: s(3) });
  write('heartbeat-status.json', { em: s(0.1), ok: true, problemas: [] });
  const r = await health.collect();
  const pior = r.items.some((i) => i.level === 'bad') ? 'bad' : r.items.some((i) => i.level === 'warn') ? 'warn' : 'ok';
  assert.equal(r.worst, pior);
  assert.equal(r.checkedAt, new Date(NOW).toISOString());
});

test('saúde: rota só para administrador e sem segredo na resposta', async () => {
  const s = await startServer({ HEADSCALE_API_KEY: 'chave-secreta-do-headscale-123' }, {
    certProbe: async () => ({ validTo: Date.now() + 90 * DAY, authorized: true, error: '' }),
  });
  try {
    assert.equal((await s.req('GET', '/api/admin/server-health')).status, 401);
    await s.login();
    const r = await s.req('GET', '/api/admin/server-health');
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data.items) && r.data.items.length >= 6);
    assert.ok(['ok', 'warn', 'bad'].includes(r.data.worst));
    assert.equal(r.data.items.find((i) => i.key === 'cert:hs.x').level, 'ok');
    const txt = JSON.stringify(r.data);
    for (const segredo of ['chave-secreta-do-headscale-123', 'senha-muito-forte']) assert.ok(!txt.includes(segredo), segredo);

    assert.equal((await s.req('POST', '/api/admin/users', { username: 'tec', password: 'senha-longa-123', role: 'tecnico' })).status, 201);
    const tec = await startServerLoginAs(s, 'tec', 'senha-longa-123');
    assert.equal(tec.status, 403, 'técnico não vê a saúde do servidor');
  } finally { s.close(); }
});

async function startServerLoginAs(s, username, password) {
  const login = await fetch(`${s.base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1' }, body: JSON.stringify({ username, password }),
  });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  const r = await fetch(`${s.base}/api/admin/server-health`, { headers: { Cookie: cookie, 'X-RGConnect': '1' } });
  return { status: r.status };
}

// ---------- avisos da saúde do servidor ----------

function alertSetup({ enabled = true, db } = {}) {
  db = db || openDb(fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-saude-av-')));
  let t = NOW;
  let items = [];
  let collects = 0;
  const sent = [];
  const health = { collect: async () => { collects++; return { items: items.map((i) => ({ detail: '', ...i })) }; } };
  const alerts = { enabled, send: async (html, opts) => { sent.push({ html, kind: opts.kind }); if (alerts.fail) throw new Error('Telegram fora'); return true; } };
  const ha = createServerHealthAlerts({ health, alerts, db, now: () => t, log: { error() {} } });
  return {
    db, ha, sent, alerts,
    set: (list) => { items = list; },
    advance: (ms) => { t += ms; },
    collects: () => collects,
  };
}
const BACKUP_BAD = { key: 'backup', label: 'Backup', level: 'bad', value: 'há 40 h', detail: 'O backup diário parou' };

test('aviso da saúde: só depois de duas conferências seguidas, com o que fazer', async () => {
  const a = alertSetup();
  a.set([BACKUP_BAD, { key: 'disk', label: 'Disco', level: 'ok', value: '40% usado' }]);
  assert.equal(await a.ha.check(), null, 'a primeira vez pode ser um tropeço: não avisa');
  const html = await a.ha.check();
  assert.equal(a.sent.length, 1);
  assert.equal(a.sent[0].kind, 'saude_servidor');
  assert.match(html, /precisa de atenção/);
  assert.match(html, /<b>Backup<\/b>: há 40 h\. O backup diário parou/);
  assert.match(html, /Administração > Saúde do servidor/);
  assert.doesNotMatch(html, /Disco/, 'o que está ok não entra');
  assert.equal(await a.ha.check(), null, 'continua: não repete');
  assert.equal(a.sent.length, 1);
});

test('aviso da saúde: lembra uma vez por dia e avisa quando volta ao normal', async () => {
  const a = alertSetup();
  a.set([BACKUP_BAD]);
  await a.ha.check(); await a.ha.check();
  a.advance(HEALTH_REMIND_MS - 60e3);
  assert.equal(await a.ha.check(), null);
  a.advance(2 * 60e3);
  assert.match(await a.ha.check(), /continua há mais de um dia/);
  assert.equal(a.sent.length, 2);

  a.set([]);
  const ok = await a.ha.check();
  assert.match(ok, /voltou ao normal: Backup/);
  assert.equal(a.sent.length, 3);
  assert.equal(await a.ha.check(), null, 'normal: nada a dizer');

  a.set([BACKUP_BAD]);
  assert.equal(await a.ha.check(), null, 'voltou o problema: de novo precisa de duas conferências');
  assert.match(await a.ha.check(), /precisa de atenção/);
});

test('aviso da saúde: tropeço de uma conferência só não gera aviso nenhum (nem o de resolvido)', async () => {
  const a = alertSetup();
  a.set([{ key: 'headscale', label: 'Headscale', level: 'bad', value: 'fora do ar' }]);
  await a.ha.check();
  a.set([]);
  await a.ha.check();
  await a.ha.check();
  assert.equal(a.sent.length, 0);
});

test('aviso da saúde: amarelo não avisa, menos certificado (a renovação automática já devia ter acontecido)', async () => {
  const a = alertSetup();
  a.set([
    { key: 'backup', label: 'Backup', level: 'warn', value: 'sem cópia externa' },
    { key: 'heartbeat', label: 'Monitoramento', level: 'warn', value: 'não configurado' },
    { key: 'cert:vpn.exemplo', label: 'Certificado vpn.exemplo', level: 'warn', value: 'vence em 15 dias' },
    { key: 'cert:hs.exemplo', label: 'Certificado hs.exemplo', level: 'info', value: 'não deu para conferir daqui' },
  ]);
  await a.ha.check();
  const html = await a.ha.check();
  assert.equal(a.sent.length, 1);
  assert.match(html, /Certificado vpn\.exemplo<\/b>: vence em 15 dias/);
  assert.doesNotMatch(html, /sem cópia externa|não configurado|não deu para conferir/);
});

test('aviso da saúde: sem canal ligado não confere nada; o estado sobrevive a uma reinicialização', async () => {
  const off = alertSetup({ enabled: false });
  off.set([BACKUP_BAD]);
  assert.equal(await off.ha.check(), null);
  assert.equal(off.collects(), 0);

  const a = alertSetup();
  a.set([BACKUP_BAD]);
  await a.ha.check(); await a.ha.check();
  assert.equal(a.sent.length, 1);
  const depois = alertSetup({ db: a.db }); // o painel reiniciou (mesmo banco)
  depois.set([BACKUP_BAD]);
  assert.equal(await depois.ha.check(), null, 'não repete o aviso depois de reiniciar');
  depois.set([]);
  assert.match(await depois.ha.check(), /voltou ao normal/, 'e lembra que tinha avisado');
});

test('aviso da saúde: texto escapado, falha no envio não vira enxurrada, vai também ao WhatsApp e ao e-mail', async () => {
  const a = alertSetup();
  a.alerts.fail = true;
  a.set([{ key: 'headscale', label: 'Headscale', level: 'bad', value: 'fora do ar', detail: '<script>x</script> & cia' }]);
  await a.ha.check();
  const html = await a.ha.check();
  assert.match(html, /&lt;script&gt;x&lt;\/script&gt; &amp; cia/);
  assert.equal(await a.ha.check(), null, 'o envio falhou, mas já conta como avisado: não tenta a cada 15 minutos');
  assert.equal(a.sent.length, 1);
  assert.ok(WHATSAPP_OFFLINE_KINDS.has('saude_servidor'), 'é dos avisos que vão ao WhatsApp e ao e-mail por padrão');
});
