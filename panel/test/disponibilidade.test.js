// Disponibilidade por loja: quanto do mês cada máquina ficou online, quedas e maior tempo offline, com planilha.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { machineAvailability, monthRange, currentMonth, monthOptions, availabilityReport, availabilityCsv } from '../src/availability.js';
import { sqlTime } from '../src/sessions-log.js';

const H = 3600e3;
const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';

test('mês no horário de Brasília: começa às 03:00 UTC, mês futuro ou inválido é recusado', () => {
  const agora = Date.parse('2026-12-18T12:00:00Z');
  assert.equal(currentMonth(Date.parse('2026-12-01T02:30:00Z')), '2026-11', 'ainda é 30/11 em Brasília');
  assert.equal(currentMonth(agora), '2026-12');
  const nov = monthRange('2026-11', agora);
  assert.equal(new Date(nov.from).toISOString(), '2026-11-01T03:00:00.000Z');
  assert.equal(new Date(nov.to).toISOString(), '2026-12-01T03:00:00.000Z');
  assert.equal(nov.complete, true);
  const dez = monthRange('2026-12', agora);
  assert.equal(dez.to, agora, 'o mês corrente vai só até agora');
  assert.equal(dez.complete, false);
  assert.throws(() => monthRange('2027-01', agora), (e) => e.status === 400);
  assert.throws(() => monthRange('2026-13', agora), (e) => e.status === 400);
  assert.throws(() => monthRange("2026-11';--", agora), (e) => e.status === 400);
  assert.deepEqual(monthOptions(agora).slice(0, 2), ['2026-12', '2026-11']);
});

test('conta: períodos sobrepostos não somam duas vezes, quedas e maior tempo offline', () => {
  const from = 0; const to = 100 * H;
  const s = [
    { start: 10 * H, end: 30 * H },
    { start: 20 * H, end: 40 * H },   // sobrepõe o anterior
    { start: 60 * H, end: 70 * H },
    { start: 90 * H, end: null },     // ainda online
  ];
  const a = machineAvailability(s, { from, to, measureFrom: from, nowMs: to });
  assert.equal(a.online, 30 * H + 10 * H + 10 * H);
  assert.equal(a.offline, 50 * H);
  assert.equal(a.pct, 50);
  assert.equal(a.drops, 3, 'a sessão aberta não é queda');
  assert.equal(a.longestOffline, 20 * H, 'de 40h a 60h e de 70h a 90h');
  // medido só desde que a máquina entrou (50h): o que veio antes não conta
  const b = machineAvailability(s, { from, to, measureFrom: 50 * H, nowMs: to });
  assert.equal(b.measured, 50 * H);
  assert.equal(b.online, 20 * H);
  assert.equal(b.pct, 40);
  assert.equal(b.drops, 1);
  // entrou depois do fim do período: sem medição
  assert.equal(machineAvailability(s, { from, to, measureFrom: 200 * H, nowMs: to }).pct, null);
});

test('relatório e planilha: agrupa por rede, a pior máquina primeiro, e neutraliza fórmulas', async () => {
  const s = await startServer();
  try {
    await s.login();
    const { db } = s.parts;
    const agora = Date.parse('2026-12-18T12:00:00Z');
    const nov = monthRange('2026-11', agora);
    const nodes = [
      { id: '1', givenName: 'caixa', user: { name: 'loja' }, ipAddresses: ['100.64.0.1'], createdAt: '2026-10-01T00:00:00Z' },
      { id: '2', givenName: '=HYPERLINK("x")', user: { name: 'loja' }, ipAddresses: ['100.64.0.2'], createdAt: '2026-10-01T00:00:00Z' },
      { id: '3', givenName: 'outra', user: { name: 'outra' }, ipAddresses: ['100.64.0.3'], createdAt: '2026-10-01T00:00:00Z' },
    ];
    const ins = db.prepare('INSERT INTO node_sessions (node_id, node_name, network, ip, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('1', 'caixa', 'loja', '100.64.0.1', sqlTime(Date.parse('2026-10-20T00:00:00Z')), null);           // online o mês todo
    ins.run('2', 'x', 'loja', '100.64.0.2', sqlTime(nov.from), sqlTime(nov.from + 24 * H));                    // caiu no 1º dia
    const r = availabilityReport(db, { networks: [{ id: 1, name: 'loja', displayName: 'Loja' }], nodes, month: '2026-11', nowMs: agora });
    assert.equal(r.networks.length, 1, 'só as redes pedidas');
    const [pior, melhor] = r.networks[0].machines;
    assert.equal(melhor.name, 'caixa');
    assert.equal(melhor.pct, 100);
    assert.equal(melhor.drops, 0);
    assert.equal(pior.drops, 1);
    assert.ok(pior.pct < 4);
    assert.equal(r.networks[0].drops, 1);
    const csv = availabilityCsv(r);
    assert.ok(csv.startsWith('\ufeffRede;Máquina;'));
    assert.ok(csv.includes(`'=HYPERLINK`), 'nome que começa com = vira texto');
    assert.ok(!csv.includes(';=HYPERLINK'));
  } finally { s.close(); }
});

function navegador(base) {
  let cookie = '';
  const f = async (method, url) => {
    const res = await fetch(base + url, { method, headers: { 'X-RGConnect': '1', Cookie: cookie, 'Content-Type': 'application/json' },
      body: f.body ? JSON.stringify(f.body) : undefined });
    f.body = undefined;
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  f.entrar = (username, password) => { f.body = { username, password }; return f('POST', '/api/auth/login'); };
  return f;
}

test('rotas: administrador vê tudo; conta cliente só a rede dela, inclusive na planilha', async () => {
  const s = await startServer();
  try {
    await s.login();
    const a = (await s.req('POST', '/api/admin/networks', { name: 'loja-a', password: SENHA })).data;
    await s.req('POST', '/api/admin/networks', { name: 'loja-b', password: SENHA });
    for (const [rede, nome] of [['loja-a', 'caixa-a'], ['loja-b', 'caixa-b']]) {
      const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false })).data;
      const node = s.hs._registerWithKey(j.authKey, nome);
      node.createdAt = new Date(Date.now() - 40 * 86400e3).toISOString();
      s.parts.db.prepare('INSERT INTO node_sessions (node_id, node_name, network, ip, started_at) VALUES (?, ?, ?, ?, ?)')
        .run(String(node.id), nome, rede, '', sqlTime(Date.now() - 40 * 86400e3));
    }
    const tudo = await s.req('GET', '/api/admin/availability');
    assert.equal(tudo.status, 200);
    assert.equal(tudo.data.month, currentMonth(Date.now()));
    assert.ok(tudo.data.months.length >= 6);
    assert.deepEqual(tudo.data.networks.map((n) => n.name).filter((n) => n.startsWith('loja')).sort(), ['loja-a', 'loja-b']);
    assert.equal(tudo.data.networks.find((n) => n.name === 'loja-a').machines[0].pct, 100);
    assert.equal((await s.req('GET', '/api/admin/availability?month=2099-01')).status, 400);
    assert.equal((await s.req('GET', '/api/admin/availability?network=99999')).status, 404);

    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [a.id] });
    const c = navegador(s.base);
    assert.equal((await c.entrar('cli', SENHA_CONTA)).status, 200);
    const dele = await c('GET', '/api/admin/availability');
    assert.equal(dele.status, 200);
    assert.deepEqual(dele.data.networks.map((n) => n.name), ['loja-a']);
    const csv = await c('GET', '/api/admin/availability.csv');
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get('content-disposition'), /attachment; filename="disponibilidade-\d{4}-\d{2}\.csv"/);
    assert.ok(csv.data.includes('caixa-a'));
    assert.ok(!csv.data.includes('caixa-b'), 'a planilha do cliente não mostra outra loja');
    const b = tudo.data.networks.find((n) => n.name === 'loja-b');
    assert.equal((await c('GET', `/api/admin/availability?network=${b.id}`)).status, 404);
  } finally { s.close(); }
});

test('página: botão e tela de disponibilidade, nomes escapados e sem JavaScript embutido', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const here = path.dirname(new URL(import.meta.url).pathname);
  const html = fs.readFileSync(path.join(here, '../public/admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(here, '../public/static/admin.js'), 'utf8');
  assert.match(html, /id="btnAvail"/);
  assert.match(html, /id="dlgAvail"/);
  assert.ok(!/<script>[^<]/.test(html), 'sem script embutido');
  const trecho = js.slice(js.indexOf('// ---------- disponibilidade por loja'), js.indexOf('// ---------- minha senha'));
  assert.match(trecho, /\$\{esc\(m\.name\)\}/);
  assert.match(trecho, /\$\{esc\(n\.displayName \|\| n\.name\)\}/);
  assert.ok(!/\$\{m\.name\}|\$\{n\.name\}/.test(trecho), 'nenhum nome sem esc()');
});
