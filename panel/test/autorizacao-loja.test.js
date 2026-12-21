// Autorização da loja antes do acesso: com a opção ligada na rede, o .rdp e a tela pelo navegador só saem depois do Permitir da loja
// (ou de um pulo de emergência do administrador, com motivo, registro e aviso).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanSkipReason, ConsentError } from '../src/consents.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;
const GUAC = { GUACAMOLE_JSON_KEY: crypto.randomBytes(16).toString('hex'), GUACAMOLE_URL: 'https://vpn.x/guacamole' };

test('cleanSkipReason: o pulo de emergência exige um motivo de verdade', () => {
  assert.throws(() => cleanSkipReason(''), ConsentError);
  assert.throws(() => cleanSkipReason('  ab  '), ConsentError);
  assert.equal(cleanSkipReason('  loja\u0007 fechada,\n caixa parado '), 'loja fechada, caixa parado');
  assert.equal(cleanSkipReason('x'.repeat(500)).length, 200);
});

async function cenario({ exigir = true } = {}) {
  let agora = Date.parse('2026-12-21T15:00:00Z');
  const avisos = [];
  const notifier = { enabled: true, send: async (html) => { avisos.push(html); return true; } };
  const s = await startServer(GUAC, { now: () => agora, notifier });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA, requireConsent: exigir })).data;
  const entra = async (nome) => {
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('caixa01');
  const outra = await entra('caixa02');
  const consulta = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data.consent;
  const responde = (ip, body) => s.req('POST', '/api/app/consent', { ip, ...body }, { admin: false });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'tec2', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  const entrar = async (u) => {
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return async (m, url, body) => {
      const r = await fetch(s.base + url, {
        method: m, redirect: 'manual',
        headers: { Cookie: cookie, 'X-RGConnect': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let data; try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data, type: r.headers.get('content-type') };
    };
  };
  return { s, loja, caixa, outra, consulta, responde, avisos, tec: await entrar('tec'), tec2: await entrar('tec2'), cli: await entrar('cli') };
}

const rdp = (who, id, q) => who('GET', `/api/admin/members/${id}/rdp?${new URLSearchParams(q)}`);

test('a loja permite: o .rdp sai uma vez, só para quem pediu, e o registro guarda o usuário do Windows', async () => {
  const { s, caixa, outra, consulta, responde, tec, tec2 } = await cenario();
  try {
    // sem autorização, nada de .rdp
    const semAut = await rdp(tec, caixa.node.id, { motivo: 'nota fiscal travada' });
    assert.equal(semAut.status, 403, JSON.stringify(semAut.data));
    const c = await tec('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'nota fiscal travada' });
    assert.equal(c.status, 201, JSON.stringify(c.data));
    assert.equal(c.data.required, true);
    assert.equal(c.data.status, 'pendente');
    assert.equal((await tec2('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'outro' })).status, 409, 'outra pessoa espera');
    assert.equal(await consulta(outra.ip), null);
    const ordem = await consulta(caixa.ip);
    assert.deepEqual(ordem, { id: c.data.id, by: 'tec', kind: 'rdp', what: 'pela Área de Trabalho Remota', reason: 'nota fiscal travada', seconds: 120 });
    assert.equal(await consulta(caixa.ip), null, 'entrega uma vez');
    // a outra máquina não responde pelo pedido da caixa
    await responde(outra.ip, { id: c.data.id, ok: true, user: 'intruso' });
    assert.equal((await tec('GET', `/api/admin/consents/${c.data.id}`)).data.status, 'pendente');
    // ainda pendente: sem .rdp
    assert.equal((await rdp(tec, caixa.node.id, { motivo: 'nota fiscal travada', consent: c.data.id })).status, 403);
    await responde(caixa.ip, { id: c.data.id, ok: true, user: 'CAIXA\\maria' });
    const st = (await tec('GET', `/api/admin/consents/${c.data.id}`)).data;
    assert.equal(st.status, 'permitido');
    assert.equal(st.windowsUser, 'CAIXA\\maria');
    // outra pessoa, outra máquina ou outro tipo não usam a autorização
    assert.equal((await rdp(tec2, caixa.node.id, { motivo: 'x y z', consent: c.data.id })).status, 403);
    assert.equal((await rdp(tec, outra.node.id, { motivo: 'nota fiscal travada', consent: c.data.id })).status, 403);
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/remote`, { motivo: 'nota fiscal travada', consent: c.data.id })).status, 403);
    const ok = await rdp(tec, caixa.node.id, { motivo: 'nota fiscal travada', consent: c.data.id });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.match(ok.type, /x-rdp/);
    assert.equal((await rdp(tec, caixa.node.id, { motivo: 'nota fiscal travada', consent: c.data.id })).status, 403, 'usa uma vez');
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'consent_request' && x.actor === 'tec'));
    const aceite = audit.find((x) => x.action === 'consent_allowed');
    const det = (x) => JSON.parse(x.detail);
    assert.equal(aceite.actor, 'app:caixa01');
    assert.equal(det(aceite).usuarioWindows, 'CAIXA\\maria');
    const baixou = audit.find((x) => x.action === 'rdp_download');
    assert.equal(det(baixou).autorizacao, c.data.id);
    assert.equal(det(baixou).usuarioWindows, 'CAIXA\\maria');
  } finally { s.close(); }
});

test('a loja nega ou não responde: nada sai; a mesma pessoa pode pedir de novo', async () => {
  const { s, caixa, consulta, responde, tec } = await cenario();
  try {
    const c1 = (await tec('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'conferir backup' })).data;
    await consulta(caixa.ip);
    await responde(caixa.ip, { id: c1.id, ok: false, reason: 'negou', user: 'CAIXA\\joao' });
    assert.equal((await tec('GET', `/api/admin/consents/${c1.id}`)).data.status, 'negado');
    assert.equal((await rdp(tec, caixa.node.id, { motivo: 'conferir backup', consent: c1.id })).status, 403);
    // máquina sem o app 1.17 nunca busca o pedido: depois de 2 minutos fica sem resposta
    const c2 = (await tec('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'conferir backup' })).data;
    s.avancar(2 * MIN + 1000);
    assert.equal((await tec('GET', `/api/admin/consents/${c2.id}`)).data.status, 'sem_resposta');
    assert.equal(await consulta(caixa.ip), null);
    // entregue e sem resposta em 3 minutos: a resposta atrasada é ignorada
    const c3 = (await tec('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'conferir backup' })).data;
    await consulta(caixa.ip);
    s.avancar(3 * MIN + 1000);
    await responde(caixa.ip, { id: c3.id, ok: true, user: 'tarde' });
    assert.equal((await tec('GET', `/api/admin/consents/${c3.id}`)).data.status, 'sem_resposta');
    // a mesma pessoa pedindo de novo cancela o pedido aberto dela
    const c4 = (await tec('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'conferir backup' })).data;
    const c5 = (await tec('POST', `/api/admin/members/${caixa.node.id}/consent`, { kind: 'rdp', motivo: 'conferir backup de novo' })).data;
    assert.equal((await tec('GET', `/api/admin/consents/${c4.id}`)).data.status, 'cancelado');
    assert.equal((await tec('GET', `/api/admin/consents/${c5.id}`)).data.status, 'pendente');
    // permitido há mais de 10 minutos: venceu
    await consulta(caixa.ip);
    await responde(caixa.ip, { id: c5.id, ok: true, user: 'CAIXA\\joao' });
    s.avancar(10 * MIN + 1000);
    const venc = await rdp(tec, caixa.node.id, { motivo: 'conferir backup', consent: c5.id });
    assert.equal(venc.status, 403);
    assert.match(venc.data.error, /venceu/);
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'consent_denied' && x.actor === 'app:caixa01'));
  } finally { s.close(); }
});

test('emergência: só o administrador pula, com motivo; vai para o registro e para o aviso', async () => {
  const { s, caixa, tec, avisos } = await cenario();
  try {
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/consent/skip`, { kind: 'rdp', motivo: 'caixa parado', skipReason: 'loja fechada, caixa parado' })).status, 403);
    assert.equal((await s.req('POST', `/api/admin/members/${caixa.node.id}/consent/skip`, { kind: 'rdp', motivo: 'caixa parado', skipReason: 'ab' })).status, 400);
    const p = await s.req('POST', `/api/admin/members/${caixa.node.id}/consent/skip`, { kind: 'tela', motivo: 'caixa parado', skipReason: 'loja fechada, caixa parado' });
    assert.equal(p.status, 201, JSON.stringify(p.data));
    assert.equal(p.data.status, 'pulado');
    assert.ok(avisos.some((a) => a.includes('pulou a autorização da loja') && a.includes('caixa01') && a.includes('loja fechada, caixa parado')));
    // o pulo vale para o tipo pedido (tela), não para o .rdp
    assert.equal((await s.req('GET', `/api/admin/members/${caixa.node.id}/rdp?motivo=caixa+parado&consent=${p.data.id}`)).status, 403);
    const t = await s.req('POST', `/api/admin/members/${caixa.node.id}/remote`, { motivo: 'caixa parado', consent: p.data.id });
    assert.equal(t.status, 200, JSON.stringify(t.data));
    assert.match(t.data.url, /^\/api\/admin\/remote\//);
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    const det = (x) => JSON.parse(x.detail);
    assert.ok(audit.some((x) => x.action === 'consent_skip' && x.actor === 'admin' && det(x).pulado === 'loja fechada, caixa parado'));
    const aberta = audit.find((x) => x.action === 'remote_open');
    assert.equal(det(aberta).pulado, 'loja fechada, caixa parado');
    assert.equal(det(aberta).motivo, 'caixa parado');
  } finally { s.close(); }
});

test('rede sem a opção: nada muda (sem pedido) e a conta cliente nunca precisa pedir', async () => {
  const sem = await cenario({ exigir: false });
  try {
    const c = await sem.tec('POST', `/api/admin/members/${sem.caixa.node.id}/consent`, { kind: 'rdp', motivo: 'conferir backup' });
    assert.equal(c.status, 200);
    assert.deepEqual(c.data, { required: false });
    assert.equal((await rdp(sem.tec, sem.caixa.node.id, { motivo: 'conferir backup' })).status, 200);
    assert.equal(await sem.consulta(sem.caixa.ip), null);
    assert.equal((await sem.s.req('POST', `/api/admin/members/${sem.caixa.node.id}/consent/skip`, { kind: 'rdp', motivo: 'x y z', skipReason: 'emergência total' })).status, 409);
    // a tela pelo navegador também pede motivo
    assert.equal((await sem.tec('POST', `/api/admin/members/${sem.caixa.node.id}/remote`, {})).status, 400);
    assert.equal((await sem.tec('POST', `/api/admin/members/${sem.caixa.node.id}/remote`, { motivo: 'conferir backup' })).status, 200);
  } finally { sem.s.close(); }
  const com = await cenario();
  try {
    assert.equal((await rdp(com.cli, com.caixa.node.id, {})).status, 200, 'a própria loja acessa sem pedir');
    assert.equal((await com.cli('POST', `/api/admin/members/${com.caixa.node.id}/consent`, { kind: 'rdp', motivo: 'xyz' })).status, 403);
    // a opção aparece na rede e só o administrador muda
    const nets = (await com.s.req('GET', '/api/admin/networks')).data;
    assert.equal(nets.find((n) => n.name === 'loja').requireConsent, true);
    assert.equal((await com.tec('PATCH', `/api/admin/networks/${com.loja.id}`, { requireConsent: false })).status, 403);
    assert.equal((await com.s.req('PATCH', `/api/admin/networks/${com.loja.id}`, { requireConsent: false })).data.requireConsent, false);
    assert.deepEqual((await com.tec('POST', `/api/admin/members/${com.caixa.node.id}/consent`, { kind: 'rdp', motivo: 'xyz' })).data, { required: false });
    // tipo inválido e motivo vazio
    assert.equal((await com.s.req('PATCH', `/api/admin/networks/${com.loja.id}`, { requireConsent: true })).status, 200);
    assert.equal((await com.tec('POST', `/api/admin/members/${com.caixa.node.id}/consent`, { kind: 'ssh', motivo: 'xyz' })).status, 400);
    assert.equal((await com.tec('POST', `/api/admin/members/${com.caixa.node.id}/consent`, { kind: 'rdp' })).status, 400);
  } finally { com.s.close(); }
});

test('banco antigo ganha a coluna require_consent e a tabela consent_requests sem perder as redes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mig-'));
  const db1 = openDb(dir);
  db1.exec('ALTER TABLE networks DROP COLUMN require_consent');
  db1.exec('DROP TABLE consent_requests');
  db1.prepare("INSERT INTO networks (name, display_name, password_hash, hs_user_id) VALUES ('velha', 'Velha', 'x', '9')").run();
  db1.close();
  const db2 = openDb(dir);
  const cols = db2.prepare('PRAGMA table_info(networks)').all().map((c) => c.name);
  assert.ok(cols.includes('require_consent'));
  assert.equal(db2.prepare("SELECT require_consent FROM networks WHERE name = 'velha'").get().require_consent, 0);
  assert.ok(db2.prepare("SELECT name FROM sqlite_master WHERE name = 'consent_requests'").get());
  db2.close();
});
