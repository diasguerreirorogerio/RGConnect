// Pedido de ajuda pelo app e mensagem do suporte para a tela da loja.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanText } from '../src/help-desk.js';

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
    return { status: res.status, data, headers: res.headers };
  };
  f.entrar = (username, password) => f('POST', '/api/auth/login', { username, password });
  return f;
}

async function cenario() {
  let agora = Date.parse('2026-12-18T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const gerencia = await entra('outra', 'gerencia');
  const app = (rota, body) => s.req('POST', `/api/app/${rota}`, body, { admin: false });
  return { s, loja, outra, caixa, gerencia, app };
}

test('a loja pede ajuda: chega no Telegram/WhatsApp com nome, rede e IP, escapado e sem links, e aparece no painel', async () => {
  const { s, caixa, app } = await cenario();
  try {
    const r = await app('help', { ip: caixa.ip, text: '  Impressora <b>parou</b>\u0007 veja https://golpe.example/x  ' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data, { ok: true });
    assert.equal(s.avisos.length, 1);
    const a = s.avisos[0];
    assert.equal(a.kind, 'pedido_ajuda');
    assert.match(a.html, /<b>caixa<\/b>/);
    assert.match(a.html, /Loja &lt;Centro&gt;/);
    assert.match(a.html, /Impressora &lt;b&gt;parou&lt;\/b&gt; veja \[link removido\]/);
    assert.doesNotMatch(a.html, /golpe/);
    assert.match(a.html, /Informado pelo app/);
    const lista = await s.req('GET', '/api/admin/help');
    assert.equal(lista.data.open, 1);
    assert.equal(lista.data.requests[0].name, 'caixa');
    assert.equal(lista.data.requests[0].network, 'Loja <Centro>');
    assert.equal(lista.data.requests[0].handledAt, null);
  } finally { await s.close(); }
});

test('no máximo um pedido a cada 5 minutos por IP; IP desconhecido responde igual e também espera; texto vazio é recusado', async () => {
  const { s, caixa, app } = await cenario();
  try {
    assert.equal((await app('help', { ip: caixa.ip, text: 'ajuda' })).status, 200);
    const de_novo = await app('help', { ip: caixa.ip, text: 'ajuda de novo' });
    assert.equal(de_novo.status, 429);
    assert.match(de_novo.data.error, /Aguarde/);
    s.avancar(4 * MIN);
    assert.equal((await app('help', { ip: caixa.ip, text: 'ainda?' })).status, 429);
    s.avancar(1 * MIN + 1000);
    assert.equal((await app('help', { ip: caixa.ip, text: 'agora pode' })).status, 200);
    assert.equal(s.avisos.length, 2);

    const fantasma = await app('help', { ip: '100.64.99.99', text: 'oi' });
    assert.deepEqual([fantasma.status, fantasma.data], [200, { ok: true }], 'não revela que o IP não existe');
    assert.equal((await app('help', { ip: '100.64.99.99', text: 'oi' })).status, 429, 'a espera vale para qualquer IP informado');
    assert.deepEqual((await app('help', { ip: 'lixo', text: 'oi' })).data, { ok: true });
    assert.equal(s.avisos.length, 2, 'nem IP desconhecido nem lixo avisam');
    assert.equal((await app('help', { ip: caixa.ip, text: '   ' })).status, 400);
    assert.equal((await s.req('GET', '/api/admin/help')).data.requests.length, 2);
  } finally { await s.close(); }
});

test('texto limitado a 300 caracteres', async () => {
  assert.equal([...cleanText('á'.repeat(400), 300)].length, 300);
  assert.equal(cleanText('a\n\n\n\nb', 300), 'a\n\nb');
  assert.equal(cleanText('ver www.site.com agora', 300), 'ver [link removido] agora');
  assert.equal(cleanText('ver https://x.y', 300, { links: true }), 'ver https://x.y');
});

test('marcar como resolvido: técnico pode, fica registrado; conta cliente não vê os pedidos', async () => {
  const { s, loja, caixa, app } = await cenario();
  try {
    await app('help', { ip: caixa.ip, text: 'ajuda' });
    const id = (await s.req('GET', '/api/admin/help')).data.requests[0].id;
    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    assert.equal((await c('GET', '/api/admin/help')).status, 403);
    assert.equal((await c('POST', `/api/admin/help/${id}/done`)).status, 403);
    const t = navegador(s.base); await t.entrar('tec', SENHA_CONTA);
    const r = await t('POST', `/api/admin/help/${id}/done`);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.open, 0);
    const lista = (await s.req('GET', '/api/admin/help')).data;
    assert.equal(lista.requests[0].handledBy, 'tec');
    assert.ok(lista.requests[0].handledAt);
    assert.equal((await s.req('POST', '/api/admin/help/999/done')).status, 404);
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(JSON.stringify(audit).includes('help_done'));
  } finally { await s.close(); }
});

test('mensagem para a tela: só a máquina certa recebe, uma vez, dentro de 24 horas; cliente não manda', async () => {
  const { s, loja, caixa, gerencia, app } = await cenario();
  try {
    const r = await s.req('POST', `/api/admin/members/${caixa.node.id}/message`, { text: 'Vou acessar seu computador agora.' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await app('wake', { ip: gerencia.ip })).data.messages.length, 0, 'outra máquina não recebe');
    assert.equal((await app('wake', { ip: 'lixo' })).data.messages.length, 0);
    const msgs = (await app('wake', { ip: caixa.ip })).data.messages;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].text, 'Vou acessar seu computador agora.');
    assert.equal(msgs[0].by, 'admin');
    assert.equal((await app('wake', { ip: caixa.ip })).data.messages.length, 0, 'entregue uma vez só');
    const hist = (await s.req('GET', `/api/admin/members/${caixa.node.id}/messages`)).data;
    assert.ok(hist[0].deliveredAt, 'painel mostra que foi entregue');

    await s.req('POST', `/api/admin/members/${caixa.node.id}/message`, { text: 'antiga' });
    s.avancar(25 * 3600e3);
    assert.equal((await app('wake', { ip: caixa.ip })).data.messages.length, 0, 'mais de 24 horas: não entrega');

    assert.equal((await s.req('POST', `/api/admin/members/${caixa.node.id}/message`, { text: '  ' })).status, 400);
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    assert.equal((await c('POST', `/api/admin/members/${caixa.node.id}/message`, { text: 'oi' })).status, 403);
    const sem = await fetch(`${s.base}/api/admin/members/${caixa.node.id}/message`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"text":"x"}' });
    assert.ok([401, 403].includes(sem.status));
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(JSON.stringify(audit).includes('machine_message'));
  } finally { await s.close(); }
});

test('banco antigo (sem as tabelas de ajuda e mensagens) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-help-'));
  const db1 = openDb(dir);
  db1.prepare("INSERT INTO audit_log (actor, action, detail, ip) VALUES ('x', 'teste', '{}', '')").run();
  db1.exec('DROP TABLE help_requests; DROP TABLE help_cooldown; DROP TABLE machine_messages');
  db1.close();
  const db2 = openDb(dir);
  for (const t of ['help_requests', 'help_cooldown', 'machine_messages']) {
    assert.ok(db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  }
  assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'teste'").get().c, 1);
  db2.close();
});

test('tela: pedido e mensagem são escapados, botão Mensagem só para a equipe, sem JavaScript inline', () => {
  const pub = (...p) => fs.readFileSync(path.join(import.meta.dirname, '..', 'public', ...p), 'utf8');
  const js = pub('static', 'admin.js');
  const html = pub('admin.html');
  // tudo o que vem do app ou de outra pessoa passa por esc()
  const ajuda = js.slice(js.indexOf('async function loadHelp()'), js.indexOf("$('#btnHelp').addEventListener"));
  for (const campo of ['h.name', 'h.network', 'h.ip', 'h.text']) assert.ok(ajuda.includes(`esc(${campo})`), `${campo} escapado`);
  assert.doesNotMatch(ajuda, /\$\{h\.(name|network|ip|text|handledBy)\}/, 'nada sem esc');
  const hist = js.slice(js.indexOf('async function loadMsgHist()'), js.indexOf('async function loadMsgHist()') + 600);
  assert.ok(hist.includes('esc(m.text)') && hist.includes('esc(m.by)'));
  assert.match(js, /b\('staff', `data-msg="\$\{esc\(m\.id\)\}"/, 'botão Mensagem só para a equipe');
  assert.match(html, /id="msgText"[^>]*maxlength="300"/);
  assert.match(html, /senha/i);
  for (const id of ['dlgHelp', 'dlgMsg']) {
    const bloco = html.slice(html.indexOf(`id="${id}"`), html.indexOf('</dialog>', html.indexOf(`id="${id}"`)));
    assert.doesNotMatch(bloco, /\son[a-z]+=|<script/i, `${id} sem JavaScript inline`);
  }
});
