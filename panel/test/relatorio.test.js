// Relatório mensal por loja: disponibilidade, pedidos de ajuda e acessos do mês; equipe vê o detalhe, cliente só números das redes dele.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';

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
  let agora = Date.parse('2026-12-20T15:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const vizinho = await entra('outra', 'vizinho');
  // dois pedidos de ajuda da loja (um resolvido) e um da outra rede
  const pede = (ip, text) => s.req('POST', '/api/app/help', { ip, text }, { admin: false });
  assert.equal((await pede(caixa.ip, 'impressora <b>parou</b>')).status, 200);
  s.avancar(6 * MIN);
  assert.equal((await pede(caixa.ip, 'sistema lento')).status, 200);
  assert.equal((await pede(vizinho.ip, 'outra loja')).status, 200);
  const pedidos = (await s.req('GET', '/api/admin/help')).data.requests;
  await s.req('POST', `/api/admin/help/${pedidos.find((p) => p.text === 'sistema lento').id}/done`);
  // acessos informados pelo app: dois na loja em dezembro, um em novembro e um na outra rede
  const db = openDb(s.dir);
  const ins = db.prepare(`INSERT INTO peer_sessions (src_ip, src_name, src_network, dst_ip, dst_name, dst_network, started_at, ended_at)
    VALUES (?, ?, 'tecnicos', ?, ?, ?, ?, ?)`);
  ins.run('100.64.9.1', 'note-<rogerio>', caixa.ip, 'caixa', 'loja', '2026-12-05 13:00:00', '2026-12-05 13:30:00');
  ins.run('100.64.9.1', 'note-rogerio', caixa.ip, 'caixa', 'loja', '2026-12-10 10:00:00', '2026-12-10 11:00:00');
  ins.run('100.64.9.1', 'note-rogerio', caixa.ip, 'caixa', 'loja', '2026-11-20 10:00:00', '2026-11-20 12:00:00');
  ins.run('100.64.9.1', 'note-rogerio', vizinho.ip, 'vizinho', 'outra', '2026-12-11 10:00:00', '2026-12-11 10:10:00');
  db.close();
  const relatorio = (f, net, mes) => f('GET', `/api/admin/networks/${net.id}/report${mes ? `?month=${mes}` : ''}`);
  return { s, loja, outra, relatorio };
}

test('equipe: disponibilidade, pedidos com texto e acessos do mês, só da loja pedida; fica no registro', async () => {
  const { s, loja, relatorio } = await cenario();
  try {
    const r = await relatorio(s.req, loja);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const d = r.data;
    assert.equal(d.month, '2026-12');
    assert.equal(d.staff, true);
    assert.equal(d.network.displayName, 'Loja <Centro>');
    assert.deepEqual(d.availability.machines.map((m) => m.name), ['caixa']);
    assert.deepEqual({ total: d.help.total, resolved: d.help.resolved, open: d.help.open }, { total: 2, resolved: 1, open: 1 });
    assert.deepEqual(d.help.items.map((x) => x.text), ['impressora <b>parou</b>', 'sistema lento']);
    assert.equal(d.help.items[1].handledBy, 'admin');
    assert.equal(d.sessions.count, 2, 'só dezembro e só a loja');
    assert.equal(d.sessions.seconds, 90 * 60);
    assert.equal(d.sessions.items[0].from, 'note-<rogerio>');
    assert.ok(Array.isArray(d.months) && d.months.includes('2026-11'));
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.match(audit, /monthly_report/);

    const nov = (await relatorio(s.req, loja, '2026-11')).data;
    assert.equal(nov.sessions.count, 1);
    assert.equal(nov.help.total, 0);
    assert.equal((await relatorio(s.req, loja, '2027-01')).status, 400, 'mês que não começou');
    assert.equal((await relatorio(s.req, loja, 'lixo')).status, 400);
    assert.equal((await s.req('GET', '/api/admin/networks/999/report')).status, 404);
  } finally { await s.close(); }
});

test('conta cliente: só as redes dela, com os números e sem o texto dos pedidos nem os nomes de quem acessou; técnico vê tudo', async () => {
  const { s, loja, outra, relatorio } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    const r = await relatorio(c, loja);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.staff, false);
    assert.equal(r.data.help.total, 2);
    assert.equal(r.data.help.items, undefined);
    assert.equal(r.data.sessions.count, 2);
    assert.equal(r.data.sessions.items, undefined);
    const txt = JSON.stringify(r.data);
    for (const segredo of ['impressora', 'sistema lento', 'note-', 'tecnicos']) assert.ok(!txt.includes(segredo), segredo);
    assert.equal((await relatorio(c, outra)).status, 404, 'rede de outro cliente');

    const t = navegador(s.base); await t.entrar('tec', SENHA_CONTA);
    const rt = await relatorio(t, outra);
    assert.equal(rt.status, 200);
    assert.equal(rt.data.help.items[0].text, 'outra loja');
  } finally { await s.close(); }
});

test('a página /relatorio existe, sem JavaScript inline, e escapa o que mostra', async () => {
  const { s } = await cenario();
  try {
    const res = await fetch(`${s.base}/relatorio?rede=1`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.doesNotMatch(html, /<script>|<script [^>]*>[^<]|\son[a-z]+=/i, 'sem JavaScript inline');
    assert.match(html, /src="\/static\/relatorio\.js"/);
    assert.match(res.headers.get('content-security-policy') || '', /script-src 'self'/);
  } finally { await s.close(); }
  const js = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'static', 'relatorio.js'), 'utf8');
  for (const campo of ['x.text', 'x.name', 'x.from', 'x.to', 'm.name', 'r.network.displayName', 'x.handledBy', 'r.generatedBy']) {
    assert.ok(js.includes(`esc(${campo})`), `${campo} escapado`);
  }
  assert.doesNotMatch(js, /\$\{(x|m)\.(text|name|from|to)\}/, 'nada sem esc');
  const admin = fs.readFileSync(path.join(import.meta.dirname, '..', 'public', 'static', 'admin.js'), 'utf8');
  assert.match(admin, /href="\/relatorio\?rede=\$\{encodeURIComponent\(n\.id\)\}&amp;mes=\$\{encodeURIComponent\(r\.month\)\}" target="_blank" rel="noopener"/);
});
