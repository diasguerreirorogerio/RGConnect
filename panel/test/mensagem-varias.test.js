// A mesma mensagem para várias máquinas: uma loja inteira (equipe) ou todas as lojas (só administrador).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { BULK_MAX } from '../src/help-desk.js';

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
  await s.login();
  const suporte = (await s.req('POST', '/api/admin/networks', { name: 'tecnicos', displayName: 'Técnicos', password: SENHA, isSupport: true })).data;
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const gerencia = await entra('loja', 'gerencia');
  const vizinho = await entra('outra', 'vizinho');
  const k = await s.hs.createPreAuthKey({ userId: (await s.hs.listUsers()).find((u) => u.name === suporte.name).id, expiresAt: new Date(Date.now() + 1e6) });
  const tnode = s.hs._registerWithKey(k.key, 'note-tecnico');
  const tecnico = { node: tnode, ip: tnode.ipAddresses.find((x) => x.includes('.')) };
  const recebe = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data.messages || [];
  return { s, suporte, loja, outra, caixa, gerencia, vizinho, tecnico, recebe };
}

test('para a loja: todas as máquinas da rede recebem, inclusive a desligada quando liga; as outras redes não', async () => {
  const { s, loja, caixa, gerencia, vizinho, recebe } = await cenario();
  try {
    gerencia.node.online = false;
    const r = await s.req('POST', `/api/admin/networks/${loja.id}/message`, { text: ' Sistema fora do ar às 22h ' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.count, 2);
    assert.equal(r.data.online, 1);
    assert.deepEqual((await recebe(caixa.ip)).map((m) => m.text), ['Sistema fora do ar às 22h']);
    assert.deepEqual(await recebe(caixa.ip), [], 'uma vez só');
    assert.deepEqual(await recebe(vizinho.ip), [], 'outra rede não recebe');
    gerencia.node.online = true;
    s.avancar(60 * MIN);
    assert.equal((await recebe(gerencia.ip)).length, 1, 'a desligada recebe ao ligar');
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.match(audit, /machine_message_bulk/);
    assert.doesNotMatch(audit, /fora do ar/, 'o registro guarda o tamanho, nunca o texto');
    assert.equal((await s.req('POST', '/api/admin/networks/999/message', { text: 'x' })).status, 404);
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/message`, { text: '   ' })).status, 400);
  } finally { await s.close(); }
});

test('para todas as lojas: só administrador; a rede de suporte fica de fora', async () => {
  const { s, loja, caixa, gerencia, vizinho, tecnico, recebe } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const t = navegador(s.base); await t.entrar('tec', SENHA_CONTA);
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    assert.equal((await t('POST', '/api/admin/messages/all', { text: 'oi' })).status, 403, 'técnico não manda para todas');
    assert.equal((await c('POST', '/api/admin/messages/all', { text: 'oi' })).status, 403);
    assert.equal((await c('POST', `/api/admin/networks/${loja.id}/message`, { text: 'oi' })).status, 403, 'conta cliente não manda nem para a própria loja');
    assert.equal((await t('POST', `/api/admin/networks/${loja.id}/message`, { text: 'oi da equipe' })).status, 200, 'técnico manda para uma loja');
    for (const m of [caixa, gerencia]) await recebe(m.ip);

    const r = await s.req('POST', '/api/admin/messages/all', { text: 'Feliz Natal' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.count, 3);
    for (const m of [caixa, gerencia, vizinho]) assert.deepEqual((await recebe(m.ip)).map((x) => x.text), ['Feliz Natal']);
    assert.deepEqual(await recebe(tecnico.ip), [], 'a rede de suporte fica de fora');
  } finally { await s.close(); }
});

test('no máximo 10 envios em massa a cada 15 minutos por pessoa', async () => {
  const { s, loja } = await cenario();
  try {
    for (let i = 0; i < 10; i++) assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/message`, { text: `aviso ${i}` })).status, 200);
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/message`, { text: 'mais um' })).status, 429);
    assert.equal(BULK_MAX, 500);
  } finally { await s.close(); }
});

test('rede sem máquinas: avisa que não há para quem mandar', async () => {
  const { s } = await cenario();
  try {
    const vazia = (await s.req('POST', '/api/admin/networks', { name: 'vazia', displayName: 'Vazia', password: SENHA })).data;
    const r = await s.req('POST', `/api/admin/networks/${vazia.id}/message`, { text: 'oi' });
    assert.equal(r.status, 409);
  } finally { await s.close(); }
});

test('tela: botão da loja para a equipe, botão de todas só para administrador, resultado como número, sem JavaScript inline', () => {
  const pub = (...p) => fs.readFileSync(path.join(import.meta.dirname, '..', 'public', ...p), 'utf8');
  const js = pub('static', 'admin.js');
  const html = pub('admin.html');
  assert.match(html, /id="btnMsgNet" class="[^"]*staff-only"/);
  assert.match(html, /id="btnMsgAll" class="[^"]*admin-only"/);
  assert.match(js, /show\(\$\('#btnMsgAll'\), me\.role === 'admin'\)/);
  assert.match(js, /Enviada para \$\{Number\(r\.count\)\} máquina\(s\), \$\{Number\(r\.online\)\}/);
  assert.match(js, /todas as máquinas de \$\{current\.displayName\}/);
  assert.match(js, /\$\('#msgName'\)\.textContent = scope === 'net'/, 'nome da rede entra como texto, não como HTML');
  assert.doesNotMatch(html, /<button[^>]*btnMsg[^>]*\son[a-z]+=/i);
});
