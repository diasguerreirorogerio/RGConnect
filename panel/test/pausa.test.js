// Pausar avisos de uma loja: quem pode, limites, silêncio durante a pausa e um aviso só quando ela acaba.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { pausedUntilMs, alertsSilent, PAUSE_MAX_HOURS } from '../src/alert-pause.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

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
  f.entrar = (username, password) => f('POST', '/api/auth/login', { username, password });
  return f;
}

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA, notifyOffline: true })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA, notifyOffline: true })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const gerencia = await entra('loja', 'gerencia');
  const vizinho = await entra('outra', 'vizinho');
  await s.parts.monitor.tick();                       // primeira leitura: sem avisos
  s.avisos.length = 0;
  const rede = async (net) => (await s.req('GET', '/api/admin/networks')).data.find((n) => n.id === net.id);
  const pausar = (net, hours) => s.req('POST', `/api/admin/networks/${net.id}/pause`, { hours });
  const retomar = (net) => s.req('DELETE', `/api/admin/networks/${net.id}/pause`);
  return { s, loja, outra, caixa, gerencia, vizinho, rede, pausar, retomar };
}

test('funções puras: pausa vale até a hora marcada e silencia só redes que avisam', () => {
  const t = Date.parse('2026-12-24T12:00:00Z');
  const net = { notify_offline: 1, alerts_paused_until: '2026-12-24 13:00:00' };
  assert.equal(pausedUntilMs(net, t), Date.parse('2026-12-24T13:00:00Z'));
  assert.equal(pausedUntilMs(net, Date.parse('2026-12-24T13:00:00Z')), null, 'na hora marcada já acabou');
  assert.equal(pausedUntilMs({ notify_offline: 1, alerts_paused_until: '' }, t), null);
  assert.equal(alertsSilent(net, t), true);
  assert.equal(alertsSilent({ ...net, alerts_paused_until: '' }, t), false);
  assert.equal(alertsSilent({ notify_offline: 0, alerts_paused_until: '' }, t), true);
  assert.equal(alertsSilent(null, t), true);
  assert.equal(PAUSE_MAX_HOURS, 168);
});

test('pausar: administrador e técnico podem, cliente não; de 1 a 168 horas; vai para o registro e para o Telegram', async () => {
  const { s, loja, rede, pausar } = await cenario();
  try {
    for (const h of [0, 169, 1.5, 'x', null]) assert.equal((await pausar(loja, h)).status, 400, String(h));
    assert.equal((await s.req('POST', '/api/admin/networks/999/pause', { hours: 4 })).status, 404);

    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    assert.equal((await c('POST', `/api/admin/networks/${loja.id}/pause`, { hours: 4 })).status, 403, 'conta cliente não pausa');
    const t = navegador(s.base); await t.entrar('tec', SENHA_CONTA);
    const r = await t('POST', `/api/admin/networks/${loja.id}/pause`, { hours: 24 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.until, '2026-12-25T12:00:00Z');

    assert.equal((await rede(loja)).alertsPausedUntil, '2026-12-25T12:00:00Z');
    const aviso = s.avisos.find((a) => a.kind === 'pausa_avisos');
    assert.match(aviso.html, /<b>tec<\/b> pausou os avisos da loja <b>Loja &lt;Centro&gt;<\/b> até 25\/12, 09:00/);
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.ok(audit.includes('alerts_pause'));
    assert.equal((await t('DELETE', `/api/admin/networks/${loja.id}/pause`)).status, 200, 'técnico retoma');
    assert.equal((await c('DELETE', `/api/admin/networks/${loja.id}/pause`)).status, 403, 'conta cliente não retoma');
  } finally { await s.close(); }
});

test('durante a pausa: máquina offline não avisa; a outra loja avisa; quando acaba, um aviso só com o que está fora', async () => {
  const { s, loja, caixa, vizinho, rede, pausar } = await cenario();
  try {
    assert.equal((await pausar(loja, 2)).status, 200);
    s.avisos.length = 0;
    caixa.node.online = false; vizinho.node.online = false;
    await s.parts.monitor.tick();
    s.avancar(12 * MIN); await s.parts.monitor.tick();
    assert.deepEqual(s.avisos.map((a) => a.kind), ['offline'], 'só a outra loja');
    assert.match(s.avisos[0].html, /vizinho/);

    s.avisos.length = 0;
    s.avancar(30 * MIN); await s.parts.monitor.tick();
    assert.equal((await s.parts.sweepPause()).length, 0, 'ainda pausada');
    s.avancar(80 * MIN);                             // passou das 2 horas
    const fim = await s.parts.sweepPause();
    assert.deepEqual(fim.map((e) => e.name), ['loja']);
    assert.equal(s.avisos.length, 1);
    assert.equal(s.avisos[0].kind, 'pausa_avisos');
    assert.match(s.avisos[0].html, /Os avisos voltaram da loja <b>Loja &lt;Centro&gt;<\/b>\. Agora: 1 de 2 máquinas offline \(caixa\)/);
    assert.equal((await rede(loja)).alertsPausedUntil, null);
    assert.equal((await s.parts.sweepPause()).length, 0, 'não avisa de novo');

    s.avisos.length = 0;
    await s.parts.monitor.tick();
    assert.equal(s.avisos.length, 0, 'o caixa offline não chega de uma vez quando a pausa acaba');
    caixa.node.online = true;
    await s.parts.monitor.tick();
    assert.deepEqual(s.avisos.map((a) => a.kind), ['online'], 'a volta avisa normalmente');
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.match(audit, /alerts_resume/);
  } finally { await s.close(); }
});

test('retomar antes do prazo avisa com o nome de quem retomou; sem pausa dá 404', async () => {
  const { s, loja, pausar, retomar } = await cenario();
  try {
    assert.equal((await retomar(loja)).status, 404);
    await pausar(loja, 8);
    s.avisos.length = 0;
    assert.equal((await retomar(loja)).status, 200);
    assert.match(s.avisos.at(-1).html, /<b>admin<\/b> retomou os avisos da loja <b>Loja &lt;Centro&gt;<\/b>\. Agora: todas as máquinas online/);
    assert.equal((await retomar(loja)).status, 404);
  } finally { await s.close(); }
});

test('durante a pausa: disco e problemas da máquina guardam o estado e não avisam; depois só o que é novo', async () => {
  const { s, loja, caixa, pausar, retomar } = await cenario();
  try {
    await pausar(loja, 4);
    s.avisos.length = 0;
    const ma = s.parts.machineAlerts;
    assert.equal(await ma.evaluate(caixa.ip, 'disco:', [{ key: 'disco:C', text: 'disco C com 2% livres' }]), null);
    assert.equal(s.avisos.length, 0);
    await retomar(loja);
    s.avisos.length = 0;
    assert.equal(await ma.evaluate(caixa.ip, 'disco:', [{ key: 'disco:C', text: 'disco C com 2% livres' }]), null, 'já estava guardado');
    const html = await ma.evaluate(caixa.ip, 'disco:', [{ key: 'disco:C', text: 'disco C com 2% livres' }, { key: 'disco:D', text: 'disco D com 1% livre' }]);
    assert.match(html, /disco D/);
    assert.doesNotMatch(html, /disco C/);
  } finally { await s.close(); }
});

test('durante a pausa: aparelho da rede local sem resposta não avisa', async () => {
  const { s, loja, caixa, pausar } = await cenario();
  try {
    const app = (rota, body) => s.req('POST', `/api/app/${rota}`, body, { admin: false });
    const imp = (await s.req('POST', `/api/admin/networks/${loja.id}/devices`, { name: 'Impressora', ip: '192.168.0.50', port: 9100 })).data.id;
    await app('wake', { ip: caixa.ip });
    await pausar(loja, 4);
    s.avisos.length = 0;
    for (let i = 0; i < 4; i++) assert.equal((await app('checks', { ip: caixa.ip, results: [{ id: imp, ok: false }] })).status, 200);
    assert.equal(s.avisos.length, 0);
    const lista = (await s.req('GET', `/api/admin/networks/${loja.id}/devices`)).data;
    assert.equal(lista[0].state, 'sem_resposta', 'a situação continua aparecendo na tela');
  } finally { await s.close(); }
});

test('pedido de ajuda continua avisando com a loja pausada', async () => {
  const { s, loja, caixa, pausar } = await cenario();
  try {
    await pausar(loja, 4);
    s.avisos.length = 0;
    const r = await s.req('POST', '/api/app/help', { ip: caixa.ip, text: 'impressora parou' }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(s.avisos.map((a) => a.kind), ['pedido_ajuda']);
  } finally { await s.close(); }
});

test('banco antigo (sem a coluna da pausa) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-pausa-'));
  const db1 = openDb(dir);
  db1.prepare("INSERT INTO networks (name, display_name, password_hash) VALUES ('velha', 'Velha', 'x')").run();
  db1.exec('ALTER TABLE networks DROP COLUMN alerts_paused_until');
  db1.close();
  const db2 = openDb(dir);
  assert.equal(db2.prepare("SELECT alerts_paused_until AS p FROM networks WHERE name = 'velha'").get().p, '');
  db2.close();
});

test('tela: botões só para a equipe, data escapada, sem JavaScript inline', () => {
  const js = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'static', 'admin.js'), 'utf8');
  assert.match(js, /staff-only" data-pause/);
  assert.match(js, /staff-only" data-resume/);
  assert.match(js, /avisos pausados até \$\{esc\(fmtDate\(current\.alertsPausedUntil\)\)\}/);
});
