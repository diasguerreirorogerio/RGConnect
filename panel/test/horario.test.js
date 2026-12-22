// Horário de acesso por rede: fora do horário ninguém de fora alcança a loja (nem o suporte, nem redes ligadas, nem a rede local
// dela); a política é refeita a cada minuto quando muda; só administrador marca; exceção de 1 a 24 horas com registro e aviso.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { buildPolicy } from '../src/policy.js';
import { normalizeSchedule, parseSchedule, withinSchedule, localParts, describeSchedule, accessState } from '../src/schedule.js';
import { EXIT_ROUTES } from '../src/exit-nodes.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const H = 3600e3;
const SEXTA_9H = Date.parse('2026-12-18T12:00:00Z');   // sexta, 09:00 em Brasília
const SABADO_9H = Date.parse('2026-12-19T12:00:00Z');  // sábado, 09:00 em Brasília
const COMERCIAL = { days: [1, 2, 3, 4, 5], start: '08:00', end: '18:00' };

test('horário: validação, Brasília, dias, madrugada e dia inteiro', () => {
  assert.equal(normalizeSchedule(null), '');
  assert.equal(normalizeSchedule({ days: [5, 1, 1, 3], start: '8:00'.padStart(5, '0'), end: '18:00' }), '{"days":[1,3,5],"start":"08:00","end":"18:00"}');
  assert.throws(() => normalizeSchedule({ days: [], start: '08:00', end: '18:00' }), /pelo menos um dia/);
  assert.throws(() => normalizeSchedule({ days: [7], start: '08:00', end: '18:00' }), /Dia da semana/);
  assert.throws(() => normalizeSchedule({ days: [1], start: '25:00', end: '18:00' }), /08:00/);
  assert.throws(() => normalizeSchedule('seg a sex'), /inválido/);
  assert.equal(parseSchedule('{lixo'), null, 'texto estragado não tranca ninguém');
  assert.deepEqual(localParts(SEXTA_9H), { day: 5, minutes: 9 * 60 });
  const s = JSON.parse(normalizeSchedule(COMERCIAL));
  assert.equal(withinSchedule(s, SEXTA_9H), true);
  assert.equal(withinSchedule(s, SABADO_9H), false);
  assert.equal(withinSchedule(s, Date.parse('2026-12-18T21:00:00Z')), false, 'sexta 18:00: já fechou');
  assert.equal(withinSchedule(s, Date.parse('2026-12-18T20:59:00Z')), true, 'sexta 17:59: aberta');
  assert.equal(withinSchedule(s, Date.parse('2026-12-18T10:59:00Z')), false, 'sexta 07:59: ainda fechada');
  // madrugada: 22:00 às 06:00, só na sexta (vale até sábado 06:00)
  const noite = JSON.parse(normalizeSchedule({ days: [5], start: '22:00', end: '06:00' }));
  assert.equal(withinSchedule(noite, Date.parse('2026-12-19T01:30:00Z')), true, 'sexta 22:30');
  assert.equal(withinSchedule(noite, Date.parse('2026-12-19T08:30:00Z')), true, 'sábado 05:30, ainda da sexta');
  assert.equal(withinSchedule(noite, Date.parse('2026-12-19T09:30:00Z')), false, 'sábado 06:30');
  assert.equal(withinSchedule(noite, Date.parse('2026-12-20T01:30:00Z')), false, 'sábado 22:30: sábado não está marcado');
  const diaTodo = JSON.parse(normalizeSchedule({ days: [6], start: '00:00', end: '00:00' }));
  assert.equal(withinSchedule(diaTodo, SABADO_9H), true);
  assert.equal(withinSchedule(diaTodo, SEXTA_9H), false);
  assert.equal(describeSchedule(s), 'seg a sex, 08:00 às 18:00');
  assert.equal(describeSchedule(diaTodo), 'sáb, o dia inteiro');
  // rede de suporte nunca fica fechada; exceção vale só até o fim
  assert.equal(accessState({ is_support: 1, access_schedule: normalizeSchedule(COMERCIAL) }, SABADO_9H).open, true);
  const loja = { is_support: 0, access_schedule: normalizeSchedule(COMERCIAL) };
  assert.deepEqual(accessState(loja, SABADO_9H, SABADO_9H + H), { restricted: true, open: true, override: true });
  assert.equal(accessState(loja, SABADO_9H, SABADO_9H - 1).open, false);
});

test('política: loja fechada some do destino do suporte e das ligações, sem mexer dentro da loja', () => {
  const redes = [
    { id: 1, name: 'loja', is_support: 0 }, { id: 2, name: 'outra', is_support: 0 }, { id: 3, name: 'suporte', is_support: 1 },
  ];
  const rotas = { loja: ['192.168.1.0/24'], outra: ['10.0.0.0/24'] };
  const links = [{ from: 'outra', to: 'loja' }, { from: 'loja', to: 'outra' }];
  const aberta = buildPolicy(redes, rotas, links).grants;
  assert.deepEqual(aberta.filter((g) => g.src[0] === 'suporte@')[1].dst, ['*'], 'sem loja fechada: tudo igual a antes');
  const g = buildPolicy(redes, rotas, links, ['loja']).grants;
  assert.deepEqual(g.filter((x) => x.src[0] === 'suporte@')[1].dst, ['outra@', '10.0.0.0/24', 'suporte@', 'autogroup:internet']);
  assert.deepEqual(g.find((x) => x.src[0] === 'loja@').dst, ['loja@', '192.168.1.0/24'], 'dentro da loja continua igual');
  assert.ok(!g.some((x) => x.src[0] === 'outra@' && x.dst.includes('loja@')), 'a rede ligada não alcança a loja fechada');
  assert.ok(g.some((x) => x.src[0] === 'loja@' && x.dst.includes('outra@')), 'a loja continua iniciando para a rede ligada');
  assert.ok(!JSON.stringify(g.filter((x) => x.src[0] !== 'loja@')).includes('192.168.1.0/24'), 'a rede local da loja fica de fora');
  assert.deepEqual(buildPolicy(redes, rotas, links, ['suporte', 'nao-existe']).grants, aberta, 'suporte e redes desconhecidas não fecham');
});

async function cenario(inicio = SABADO_9H) {
  let agora = inicio;
  const s = await startServer({}, { now: () => agora });
  s.ir = (ms) => { agora = ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja Centro', password: SENHA })).data;
  const sup = (await s.req('POST', '/api/admin/networks', { name: 'suporte', password: SENHA, isSupport: true })).data;
  s.politica = async () => JSON.parse(await s.hs.getPolicy()).grants;
  // a primeira regra do suporte é a da própria rede; a segunda é a que alcança as outras
  s.dstSuporte = async () => (await s.politica()).filter((g) => g.src[0] === 'suporte@')[1].dst;
  return { s, loja, sup };
}

test('marcar horário fecha a loja na hora; o minuto seguinte reabre quando o horário começa; tudo registrado', async () => {
  const { s, loja } = await cenario();
  try {
    assert.deepEqual(await s.dstSuporte(), ['*']);
    const r = await s.req('PATCH', `/api/admin/networks/${loja.id}`, { schedule: COMERCIAL });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.schedule, COMERCIAL);
    assert.equal(r.data.scheduleText, 'seg a sex, 08:00 às 18:00');
    assert.equal(r.data.accessOpen, false);
    assert.ok(!(await s.dstSuporte()).includes('loja@'), 'sábado: o suporte não alcança a loja');
    const lista = (await s.req('GET', '/api/admin/networks')).data;
    assert.equal(lista.find((n) => n.id === loja.id).accessOpen, false);
    // nada mudou: o minuto seguinte não reenvia a política
    let envios = 0;
    const set = s.hs.setPolicy;
    s.hs.setPolicy = async (p) => { envios++; return set(p); };
    assert.deepEqual(await s.parts.sweepSchedule(), []);
    assert.equal(envios, 0);
    // segunda 08:00: reabre
    s.ir(Date.parse('2026-12-21T11:00:00Z'));
    const ch = await s.parts.sweepSchedule();
    assert.deepEqual(ch, [{ name: 'loja', display: 'Loja Centro', closed: false }]);
    assert.equal(envios, 1);
    assert.deepEqual(await s.dstSuporte(), ['*']);
    // segunda 18:00: fecha de novo
    s.ir(Date.parse('2026-12-21T21:00:00Z'));
    assert.deepEqual((await s.parts.sweepSchedule()).map((c) => c.closed), [true]);
    assert.ok(!(await s.dstSuporte()).includes('loja@'));
    const acoes = s.parts.db.prepare("SELECT action, actor FROM audit_log WHERE action LIKE 'network_%' ORDER BY id").all().map((x) => ({ ...x }));
    assert.deepEqual(acoes.slice(-3), [
      { action: 'network_update', actor: 'admin' }, { action: 'network_opened', actor: 'sistema' }, { action: 'network_closed', actor: 'sistema' }]);
    // tirar o horário libera
    const sem = await s.req('PATCH', `/api/admin/networks/${loja.id}`, { schedule: null });
    assert.equal(sem.data.schedule, null);
    assert.equal(sem.data.accessOpen, true);
    assert.deepEqual(await s.dstSuporte(), ['*']);
  } finally { s.close(); }
});

test('exceção: administrador abre por algumas horas, com registro e aviso; acaba sozinha ou antes', async () => {
  const { s, loja } = await cenario();
  try {
    await s.req('PATCH', `/api/admin/networks/${loja.id}`, { schedule: COMERCIAL });
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/open`, { hours: 25 })).status, 400);
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/open`, { hours: 0 })).status, 400);
    const r = await s.req('POST', `/api/admin/networks/${loja.id}/open`, { hours: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.openUntil, '2026-12-19T14:00:00Z');
    assert.equal(r.data.accessOpen, true);
    assert.deepEqual(await s.dstSuporte(), ['*']);
    const aud = s.parts.db.prepare("SELECT actor, detail FROM audit_log WHERE action = 'network_open_override'").get();
    assert.equal(aud.actor, 'admin');
    assert.equal(JSON.parse(aud.detail).hours, 2);
    assert.equal(s.avisos.at(-1).kind, 'horario_acesso');
    assert.match(s.avisos.at(-1).html, /<b>admin<\/b> abriu a loja <b>Loja Centro<\/b> fora do horário de acesso até 19\/12,? 11:00 \(Brasília\)/);
    // passou do fim: o minuto seguinte fecha
    s.ir(SABADO_9H + 2 * H + 60e3);
    assert.deepEqual((await s.parts.sweepSchedule()).map((c) => c.closed), [true]);
    assert.ok(!(await s.dstSuporte()).includes('loja@'));
    assert.equal(s.parts.db.prepare('SELECT open_until FROM networks WHERE id = ?').get(loja.id).open_until, '');
    // encerrar antes
    await s.req('POST', `/api/admin/networks/${loja.id}/open`, { hours: 4 });
    const fim = await s.req('DELETE', `/api/admin/networks/${loja.id}/open`);
    assert.equal(fim.status, 200);
    assert.equal(fim.data.accessOpen, false);
    assert.ok(!(await s.dstSuporte()).includes('loja@'));
    assert.match(s.avisos.at(-1).html, /encerrou o acesso fora do horário/);
    assert.equal((await s.req('DELETE', `/api/admin/networks/${loja.id}/open`)).status, 404);
  } finally { s.close(); }
});

test('só administrador marca e abre; rede de suporte não tem horário; nome com HTML vai escapado no aviso', async () => {
  const { s, loja, sup } = await cenario();
  try {
    assert.equal((await s.req('PATCH', `/api/admin/networks/${sup.id}`, { schedule: COMERCIAL })).status, 400);
    assert.equal((await s.req('PATCH', `/api/admin/networks/${loja.id}`, { schedule: { days: [], start: '08:00', end: '18:00' } })).status, 400);
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/open`, {})).status, 400, 'sem horário não há o que abrir');
    await s.req('PATCH', `/api/admin/networks/${loja.id}`, { schedule: COMERCIAL, displayName: '<i>Loja</i>' });
    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    for (const u of ['tec', 'cli']) {
      const outro = await startServerLike(s, u);
      assert.equal((await outro('PATCH', `/api/admin/networks/${loja.id}`, { schedule: null })).status, 403, u);
      assert.equal((await outro('POST', `/api/admin/networks/${loja.id}/open`, { hours: 1 })).status, 403, u);
      assert.equal((await outro('DELETE', `/api/admin/networks/${loja.id}/open`)).status, 403, u);
    }
    assert.ok(!(await s.dstSuporte()).includes('loja@'), 'continua fechada');
    // o aviso da exceção leva o nome escapado
    await s.req('POST', `/api/admin/networks/${loja.id}/open`, { hours: 1 });
    assert.match(s.avisos.at(-1).html, /&lt;i&gt;Loja&lt;\/i&gt;/);
  } finally { s.close(); }
});

async function startServerLike(s, username) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(s.base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status };
  };
  const l = await f('POST', '/api/auth/login', { username, password: SENHA_CONTA });
  assert.equal(l.status, 200);
  return f;
}

test('saída pela internet da loja: não liga fora do horário e para quando a loja fecha', async () => {
  const { s, loja } = await cenario(SEXTA_9H);
  try {
    const r = await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa' }, { admin: false });
    const caixa = s.hs._registerWithKey(r.data.authKey, 'caixa');
    await s.req('PATCH', `/api/admin/networks/${loja.id}`, { schedule: COMERCIAL });
    assert.equal((await s.req('POST', `/api/admin/members/${caixa.id}/exit`, { hours: 24 })).status, 200);
    // sexta 18:00: a loja fecha e a saída para no mesmo minuto
    s.ir(Date.parse('2026-12-18T21:00:00Z'));
    await s.parts.sweepSchedule();
    const ended = await s.parts.sweepExit();
    assert.deepEqual(ended.map((e) => e.reason), ['fora_do_horario']);
    const node = (await s.hs.listNodes()).find((n) => String(n.id) === String(caixa.id));
    assert.ok(!EXIT_ROUTES.some((x) => (node.approvedRoutes || []).includes(x)));
    assert.match(s.avisos.at(-1).html, /saiu do horário de acesso/);
    const fora = await s.req('POST', `/api/admin/members/${caixa.id}/exit`, { hours: 1 });
    assert.equal(fora.status, 409);
    assert.match(fora.data.error, /fora do horário/);
  } finally { s.close(); }
});

test('migração: banco antigo ganha as colunas do horário sem perder as redes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-hor-'));
  openDb(dir).close();
  const antigo = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  antigo.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  antigo.exec('ALTER TABLE networks DROP COLUMN access_schedule');
  antigo.exec('ALTER TABLE networks DROP COLUMN open_until');
  antigo.close();
  const db = openDb(dir);
  const n = db.prepare('SELECT name, access_schedule, open_until FROM networks').get();
  assert.deepEqual({ ...n }, { name: 'loja', access_schedule: '', open_until: '' });
  db.close();
});

test('tela: horário escapado, botões só para administrador e sem JavaScript inline', () => {
  const pub = (...p) => fs.readFileSync(path.join(import.meta.dirname, '..', 'public', ...p), 'utf8');
  const js = pub('static', 'admin.js');
  const html = pub('admin.html');
  assert.match(js, /horário: \$\{esc\(current\.scheduleText\)\}/);
  assert.match(js, /admin-only" data-sched-open/);
  assert.match(js, /admin-only" data-sched-close/);
  const bloco = html.slice(html.indexOf('id="nfSchedBox"'), html.indexOf('id="netFormError"'));
  assert.ok(bloco.includes('nfSchedStart') && bloco.includes('nfSchedEnd'));
  assert.doesNotMatch(bloco, /\son[a-z]+=|<script/i);
});
