// CPU, memória e tempo ligado: o app informa, o painel guarda e mostra enquanto é recente. Autodeclarado: só exibição.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanMetrics, createMetrics, METRICS_FRESH_MS } from '../src/metrics.js';

const SENHA = 'senha-da-rede-1';

test('cleanMetrics: só os três números, inteiros e dentro dos limites', () => {
  assert.deepEqual(cleanMetrics({ cpu: 12, mem: 48, uptime: 3600, senha: 'x' }), { cpu: 12, mem: 48, uptimeS: 3600 });
  assert.deepEqual(cleanMetrics({ cpu: 101, mem: -1, uptime: 7200 }), { cpu: null, mem: null, uptimeS: 7200 });
  assert.deepEqual(cleanMetrics({ cpu: '30', mem: 12.5, uptime: 'muito' }), { cpu: 30, mem: null, uptimeS: null });
  assert.equal(cleanMetrics({ cpu: true, mem: [50], uptime: 1e12 }), null, 'nada aproveitável');
  for (const x of [null, undefined, 'x', [], 5]) assert.equal(cleanMetrics(x), null, String(x));
});

async function cenario() {
  const s = await startServer();
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
  const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
  const node = s.hs._registerWithKey(j.authKey, 'caixa01');
  const ip = node.ipAddresses.find((x) => x.includes('.'));
  const app = (body) => s.req('POST', '/api/app/metrics', body, { admin: false });
  const membro = async () => (await s.req('GET', `/api/admin/networks/${net.id}/members`)).data.find((m) => m.name === 'caixa01');
  return { s, ip, app, membro };
}

test('pela rota do app: aparece na lista de máquinas; IP desconhecido e lixo respondem igual e não gravam', async () => {
  const { s, ip, app, membro } = await cenario();
  try {
    assert.equal((await membro()).metrics, null, 'antes de o app informar');
    assert.deepEqual((await app({ ip, metrics: { cpu: 35, mem: 71, uptime: 90000 } })).data, { ok: true });
    const m = (await membro()).metrics;
    assert.equal(m.cpu, 35);
    assert.equal(m.mem, 71);
    assert.equal(m.uptimeS, 90000);
    assert.ok(m.reportedAt);

    for (const body of [{ ip: '100.64.9.9', metrics: { cpu: 1 } }, { ip, metrics: 'lixo' }, { ip: 'x', metrics: { cpu: 1 } }, {}]) {
      const r = await app(body);
      assert.equal(r.status, 200);
      assert.deepEqual(r.data, { ok: true }, 'mesma resposta: não revela quais IPs existem');
    }
    assert.equal((await membro()).metrics.cpu, 35, 'lixo não apaga o que havia');
    assert.equal(s.parts.db.prepare("SELECT COUNT(*) AS n FROM app_metrics WHERE ip = '100.64.9.9'").get().n, 0);
  } finally { s.close(); }
});

test('número velho (mais de 15 minutos) some da tela', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-met-'));
  const db = openDb(dir);
  let agora = Date.parse('2026-12-17T12:00:00Z');
  const hs = { listNodes: async () => [{ ipAddresses: ['100.64.0.5'] }] };
  const met = createMetrics({ db, hs, now: () => agora });
  assert.equal(await met.record('100.64.0.5', { cpu: 5, mem: 40, uptime: 10 }), true);
  assert.equal(await met.record('100.64.0.6', { cpu: 5 }), false, 'IP que não é de uma máquina');
  assert.equal(met.forIp('100.64.0.5').cpu, 5);
  agora += METRICS_FRESH_MS - 60e3;
  assert.ok(met.forIp('100.64.0.5'), 'ainda recente');
  agora += 2 * 60e3;
  assert.equal(met.forIp('100.64.0.5'), null, 'velho: não mostra');
});

test('banco antigo: a migração cria a tabela das métricas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-met-old-'));
  const velho = new DatabaseSync(path.join(dir, 'panel.db'));
  velho.exec('CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL)');
  velho.close();
  const db = openDb(dir);
  assert.deepEqual(db.prepare('PRAGMA table_info(app_metrics)').all().map((c) => c.name), ['ip', 'cpu', 'mem', 'uptime_s', 'reported_at']);
});

test('selo na tela: números, tempo ligado em palavras e destaque quando passa do normal', () => {
  // só o mínimo de navegador que o common.js usa ao carregar
  const ctx = {
    Date, Number, Math, String, Array,
    document: { addEventListener() {}, documentElement: {}, querySelectorAll: () => [] },
    MutationObserver: class { observe() {} },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  const comum = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'static', 'common.js');
  vm.runInContext(fs.readFileSync(comum, 'utf8'), ctx);
  const agora = new Date().toISOString();
  const normal = ctx.metricsBadge({ cpu: 12, mem: 48, uptimeS: 3 * 86400 + 5, reportedAt: agora });
  assert.match(normal, /CPU 12% · memória 48% · ligada há 3 dias/);
  assert.doesNotMatch(normal, /warn|⚠/);
  assert.match(ctx.metricsBadge({ cpu: 95, mem: 10, uptimeS: 100, reportedAt: agora }), /badge warn.*⚠ CPU 95%.*ligada há menos de 1 h/);
  assert.match(ctx.metricsBadge({ cpu: 5, mem: 92, uptimeS: 7200, reportedAt: agora }), /badge warn.*memória 92%.*ligada há 2 h/);
  const velha = ctx.metricsBadge({ cpu: 5, mem: 20, uptimeS: 40 * 86400, reportedAt: agora });
  assert.match(velha, /badge warn.*ligada há 40 dias/);
  assert.match(velha, /reiniciar costuma resolver/);
  assert.match(ctx.metricsBadge({ cpu: null, mem: 30, uptimeS: 86400, reportedAt: agora }), />memória 30% · ligada há 1 dia</);
  assert.equal(ctx.metricsBadge(null), '');
  assert.equal(ctx.metricsBadge({ cpu: null, mem: null, uptimeS: null }), '');
});
