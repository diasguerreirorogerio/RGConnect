// Inventário das máquinas (informado pelo app) e Wake-on-LAN (o painel pede, as máquinas ligadas da rede mandam o pacote).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanInventory, normalizeMac, inventorySummary, createInventory, WAKE_MINUTES } from '../src/inventory.js';

const SENHA = 'senha-da-rede-1';
const MAC = 'A4:BB:6D:12:34:56';

const inv = (extra = {}) => ({
  os: 'Windows 11 Pro', osBuild: '22631.4602', cpu: 'Intel(R) Core(TM) i5-10400', cores: 12, ramMb: 16232,
  manufacturer: 'Dell Inc.', model: 'OptiPlex 3080',
  disks: [{ name: 'C:', totalMb: 476000, freeMb: 30000 }, { name: 'D:', totalMb: 100000, freeMb: 5000 }],
  nics: [{ mac: 'a4-bb-6d-12-34-56', lanIp: '192.168.0.20', name: 'Realtek PCIe GbE', wireless: false }],
  programs: [{ name: 'Sistema PDV', version: '4.2' }, { name: 'AnyDesk', version: '8.0' }, { name: 'anydesk', version: '7' }],
  ...extra,
});

function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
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
  const s = await startServer();
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const alvo = await entra('loja', 'caixa01');
  const vizinho = await entra('loja', 'caixa02');
  const app = (rota, body) => s.req('POST', `/api/app/${rota}`, body, { admin: false });
  const membros = async () => (await s.req('GET', `/api/admin/networks/${net.id}/members`)).data;
  return { s, net, entra, alvo, vizinho, app, membros };
}

test('normalizeMac: aceita os formatos do Windows, recusa zerado, todo F e multicast', () => {
  assert.equal(normalizeMac('a4-bb-6d-12-34-56'), MAC);
  assert.equal(normalizeMac('A4BB6D123456'), MAC);
  assert.equal(normalizeMac('a4:bb:6d:12:34:56'), MAC);
  for (const x of ['', '00:00:00:00:00:00', 'FF-FF-FF-FF-FF-FF', '01:00:5E:00:00:01', 'A4:BB:6D:12:34', 'zz:bb:6d:12:34:56', null]) {
    assert.equal(normalizeMac(x), null, String(x));
  }
});

test('cleanInventory: só campos conhecidos, tamanhos limitados, programas sem repetir e em ordem', () => {
  const c = cleanInventory({ ...inv(), senha: 'x', programs: [...inv().programs, { name: '' }] });
  assert.equal(c.senha, undefined);
  assert.deepEqual(c.programs.map((p) => p.name), ['AnyDesk', 'Sistema PDV'], 'repetido (sem diferenciar maiúsculas) e vazio saem');
  assert.deepEqual(c.nics, [{ mac: MAC, lanIp: '192.168.0.20', name: 'Realtek PCIe GbE', wireless: false }]);
  const grande = cleanInventory({
    os: 'W'.repeat(500),
    programs: Array.from({ length: 900 }, (_, i) => ({ name: `Programa ${i}`, version: '1' })),
    nics: Array.from({ length: 40 }, (_, i) => ({ mac: `02:00:00:00:00:${String(i).padStart(2, '0')}` })),
    disks: [{ name: 'C:', totalMb: 10, freeMb: 20 }, { name: 'E:', totalMb: 0, freeMb: 0 }],
  });
  assert.equal(grande.os.length, 120);
  assert.equal(grande.programs.length, 400);
  assert.equal(grande.nics.length, 12);
  assert.deepEqual(grande.disks, [], 'disco com livre maior que o total, ou zerado, é descartado');
  assert.equal(cleanInventory({ nics: [{ mac: '00:00:00:00:00:00' }] }), null, 'nada útil');
  assert.equal(cleanInventory([1, 2]), null);
  assert.equal(cleanInventory('texto'), null);
  const r = inventorySummary(cleanInventory(inv()), 'x');
  assert.deepEqual(r.lowDisks, ['C:', 'D:'], 'menos de 10% livre');
  assert.equal(r.canWake, true);
  assert.equal(inventorySummary(cleanInventory(inv({ nics: [{ mac: MAC, wireless: true }] })), 'x').canWake, false, 'só Wi-Fi: o WoL quase nunca funciona');
});

test('o app informa o inventário: aparece resumido na lista e completo para a equipe', async () => {
  const { s, alvo, app, membros } = await cenario();
  try {
    assert.equal((await membros()).find((m) => m.name === 'caixa01').inventory, null);
    assert.deepEqual((await app('inventory', { ip: alvo.ip, inventory: inv() })).data, { ok: true });
    const m = (await membros()).find((x) => x.name === 'caixa01');
    assert.equal(m.inventory.os, 'Windows 11 Pro');
    assert.equal(m.inventory.programCount, 2);
    assert.equal(m.inventory.hasMac, true);
    const r = await s.req('GET', `/api/admin/members/${alvo.node.id}/inventory`);
    assert.equal(r.status, 200);
    assert.equal(r.data.name, 'caixa01');
    assert.equal(r.data.cpu, 'Intel(R) Core(TM) i5-10400');
    assert.equal(r.data.nics[0].mac, MAC);
    assert.ok(r.data.reportedAt);
    // um novo informe substitui o anterior
    await app('inventory', { ip: alvo.ip, inventory: inv({ os: 'Windows 10 Pro', programs: [] }) });
    assert.equal((await s.req('GET', `/api/admin/members/${alvo.node.id}/inventory`)).data.os, 'Windows 10 Pro');
    // máquina que nunca informou
    const outra = (await membros()).find((x) => x.name === 'caixa02');
    assert.equal((await s.req('GET', `/api/admin/members/${outra.id}/inventory`)).status, 404);
  } finally { s.close(); }
});

test('IP desconhecido ou inventário vazio: mesma resposta, nada gravado', async () => {
  const { s, alvo, app } = await cenario();
  try {
    const ok = await app('inventory', { ip: alvo.ip, inventory: inv() });
    for (const body of [{ ip: '100.64.9.9', inventory: inv() }, { ip: alvo.ip, inventory: {} }, { ip: 'x', inventory: inv() }, {}]) {
      const r = await app('inventory', body);
      assert.equal(r.status, ok.status);
      assert.deepEqual(r.data, ok.data);
    }
    const db = new DatabaseSync(path.join(s.dir, 'rgconnect.sqlite'));
    const ips = db.prepare('SELECT ip FROM app_inventory').all().map((x) => x.ip);
    db.close();
    assert.deepEqual(ips, [alvo.ip]);
  } finally { s.close(); }
});

test('a lista de programas pode passar de 32 KB no inventário, mas as outras rotas continuam limitadas', async () => {
  const { s, alvo, app } = await cenario();
  try {
    const programs = Array.from({ length: 400 }, (_, i) => ({ name: `Programa com um nome bem comprido de fabricante conhecido, edição profissional, número ${i}`, version: '10.0.19041.1' }));
    const body = { ip: alvo.ip, inventory: inv({ programs }) };
    assert.ok(JSON.stringify(body).length > 32 * 1024);
    assert.equal((await app('inventory', body)).status, 200);
    assert.equal((await s.req('GET', `/api/admin/members/${alvo.node.id}/inventory`)).data.programs.length, 400);
    assert.equal((await app('report', { ip: alvo.ip, version: '1.6.0', lixo: 'x'.repeat(40 * 1024) })).status, 413);
  } finally { s.close(); }
});

test('Wake-on-LAN: só para máquina desligada, com MAC conhecido e outra máquina da rede ligada com o app', async () => {
  const { s, alvo, vizinho, app } = await cenario();
  try {
    const ligar = () => s.req('POST', `/api/admin/members/${alvo.node.id}/wake`);
    let r = await ligar();
    assert.equal(r.status, 409, 'já está online');
    alvo.node.online = false;
    r = await ligar();
    assert.equal(r.status, 400);
    assert.match(r.data.error, /1\.6/);
    await app('inventory', { ip: alvo.ip, inventory: inv() });
    r = await ligar();
    assert.equal(r.status, 409, 'caixa02 está online, mas ainda não informou o app');
    assert.match(r.data.error, /Nenhuma outra máquina/);
    await app('report', { ip: vizinho.ip, version: '1.6.0' });
    vizinho.node.online = false;
    assert.equal((await ligar()).status, 409, 'o vizinho com o app está desligado');
    vizinho.node.online = true;
    assert.deepEqual(await app('wake', { ip: vizinho.ip }).then((x) => x.data), { ok: true, wake: [], exitUntil: null, messages: [], checks: [], speedTest: false, reboot: null, screenshot: null, consent: null, action: null, chat: 0, peripherals: 0, script: null, install: null, pgBackup: null }, 'nada pedido ainda');
    r = await ligar();
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { relays: ['caixa02'], macs: [MAC], minutes: WAKE_MINUTES });
    const ordens = (await app('wake', { ip: vizinho.ip })).data.wake;
    assert.equal(ordens.length, 1);
    assert.deepEqual(ordens[0].macs, [MAC]);
    assert.equal(typeof ordens[0].id, 'number');
    // o pedido não é consumido: uma segunda consulta (ou outra máquina) ainda recebe
    assert.equal((await app('wake', { ip: vizinho.ip })).data.wake.length, 1);
    const acao = s.parts.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'member_wake'").all();
    assert.equal(acao.length, 1);
    assert.equal(acao[0].actor, 'admin');
    assert.match(acao[0].detail, /caixa01/);
  } finally { s.close(); }
});

test('pedido de ligar: só máquinas online da mesma rede recebem, e ele vence em poucos minutos', async () => {
  const { s, alvo, vizinho, entra, app } = await cenario();
  try {
    await s.req('POST', '/api/admin/networks', { name: 'farmacia', password: SENHA });
    const fora = await entra('farmacia', 'farm01');
    await app('inventory', { ip: alvo.ip, inventory: inv() });
    await app('report', { ip: vizinho.ip, version: '1.6.0' });
    alvo.node.online = false;
    assert.equal((await s.req('POST', `/api/admin/members/${alvo.node.id}/wake`)).status, 200);
    const pede = async (ip) => (await app('wake', { ip })).data;
    assert.equal((await pede(vizinho.ip)).wake.length, 1);
    assert.deepEqual(await pede(fora.ip), { ok: true, wake: [], exitUntil: null, messages: [], checks: [], speedTest: false, reboot: null, screenshot: null, consent: null, action: null, chat: 0, peripherals: 0, script: null, install: null, pgBackup: null }, 'outra rede');
    assert.deepEqual(await pede('100.64.9.9'), { ok: true, wake: [], exitUntil: null, messages: [], checks: [], speedTest: false, reboot: null, screenshot: null, consent: null, action: null, chat: 0, peripherals: 0, script: null, install: null, pgBackup: null }, 'IP desconhecido: mesma resposta');
    assert.deepEqual(await pede('lixo'), { ok: true, wake: [], exitUntil: null, messages: [], checks: [], speedTest: false, reboot: null, screenshot: null, consent: null, action: null, chat: 0, peripherals: 0, script: null, install: null, pgBackup: null });
    assert.deepEqual(await pede(alvo.ip), { ok: true, wake: [], exitUntil: null, messages: [], checks: [], speedTest: false, reboot: null, screenshot: null, consent: null, action: null, chat: 0, peripherals: 0, script: null, install: null, pgBackup: null }, 'a própria máquina (desligada) não recebe');
    vizinho.node.online = false;
    assert.deepEqual(await pede(vizinho.ip), { ok: true, wake: [], exitUntil: null, messages: [], checks: [], speedTest: false, reboot: null, screenshot: null, consent: null, action: null, chat: 0, peripherals: 0, script: null, install: null, pgBackup: null }, 'máquina offline não recebe');
    vizinho.node.online = true;
    const depois = createInventory({ db: s.parts.db, hs: s.hs, now: () => Date.now() + (WAKE_MINUTES + 1) * 60e3 });
    assert.deepEqual(await depois.ordersFor(vizinho.ip), [], 'venceu');
    const antes = createInventory({ db: s.parts.db, hs: s.hs, now: () => Date.now() + (WAKE_MINUTES - 1) * 60e3 });
    assert.equal((await antes.ordersFor(vizinho.ip)).length, 1);
  } finally { s.close(); }
});

test('inventário com mais de 30 dias some da tela e não serve para o Wake-on-LAN', async () => {
  const { s, alvo, app } = await cenario();
  try {
    await app('inventory', { ip: alvo.ip, inventory: inv() });
    const velho = createInventory({ db: s.parts.db, hs: s.hs, now: () => Date.now() + 31 * 86400e3 });
    assert.equal(velho.forIp(alvo.ip), null);
    assert.equal(velho.summaryForIp(alvo.ip), null);
    alvo.node.online = false;
    await assert.rejects(velho.wake(alvo.node, 'admin'), (e) => e.status === 400);
  } finally { s.close(); }
});

test('técnico vê e liga; conta cliente não vê o inventário nem liga máquinas', async () => {
  const { s, net, alvo, vizinho, app } = await cenario();
  try {
    await app('inventory', { ip: alvo.ip, inventory: inv() });
    await app('report', { ip: vizinho.ip, version: '1.6.0' });
    alvo.node.online = false;
    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA, role: 'cliente', networks: [net.id] });
    const t = navegador(s.base); await t.entrar('tec', SENHA);
    assert.equal((await t('GET', `/api/admin/members/${alvo.node.id}/inventory`)).status, 200);
    assert.equal((await t('POST', `/api/admin/members/${alvo.node.id}/wake`)).status, 200);
    const c = navegador(s.base); assert.equal((await c.entrar('cli', SENHA)).status, 200);
    assert.equal((await c('GET', `/api/admin/members/${alvo.node.id}/inventory`)).status, 403);
    assert.equal((await c('POST', `/api/admin/members/${alvo.node.id}/wake`)).status, 403);
    // sem o cabeçalho contra CSRF, nada acontece
    const semCsrf = await fetch(`${s.base}/api/admin/members/${alvo.node.id}/wake`, { method: 'POST' });
    assert.ok([401, 403].includes(semCsrf.status));
  } finally { s.close(); }
});

test('banco antigo (sem as tabelas de inventário e de pedidos de ligar) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mig-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE app_versions (ip TEXT PRIMARY KEY, version TEXT NOT NULL, reported_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.exec("INSERT INTO app_versions (ip, version) VALUES ('100.64.0.2', '1.5.1')");
  old.close();
  const db = openDb(dir);
  const tabelas = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((x) => x.name);
  assert.ok(tabelas.includes('app_inventory'));
  assert.ok(tabelas.includes('wake_requests'));
  assert.equal(db.prepare("SELECT version FROM app_versions WHERE ip = '100.64.0.2'").get().version, '1.5.1', 'o que já existia continua');
  db.close();
});

test('página: botões de inventário e de ligar só para a equipe, e a tela do inventário sem JavaScript embutido', () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const js = fs.readFileSync(path.join(here, '..', 'public', 'static', 'admin.js'), 'utf8');
  const html = fs.readFileSync(path.join(here, '..', 'public', 'admin.html'), 'utf8');
  assert.match(js, /class="small secondary staff-only" data-inventory=/);
  assert.match(js, /class="small secondary staff-only" data-wake=/);
  assert.match(js, /!m\.online && m\.inventory && m\.inventory\.hasMac/, 'Ligar só aparece para máquina offline com MAC conhecido');
  assert.match(html, /<dialog id="dlgInventory"/);
  for (const id of ['invName', 'invInfo', 'invDisks', 'invNics', 'invProgs', 'invFilter', 'invProgCount', 'invWifiOnly', 'invWhen']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(html, /\son(click|input)=/, 'sem JavaScript embutido (CSP)');
});
