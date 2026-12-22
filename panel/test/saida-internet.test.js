// Navegar pela internet de uma loja (exit node): só administrador libera, por algumas horas, só em máquina de loja;
// desliga sozinho; o app da máquina fica sabendo; nenhuma loja ganha a internet de outra na política.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { buildPolicy, routesFromNodes } from '../src/policy.js';
import { EXIT_ROUTES } from '../src/exit-nodes.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const H = 3600e3;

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
  let agora = Date.parse('2026-12-18T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.agora = () => agora;
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja Centro', password: SENHA })).data;
  const sup = (await s.req('POST', '/api/admin/networks', { name: 'suporte', password: SENHA, isSupport: true, requireApproval: false })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const tecnico = await entra('suporte', 'tecnico');
  return { s, loja, sup, caixa, tecnico };
}

const no = async (s, id) => (await s.hs.listNodes()).find((n) => String(n.id) === String(id));
const temSaida = (node) => EXIT_ROUTES.every((x) => (node.approvedRoutes || []).includes(x));

test('administrador libera por 4 horas (padrão): aprova a saída no servidor, mostra na lista, registra e avisa', async () => {
  const { s, loja, caixa } = await cenario();
  try {
    const r = await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, {});
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.until, '2026-12-18T16:00:00Z');
    assert.ok(temSaida(await no(s, caixa.node.id)));
    const membros = (await s.req('GET', `/api/admin/networks/${loja.id}/members`)).data;
    const m = membros.find((x) => String(x.id) === String(caixa.node.id));
    assert.equal(m.exitUntil, '2026-12-18T16:00:00Z');
    assert.equal(m.exitBy, 'admin');
    const aud = s.parts.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'exit_node_on'").all();
    assert.equal(aud.length, 1);
    assert.equal(aud[0].actor, 'admin');
    assert.equal(JSON.parse(aud[0].detail).hours, 4);
    assert.equal(s.avisos.length, 1);
    assert.equal(s.avisos[0].kind, 'saida_internet');
    assert.match(s.avisos[0].html, /admin liberou/);
    assert.match(s.avisos[0].html, /<b>caixa<\/b>/);
    assert.match(s.avisos[0].html, /até 18\/12,? 13:00 \(Brasília\)/);
    // de novo: muda o fim, sem duplicar
    const r2 = await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 24 });
    assert.equal(r2.data.until, '2026-12-19T12:00:00Z');
    assert.equal(r2.data.extended, true);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS c FROM exit_nodes').get().c, 1);
    assert.match(s.avisos[1].html, /mudou o fim/);
  } finally { s.close(); }
});

test('limites: de 1 a 24 horas, nunca numa máquina da rede de suporte, máquina que não existe', async () => {
  const { s, caixa, tecnico } = await cenario();
  try {
    for (const hours of [0, 25, 2.5, 'x', -1]) {
      const r = await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours });
      assert.equal(r.status, 400, `hours=${hours}`);
    }
    const sup = await s.req('POST', `/api/admin/members/${tecnico.node.id}/exit`, { hours: 1 });
    assert.equal(sup.status, 400);
    assert.match(sup.data.error, /lojas/);
    assert.equal(temSaida(await no(s, tecnico.node.id)), false);
    assert.equal((await s.req('POST', '/api/admin/members/99999/exit', {})).status, 404);
    assert.equal((await s.req('DELETE', `/api/admin/members/${caixa.node.id}/exit`)).status, 404, 'desligar o que não está ligado');
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS c FROM exit_nodes').get().c, 0);
    assert.equal(s.avisos.length, 0);
  } finally { s.close(); }
});

test('só administrador: técnico e conta cliente não liberam nem desligam, e o cliente nem vê', async () => {
  const { s, loja, caixa } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const t = navegador(s.base); await t.entrar('tec', SENHA_CONTA);
    assert.equal((await t('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 1 })).status, 403);
    const c = navegador(s.base); await c.entrar('cli', SENHA_CONTA);
    assert.equal((await c('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 1 })).status, 403);
    assert.equal(temSaida(await no(s, caixa.node.id)), false);
    await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 2 });
    assert.equal((await t('DELETE', `/api/admin/members/${caixa.node.id}/exit`)).status, 403);
    assert.equal((await c('DELETE', `/api/admin/members/${caixa.node.id}/exit`)).status, 403);
    assert.ok(temSaida(await no(s, caixa.node.id)));
    const visto = (await c('GET', `/api/admin/networks/${loja.id}/members`)).data;
    assert.ok(!('exitUntil' in visto[0]), 'o cliente não vê a liberação');
    // sem o cabeçalho contra CSRF, nada acontece
    const semCsrf = await fetch(`${s.base}/api/admin/members/${caixa.node.id}/exit`, { method: 'DELETE' });
    assert.ok([401, 403].includes(semCsrf.status));
  } finally { s.close(); }
});

test('desligar agora tira só a saída (a sub-rede aprovada continua), registra e avisa', async () => {
  const { s, caixa } = await cenario();
  try {
    s.hs._advertise(caixa.node.id, ['192.168.10.0/24']);
    await s.hs.setApprovedRoutes(caixa.node.id, ['192.168.10.0/24']);
    await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 1 });
    assert.deepEqual((await no(s, caixa.node.id)).approvedRoutes.slice().sort(), ['0.0.0.0/0', '192.168.10.0/24', '::/0']);
    const r = await s.req('DELETE', `/api/admin/members/${caixa.node.id}/exit`);
    assert.equal(r.status, 200);
    assert.deepEqual((await no(s, caixa.node.id)).approvedRoutes, ['192.168.10.0/24']);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS c FROM exit_nodes').get().c, 0);
    assert.equal(s.parts.db.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'exit_node_off'").get().c, 1);
    assert.match(s.avisos.at(-1).html, /admin desligou/);
  } finally { s.close(); }
});

test('desliga sozinho quando o tempo acaba: tira a aprovação, registra como sistema e avisa', async () => {
  const { s, caixa } = await cenario();
  try {
    await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 2 });
    s.avancar(2 * H - 60e3);
    assert.deepEqual(await s.parts.sweepExit(), [], 'ainda falta um minuto');
    assert.ok(temSaida(await no(s, caixa.node.id)));
    s.avancar(60e3);
    const fim = await s.parts.sweepExit();
    assert.equal(fim.length, 1);
    assert.equal(fim[0].reason, 'expirou');
    assert.equal(temSaida(await no(s, caixa.node.id)), false);
    const aud = s.parts.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'exit_node_off'").get();
    assert.equal(aud.actor, 'sistema');
    assert.match(s.avisos.at(-1).html, /Acabou o tempo/);
    assert.deepEqual(await s.parts.sweepExit(), [], 'não repete');
  } finally { s.close(); }
});

test('máquina removida: a liberação some sem aviso; falha no servidor não deixa registro', async () => {
  const { s, caixa } = await cenario();
  try {
    await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 2 });
    await s.req('DELETE', `/api/admin/members/${caixa.node.id}`);
    const avisos = s.avisos.length;
    const fim = await s.parts.sweepExit();
    assert.equal(fim[0].reason, 'removida');
    assert.equal(s.avisos.length, avisos);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS c FROM exit_nodes').get().c, 0);
  } finally { s.close(); }
  const b = await cenario();
  try {
    b.s.hs.setApprovedRoutes = async () => { throw new Error('Headscale fora do ar'); };
    const r = await b.s.req('POST', `/api/admin/members/${b.caixa.node.id}/exit`, { hours: 2 });
    assert.ok(r.status >= 500);
    assert.equal(b.s.parts.db.prepare('SELECT COUNT(*) AS c FROM exit_nodes').get().c, 0, 'não ficou registrado como ligado');
    assert.equal(b.s.avisos.length, 0);
  } finally { b.s.close(); }
});

test('o app da máquina fica sabendo até quando está liberado; outras máquinas não', async () => {
  const { s, caixa, tecnico } = await cenario();
  try {
    const pergunta = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data;
    assert.equal((await pergunta(caixa.ip)).exitUntil, null);
    await s.req('POST', `/api/admin/members/${caixa.node.id}/exit`, { hours: 3 });
    assert.equal((await pergunta(caixa.ip)).exitUntil, '2026-12-18T15:00:00Z');
    assert.equal((await pergunta(tecnico.ip)).exitUntil, null);
    assert.equal((await pergunta('nao-e-ip')).exitUntil, null);
    assert.ok(Array.isArray((await pergunta(caixa.ip)).wake), 'o resto da resposta continua igual');
    s.avancar(3 * H);
    assert.equal((await pergunta(caixa.ip)).exitUntil, null, 'vencido não aparece nem antes da limpeza');
  } finally { s.close(); }
});

test('política: com a saída aprovada numa loja, nenhuma loja ganha internet nem a saída; o suporte continua com tudo', () => {
  const nets = [
    { id: 1, name: 'loja', is_support: 0 },
    { id: 2, name: 'outra', is_support: 0 },
    { id: 3, name: 'suporte', is_support: 1 },
  ];
  const nodes = [
    { user: { name: 'loja' }, approvedRoutes: ['0.0.0.0/0', '::/0', '192.168.10.0/24'] },
    { user: { name: 'outra' }, approvedRoutes: [] },
  ];
  const p = buildPolicy(nets, routesFromNodes(nodes), [{ from: 'outra', to: 'loja' }]);
  for (const g of p.grants) {
    if (g.src.includes('suporte@')) continue;
    for (const d of g.dst) {
      assert.ok(!EXIT_ROUTES.includes(d), `loja não recebe a rota de saída: ${JSON.stringify(g)}`);
      assert.ok(d !== '*' && d !== 'autogroup:internet', `loja não recebe internet: ${JSON.stringify(g)}`);
    }
  }
  assert.ok(p.grants.some((g) => g.src.includes('suporte@') && g.dst.includes('*')));
});

test('banco antigo (sem a tabela de saídas) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-exit-'));
  const db1 = openDb(dir);
  db1.prepare("INSERT INTO audit_log (actor, action, detail, ip) VALUES ('x', 'teste', '{}', '')").run();
  db1.exec('DROP TABLE exit_nodes');
  db1.close();
  const db2 = openDb(dir);
  assert.ok(db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'exit_nodes'").get());
  assert.equal(db2.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'teste'").get().c, 1, 'o que já existia continua');
  db2.close();
});

test('página: botão só para administrador e fora da rede de suporte, nomes escapados, sem JavaScript embutido', () => {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const html = fs.readFileSync(path.join(here, '../public/admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(here, '../public/static/admin.js'), 'utf8');
  assert.match(html, /id="dlgExit"/);
  assert.match(html, /sai com o endereço da loja/);
  assert.ok(!/<script>[^<]/.test(html));
  assert.match(js, /b\('admin', `data-exit="\$\{esc\(m\.id\)\}" \$\{id\}`/);
  assert.match(js, /const id = `data-name="\$\{esc\(m\.name\)\}"`/, 'nome da máquina escapado');
  assert.match(js, /current\.isSupport \? '' : m\.exitUntil/);
  assert.match(js, /\$\{esc\(fmtDate\(m\.exitUntil\)\)\}/);
});
