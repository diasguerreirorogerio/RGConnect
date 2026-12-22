// Horas de suporte por cliente: junção das conexões do PC de suporte, motivo, lançamentos manuais, valor por hora, permissões e CSV.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { mergeIntervals, parseRate } from '../src/support-hours.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

test('mergeIntervals junta pedaços sobrepostos ou a menos de 5 minutos', () => {
  const m = mergeIntervals([{ start: 0, end: 10 * MIN }, { start: 12 * MIN, end: 20 * MIN }, { start: 40 * MIN, end: 50 * MIN }, { start: 45 * MIN, end: 55 * MIN }]);
  assert.deepEqual(m.map((x) => [x.start / MIN, x.end / MIN]), [[0, 20], [40, 55]]);
});

test('parseRate aceita formatos brasileiros', () => {
  assert.equal(parseRate('150'), 15000);
  assert.equal(parseRate('150,50'), 15050);
  assert.equal(parseRate('R$ 1.200,00'), 120000);
  assert.equal(parseRate(''), 0);
  assert.throws(() => parseRate('abc'), /inválido/);
  assert.throws(() => parseRate('1,234'), /inválido/);
});

function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, type: res.headers.get('content-type') };
  };
  f.entrar = async (u) => { const r = await f('POST', '/api/auth/login', { username: u, password: SENHA_CONTA }); assert.equal(r.status, 200, JSON.stringify(r.data)); };
  return f;
}

async function cenario() {
  const agora = Date.parse('2026-12-20T15:00:00Z');
  const s = await startServer({}, { now: () => agora });
  await s.login();
  const rede = async (name, extra = {}) => (await s.req('POST', '/api/admin/networks', { name, displayName: name.toUpperCase(), password: SENHA, ...extra })).data;
  s.sup = await rede('suporte', { isSupport: true });
  s.a = await rede('loja-a');
  s.b = await rede('loja-b');
  s.c = await rede('loja-c');
  s.g = (await s.req('POST', '/api/admin/groups', { name: 'Cliente X', networks: [s.a.id, s.b.id] })).data;
  const db = s.parts.db;
  const peer = (src, srcNet, dst, dstNet, start, end) => db.prepare(`INSERT INTO peer_sessions (src_ip, src_name, src_network, dst_ip, dst_name, dst_network, started_at, ended_at)
    VALUES (?, ?, 'x', ?, ?, ?, ?, ?)`).run(`100.64.0.${src}`, `pc${src}`, `100.64.1.${dst}`, `caixa${dst}`, dstNet, start, end) && db.prepare('UPDATE peer_sessions SET src_network = ? WHERE id = (SELECT MAX(id) FROM peer_sessions)').run(srcNet);
  // PC 1 do suporte em loja-a: três pedaços (dois juntam, o terceiro é outro atendimento)
  peer(1, 'suporte', 1, 'loja-a', '2026-12-05 13:00:00', '2026-12-05 13:20:00');
  peer(1, 'suporte', 1, 'loja-a', '2026-12-05 13:23:00', '2026-12-05 13:40:00');
  peer(1, 'suporte', 1, 'loja-a', '2026-12-05 16:00:00', '2026-12-05 16:30:00');
  // começa no mês anterior: só conta a parte de dezembro (a partir de 03:00 UTC do dia 1, meia-noite em Brasília)
  peer(1, 'suporte', 2, 'loja-b', '2026-12-01 02:30:00', '2026-12-01 03:30:00');
  // loja para loja não é suporte
  peer(5, 'loja-c', 2, 'loja-b', '2026-12-06 10:00:00', '2026-12-06 12:00:00');
  // loja sem grupo
  peer(2, 'suporte', 3, 'loja-c', '2026-12-07 10:00:00', '2026-12-07 10:45:00');
  db.prepare(`INSERT INTO access_reasons (at, actor, kind, node_id, node_name, network, reason) VALUES ('2026-12-05 12:55:00', 'tec', 'rdp', '1', 'caixa1', 'loja-a', 'impressora fiscal travada')`).run();
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'tec2', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [s.a.id] });
  return s;
}

test('relatório do mês: junta pedaços, recorta o mês, motivo, cliente = grupo, lojas sem grupo e valor só para administrador', async () => {
  const s = await cenario();
  try {
    let r = await s.req('PUT', `/api/admin/groups/${s.g.id}/rate`, { rate: '120,00' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await s.req('GET', '/api/admin/support-hours?month=2026-12');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const x = r.data.clients.find((c) => c.id === s.g.id);
    const a = x.stores.find((st) => st.network === 'loja-a');
    assert.deepEqual(a.entries.map((e) => e.minutes), [40, 30]);
    assert.equal(a.entries[0].reason, 'impressora fiscal travada');
    assert.equal(a.entries[0].by, 'tec');
    assert.equal(a.entries[1].reason, '', 'o motivo não vale para o atendimento da tarde');
    const b = x.stores.find((st) => st.network === 'loja-b');
    assert.deepEqual(b.entries.map((e) => e.minutes), [30], 'só a parte de dezembro');
    assert.equal(x.minutes, 100);
    assert.equal(x.rateCents, 12000);
    assert.equal(x.valueCents, 20000);
    const c = r.data.clients.find((cl) => cl.id === null);
    assert.equal(c.name, 'LOJA-C');
    assert.equal(c.minutes, 45);
    assert.equal(r.data.clients.length, 2);

    // filtro por cliente
    r = await s.req('GET', `/api/admin/support-hours?month=2026-12&group=${s.g.id}`);
    assert.deepEqual(r.data.clients.map((cl) => cl.name), ['Cliente X']);

    // técnico vê as horas, sem valores; não muda o valor
    const tec = navegador(s.base); await tec.entrar('tec');
    r = await tec('GET', '/api/admin/support-hours?month=2026-12');
    assert.equal(r.status, 200);
    assert.equal(r.data.clients[0].rateCents, undefined);
    assert.equal(r.data.clients[0].valueCents, undefined);
    assert.equal((await tec('PUT', `/api/admin/groups/${s.g.id}/rate`, { rate: '1' })).status, 403);
    const csvTec = await tec('GET', '/api/admin/support-hours.csv?month=2026-12');
    assert.ok(!/R\$/.test(csvTec.data), 'planilha do técnico sem valores');

    // cliente não vê
    const cli = navegador(s.base); await cli.entrar('cli');
    assert.equal((await cli('GET', '/api/admin/support-hours?month=2026-12')).status, 403);

    // planilha do administrador
    const adm = await s.req('GET', '/api/admin/support-hours.csv?month=2026-12');
    assert.equal(adm.status, 200);
    assert.match(adm.data, /Cliente X;TOTAL;;100;1:40;;;R\$ 120,00\/h = R\$ 200,00/);
    assert.match(adm.data, /impressora fiscal travada/);
  } finally { s.close(); }
});

test('lançamento manual: validação, soma no total, quem apaga, e CSV sem fórmula', async () => {
  const s = await cenario();
  try {
    const tec = navegador(s.base); await tec.entrar('tec');
    const tec2 = navegador(s.base); await tec2.entrar('tec2');
    const bad = [
      { network: 'nao-existe', day: '2026-12-10', minutes: 30, description: 'visita' },
      { network: 'suporte', day: '2026-12-10', minutes: 30, description: 'visita' },
      { network: 'loja-a', day: '2026-02-31', minutes: 30, description: 'visita' },
      { network: 'loja-a', day: '2027-01-10', minutes: 30, description: 'visita' },
      { network: 'loja-a', day: '2026-12-10', minutes: 0, description: 'visita' },
      { network: 'loja-a', day: '2026-12-10', minutes: 1441, description: 'visita' },
      { network: 'loja-a', day: '2026-12-10', minutes: 30, description: 'x' },
    ];
    for (const b of bad) assert.ok([400, 404].includes((await tec('POST', '/api/admin/support-hours/entries', b)).status), JSON.stringify(b));
    let r = await tec('POST', '/api/admin/support-hours/entries', { network: 'loja-a', day: '2026-12-10', minutes: 90, description: '=HYPERLINK("x") visita' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const id = r.data.id;
    r = await s.req('GET', '/api/admin/support-hours?month=2026-12');
    const a = r.data.clients.find((c) => c.id === s.g.id).stores.find((st) => st.network === 'loja-a');
    assert.equal(a.minutes, 160);
    const man = a.entries.find((e) => e.kind === 'manual');
    assert.equal(man.by, 'tec');
    assert.equal(man.at.slice(0, 10), '2026-12-10');
    const csv = (await s.req('GET', '/api/admin/support-hours.csv?month=2026-12')).data;
    assert.match(csv, /'=HYPERLINK/, 'texto que começa com = não vira fórmula');
    // dezembro não mostra o lançamento em novembro
    r = await s.req('GET', '/api/admin/support-hours?month=2026-11');
    assert.ok(!r.data.clients.some((c) => c.stores.some((st) => st.entries.some((e) => e.kind === 'manual'))));

    assert.equal((await tec2('DELETE', `/api/admin/support-hours/entries/${id}`)).status, 403, 'outro técnico não apaga');
    assert.equal((await tec('DELETE', `/api/admin/support-hours/entries/${id}`)).status, 200);
    r = await tec('POST', '/api/admin/support-hours/entries', { network: 'loja-c', day: '2026-12-11', minutes: 15, description: 'telefone' });
    assert.equal((await s.req('DELETE', `/api/admin/support-hours/entries/${r.data.id}`)).status, 200, 'administrador apaga');
  } finally { s.close(); }
});

test('migração: banco com a tabela de grupos antiga ganha o valor por hora e os lançamentos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-hr-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE network_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.exec("INSERT INTO network_groups (name) VALUES ('Antigo')");
  old.close();
  const db = openDb(dir);
  assert.ok(db.prepare('PRAGMA table_info(network_groups)').all().some((c) => c.name === 'hourly_rate_cents'));
  assert.equal(db.prepare('SELECT hourly_rate_cents FROM network_groups').get().hourly_rate_cents, 0);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'support_entries'").get());
});
