// Vigiar aparelhos da rede local de uma loja: cadastro, quem testa, resultado, avisos.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { privateIpv4, CHECKER_WINDOW_MS, STALE_MS } from '../src/lan-devices.js';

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
  f.entrar = (username, password) => f('POST', '/api/auth/login', { username, password });
  return f;
}

async function cenario({ avisa = true } = {}) {
  let agora = Date.parse('2026-12-18T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA, notifyOffline: avisa })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA, notifyOffline: true })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');        // menor IP: é quem testa
  const gerencia = await entra('loja', 'gerencia');
  const vizinho = await entra('outra', 'vizinho');
  const app = (rota, body) => s.req('POST', `/api/app/${rota}`, body, { admin: false });
  const pede = async (ip) => (await app('wake', { ip })).data.checks;
  const add = (net, body) => s.req('POST', `/api/admin/networks/${net.id}/devices`, body);
  const lista = async (net) => (await s.req('GET', `/api/admin/networks/${net.id}/devices`)).data;
  return { s, loja, outra, caixa, gerencia, vizinho, app, pede, add, lista };
}

test('endereço de rede local: só 10/8, 172.16/12 e 192.168/16, sem rede nem broadcast', () => {
  assert.equal(privateIpv4(' 192.168.0.50 '), '192.168.0.50');
  assert.equal(privateIpv4('10.1.2.3'), '10.1.2.3');
  assert.equal(privateIpv4('172.16.0.1'), '172.16.0.1');
  assert.equal(privateIpv4('172.31.255.254'), '172.31.255.254');
  for (const x of ['8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '100.64.0.1', '127.0.0.1', '192.168.0.0',
    '192.168.0.255', '192.168.0.256', '192.168.01.5', '192.168.0', 'impressora', '', null]) {
    assert.equal(privateIpv4(x), null, String(x));
  }
});

test('cadastro: só administrador, só endereço local, porta válida, sem repetir; técnico vê, cliente não; fica no registro', async () => {
  const { s, loja, add, lista } = await cenario();
  try {
    assert.equal((await add(loja, { name: 'Impressora', ip: '8.8.8.8', port: 9100 })).status, 400);
    assert.equal((await add(loja, { name: 'Impressora', ip: '192.168.0.50', port: 0 })).status, 400);
    assert.equal((await add(loja, { name: 'Impressora', ip: '192.168.0.50', port: 70000 })).status, 400);
    assert.equal((await add(loja, { name: '  ', ip: '192.168.0.50', port: 9100 })).status, 400);
    const r = await add(loja, { name: ' Impressora\u0007 fiscal ', ip: '192.168.0.50', port: '9100' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.name, 'Impressora fiscal');
    assert.equal((await add(loja, { name: 'De novo', ip: '192.168.0.50', port: 9100 })).status, 409);
    assert.equal((await s.req('POST', '/api/admin/networks/999/devices', { name: 'x', ip: '10.0.0.1', port: 1 })).status, 404);
    for (let i = 1; i < 20; i++) assert.equal((await add(loja, { name: `cam ${i}`, ip: `10.0.0.${i}`, port: 554 })).status, 201);
    assert.equal((await add(loja, { name: 'cam 20', ip: '10.0.0.20', port: 554 })).status, 400, 'no máximo 20 por rede');

    const l = await lista(loja);
    assert.equal(l.length, 20);
    const imp = l.find((d) => d.ip === '192.168.0.50');
    assert.equal(imp.state, 'sem_verificacao');
    assert.equal(imp.port, 9100);

    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const t = navegador(s.base); await t.entrar('tec', SENHA_CONTA);
    assert.equal((await t('GET', `/api/admin/networks/${loja.id}/devices`)).status, 200, 'técnico vê');
    assert.equal((await t('POST', `/api/admin/networks/${loja.id}/devices`, { name: 'x', ip: '10.9.9.9', port: 80 })).status, 403);
    assert.equal((await t('DELETE', `/api/admin/networks/${loja.id}/devices/${imp.id}`)).status, 403);
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    assert.equal((await c('GET', `/api/admin/networks/${loja.id}/devices`)).status, 403, 'conta cliente não vê');

    assert.equal((await s.req('DELETE', `/api/admin/networks/${loja.id}/devices/${imp.id}`)).status, 200);
    assert.equal((await s.req('DELETE', `/api/admin/networks/${loja.id}/devices/${imp.id}`)).status, 404);
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.ok(audit.includes('lan_device_add') && audit.includes('lan_device_remove'));
  } finally { await s.close(); }
});

test('quem testa: só a máquina de menor IP da loja que perguntou há pouco; outra rede e IP desconhecido não recebem; troca sozinha', async () => {
  const { s, loja, caixa, gerencia, vizinho, add, pede } = await cenario();
  try {
    const id = (await add(loja, { name: 'Impressora', ip: '192.168.0.50', port: 9100 })).data.id;
    const esperado = [{ id, ip: '192.168.0.50', port: 9100 }];
    assert.deepEqual(await pede(gerencia.ip), esperado, 'sozinha, a gerência testa');
    assert.deepEqual(await pede(caixa.ip), esperado, 'o caixa tem IP menor: passa a testar');
    assert.deepEqual(await pede(gerencia.ip), [], 'a gerência para');
    assert.deepEqual(await pede(vizinho.ip), [], 'outra rede não recebe os aparelhos desta');
    assert.deepEqual(await pede('100.64.9.9'), []);
    assert.deepEqual(await pede('lixo'), []);

    // o caixa some do painel por mais de 150 segundos: a gerência assume
    s.avancar(CHECKER_WINDOW_MS + 1000);
    assert.deepEqual(await pede(gerencia.ip), esperado, 'caixa parou de perguntar');
    // o caixa volta e fica offline no Headscale: não testa, mesmo tendo perguntado
    assert.deepEqual(await pede(caixa.ip), esperado);
    caixa.node.online = false;
    assert.deepEqual(await pede(gerencia.ip), esperado, 'caixa offline: gerência testa');
    assert.deepEqual(await pede(caixa.ip), [], 'máquina offline não recebe');
  } finally { await s.close(); }
});

test('resultado: 3 falhas seguidas avisam uma vez, a volta avisa; só vale o de quem testa; escapado e marcado como informado pelo app', async () => {
  const { s, loja, outra, caixa, gerencia, app, pede, add, lista } = await cenario();
  try {
    const imp = (await add(loja, { name: 'Impressora <fiscal>', ip: '192.168.0.50', port: 9100 })).data.id;
    const erp = (await add(loja, { name: 'ERP', ip: '192.168.0.10', port: 5432 })).data.id;
    const deOutra = (await add(outra, { name: 'Câmera', ip: '10.0.0.5', port: 554 })).data.id;
    await pede(caixa.ip);
    await pede(gerencia.ip);
    const relata = (ip, results) => app('checks', { ip, results });

    // quem não testa é ignorado (e recebe a mesma resposta)
    for (let i = 0; i < 3; i++) assert.deepEqual((await relata(gerencia.ip, [{ id: imp, ok: false }])).data, { ok: true });
    assert.equal((await lista(loja)).find((d) => d.id === imp).state, 'sem_verificacao');
    assert.equal(s.avisos.length, 0);

    await relata(caixa.ip, [{ id: imp, ok: false }, { id: erp, ok: true }, { id: deOutra, ok: false }]);
    let l = await lista(loja);
    assert.equal(l.find((d) => d.id === imp).state, 'falhando');
    assert.equal(l.find((d) => d.id === erp).state, 'ok');
    assert.ok(l.find((d) => d.id === erp).lastOkAt);
    assert.equal(l.find((d) => d.id === erp).checkerIp, caixa.ip);
    assert.equal((await lista(outra))[0].state, 'sem_verificacao', 'aparelho de outra rede não muda');

    await relata(caixa.ip, [{ id: imp, ok: false }]);
    assert.equal(s.avisos.length, 0, 'duas falhas: ainda não');
    await relata(caixa.ip, [{ id: imp, ok: false }, { id: imp, ok: false }]);
    assert.equal(s.avisos.length, 1, 'terceira falha: avisa (repetido no mesmo envio conta uma vez)');
    const a = s.avisos[0];
    assert.equal(a.kind, 'aparelho_local');
    assert.match(a.html, /Impressora &lt;fiscal&gt;/);
    assert.match(a.html, /Loja &lt;Centro&gt;/);
    assert.match(a.html, /192\.168\.0\.50:9100/);
    assert.match(a.html, /<b>caixa<\/b>/);
    assert.match(a.html, /Informado pelo app/);
    assert.equal((await lista(loja)).find((d) => d.id === imp).state, 'sem_resposta');

    await relata(caixa.ip, [{ id: imp, ok: false }]);
    assert.equal(s.avisos.length, 1, 'continua fora: não repete');
    await relata(caixa.ip, [{ id: imp, ok: true }]);
    assert.equal(s.avisos.length, 2);
    assert.match(s.avisos[1].html, /voltou a responder/);
    assert.equal((await lista(loja)).find((d) => d.id === imp).state, 'ok');

    // fora das redes locais da máquina: não conta como falha
    await relata(caixa.ip, [{ id: erp, outside: true }]);
    assert.equal((await lista(loja)).find((d) => d.id === erp).state, 'fora_da_rede');
    // sem teste há mais de 3 minutos: "sem verificação"
    s.avancar(STALE_MS + 1000);
    assert.equal((await lista(loja)).find((d) => d.id === imp).state, 'sem_verificacao');
    // lixo não quebra nada
    for (const b of [{}, { ip: caixa.ip }, { ip: caixa.ip, results: 'x' }, { ip: caixa.ip, results: [null, 1, { id: 'a' }] }]) {
      assert.equal((await app('checks', b)).status, 200);
    }
  } finally { await s.close(); }
});

test('rede que não avisa: guarda o estado e não manda nada; excluir a rede apaga os aparelhos', async () => {
  const { s, loja, caixa, app, pede, add, lista } = await cenario({ avisa: false });
  try {
    const imp = (await add(loja, { name: 'Impressora', ip: '192.168.0.50', port: 9100 })).data.id;
    await pede(caixa.ip);
    for (let i = 0; i < 4; i++) await app('checks', { ip: caixa.ip, results: [{ id: imp, ok: false }] });
    assert.equal((await lista(loja))[0].state, 'sem_resposta');
    assert.equal(s.avisos.length, 0);
    assert.equal((await s.req('DELETE', `/api/admin/networks/${loja.id}`)).status, 200);
    const db = openDb(s.dir);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM lan_devices').get().c, 0);
    db.close();
  } finally { await s.close(); }
});

test('banco antigo (sem a tabela de aparelhos) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-lan-'));
  const db1 = openDb(dir);
  db1.prepare("INSERT INTO audit_log (actor, action, detail, ip) VALUES ('x', 'teste', '{}', '')").run();
  db1.exec('DROP TABLE lan_devices');
  db1.close();
  const db2 = openDb(dir);
  assert.ok(db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'lan_devices'").get());
  assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'teste'").get().c, 1);
  db2.close();
});

test('tela: cartão só para a equipe, cadastro só para administrador, tudo escapado, sem JavaScript inline', () => {
  const pub = (...p) => fs.readFileSync(path.join(import.meta.dirname, '..', 'public', ...p), 'utf8');
  const js = pub('static', 'admin.js');
  const html = pub('admin.html');
  assert.match(html, /id="devCard" class="card staff-only"/);
  assert.match(html, /id="btnDevAdd" class="[^"]*admin-only"/);
  const bloco = js.slice(js.indexOf('async function loadDevices()'), js.indexOf("$('#btnDevAdd')"));
  for (const campo of ['d.name', 'd.ip']) assert.ok(bloco.includes(`esc(${campo})`), `${campo} escapado`);
  assert.doesNotMatch(bloco, /\$\{d\.(name|ip|state)\}/, 'nada sem esc');
  assert.match(bloco, /admin-only" data-dev-del/);
  for (const id of ['dlgDev', 'devCard']) {
    const b = html.slice(html.indexOf(`id="${id}"`), html.indexOf(id === 'dlgDev' ? '</dialog>' : '</table>', html.indexOf(`id="${id}"`)));
    assert.doesNotMatch(b, /\son[a-z]+=|<script/i, `${id} sem JavaScript inline`);
  }
});
