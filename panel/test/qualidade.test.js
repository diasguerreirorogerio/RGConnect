// Qualidade da conexão por loja: o app 1.13 manda latência e relé junto com as métricas; o painel guarda e mostra com as quedas.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanNet, viaRelay, qualityReport } from '../src/conn-quality.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

test('cleanNet: só os campos conhecidos, dentro dos limites; sem "udp", nada', () => {
  assert.equal(cleanNet(null), null);
  assert.equal(cleanNet({ derpMs: 20 }), null);
  assert.deepEqual(cleanNet({ derpMs: 23, udp: true, hardNat: false, direct: 2, relay: 0, extra: 'x' }), { derpMs: 23, udp: true, hardNat: false, direct: 2, relay: 0 });
  assert.deepEqual(cleanNet({ derpMs: -1, udp: false, hardNat: 'sim', direct: 1.5, relay: 99999 }), { derpMs: null, udp: false, hardNat: false, direct: 0, relay: 0 });
  assert.equal(viaRelay({ udp: false, direct: 3, relay: 0 }), true, 'sem UDP: relé');
  assert.equal(viaRelay({ udp: true, direct: 0, relay: 2 }), true, 'nenhuma direta: relé');
  assert.equal(viaRelay({ udp: true, direct: 1, relay: 2 }), false);
  assert.equal(viaRelay({ udp: true, direct: 0, relay: 0 }), false, 'sem conexões ativas: não conta como relé');
});

async function cenario() {
  let agora = Date.parse('2026-12-20T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const gerencia = await entra('loja', 'gerencia');
  const vizinho = await entra('outra', 'vizinho');
  const metrica = (ip, net) => s.req('POST', '/api/app/metrics', { ip, metrics: { cpu: 5, mem: 40, uptime: 100, ...(net ? { net } : {}) } }, { admin: false });
  return { s, loja, outra, caixa, gerencia, vizinho, metrica };
}

test('pelas rotas: amostras a cada 10 minutos no máximo; latência típica e pior, relé e quedas por máquina', async () => {
  const { s, loja, caixa, gerencia, metrica } = await cenario();
  try {
    const lat = [20, 22, 25, 21, 300, 24];
    for (const [i, ms] of lat.entries()) {
      assert.equal((await metrica(caixa.ip, { derpMs: ms, udp: true, hardNat: false, direct: 1, relay: i === 4 ? 1 : 0 })).status, 200);
      await metrica(caixa.ip, { derpMs: 999, udp: true, direct: 1, relay: 0 });   // logo em seguida: ignorada (menos de 10 min)
      s.avancar(15 * MIN);
    }
    // gerência sem UDP: tudo pelo relé
    await metrica(gerencia.ip, { derpMs: 40, udp: false, hardNat: true, direct: 0, relay: 1 });
    // métrica sem "net" (app antigo ou volta sem netcheck) não grava amostra
    s.avancar(15 * MIN);
    await metrica(gerencia.ip, null);
    // IP de fora da VPN: ignorado
    await metrica('100.64.99.99', { derpMs: 10, udp: true });

    const r = (await s.req('GET', `/api/admin/networks/${loja.id}/quality?days=1`)).data;
    assert.equal(r.days, 1);
    const c = r.machines.find((m) => m.name === 'caixa');
    assert.equal(c.count, 6, 'as repetidas em menos de 10 minutos não contam');
    assert.deepEqual(c.samples.map((p) => p.ms), lat);
    assert.equal(c.medianMs, 24);
    assert.equal(c.p95Ms, 300);
    assert.equal(c.relayPct, 0, 'uma conexão pelo relé com outra direta ainda é direta');
    assert.equal(c.udp, true);
    const g = r.machines.find((m) => m.name === 'gerencia');
    assert.equal(g.count, 1);
    assert.equal(g.relayPct, 100);
    assert.equal(g.udp, false);
    assert.equal(g.hardNat, true);
    assert.equal(r.machines.length, 2, 'só as máquinas da loja');

    assert.equal((await s.req('GET', `/api/admin/networks/${loja.id}/quality?days=999`)).data.days, 7, 'período estranho vira 7 dias');
    assert.equal((await s.req('GET', '/api/admin/networks/999/quality')).status, 404);
  } finally { await s.close(); }
});

test('quedas e tempo offline vêm do registro do painel; amostras antigas saem do período', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-q-'));
  const db = openDb(dir);
  const t = Date.parse('2026-12-20T12:00:00Z');
  const sql = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const ins = db.prepare('INSERT INTO node_sessions (node_id, node_name, network, ip, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('1', 'caixa', 'loja', '100.64.0.1', sql(t - 3 * 86400e3), sql(t - 2 * 86400e3));        // caiu
  ins.run('1', 'caixa', 'loja', '100.64.0.1', sql(t - 2 * 86400e3 + 3600e3), null);                // voltou 1 h depois
  db.prepare('INSERT INTO conn_samples (ip, at, derp_ms, udp) VALUES (?, ?, ?, 1)').run('100.64.0.1', sql(t - 10 * 86400e3), 50);
  db.prepare('INSERT INTO conn_samples (ip, at, derp_ms, udp) VALUES (?, ?, ?, 1)').run('100.64.0.1', sql(t - 3600e3), 30);
  const nodes = [{ id: 1, name: 'caixa', user: { name: 'loja' }, ipAddresses: ['100.64.0.1'], online: true, createdAt: new Date(t - 30 * 86400e3).toISOString() }];
  const r = qualityReport(db, { network: { id: 1, name: 'loja', displayName: 'Loja' }, nodes, days: 7, nowMs: t });
  const m = r.machines[0];
  assert.equal(m.drops, 1);
  assert.equal(m.offlineMs, 3600e3, 'a hora fora entre as duas sessões (o registro começa 3 dias antes)');
  assert.equal(m.count, 1, 'a amostra de 10 dias atrás fica fora dos 7 dias');
  assert.equal(m.avgMs, 30);
  db.close();
});

test('cliente vê a qualidade das próprias redes; de outra rede, não', async () => {
  const { s, loja, outra } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'cli', password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const get = (u) => fetch(s.base + u, { headers: { Cookie: cookie } });
    assert.equal((await get(`/api/admin/networks/${loja.id}/quality`)).status, 200);
    assert.equal((await get(`/api/admin/networks/${outra.id}/quality`)).status, 404);
  } finally { await s.close(); }
});

test('banco antigo ganha a tabela das amostras', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-q-old-'));
  const a = openDb(dir);
  a.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  a.exec('DROP TABLE conn_samples');
  a.close();
  const db = openDb(dir);
  assert.deepEqual(db.prepare('PRAGMA table_info(conn_samples)').all().map((c) => c.name), ['ip', 'at', 'derp_ms', 'udp', 'hard_nat', 'direct_peers', 'relay_peers']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM networks').get().n, 1);
  db.close();
});

test('tela: botão Conexão e o diálogo com o gráfico', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  assert.match(html, /id="btnQuality"/);
  assert.match(html, /id="dlgQuality"/);
  const js = fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8');
  assert.match(js, /\/quality\?days=/);
  assert.match(js, /class="q-spark"/);
});
