// 2FA pela própria pessoa, 2FA obrigatório, revogar a chave de uma máquina, acesso temporário e contas "cliente".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { totpCode } from '../src/auth.js';

const SENHA = 'senha-longa-123';
const SENHA_REDE = 'senha-da-rede-1';

function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  f.entrar = (username, password, totp) => f('POST', '/api/auth/login', { username, password, totp });
  return f;
}

async function rede(s, name) {
  const r = await s.req('POST', '/api/admin/networks', { name, displayName: name.toUpperCase(), password: SENHA_REDE });
  assert.equal(r.status, 201);
  return r.data;
}

/** Máquina entra pela senha da rede (ou convite) e usa a chave. */
async function entra(s, net, hostname, extra = {}) {
  const r = await s.req('POST', '/api/join', { network: net, password: SENHA_REDE, hostname, ...extra }, { admin: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const node = s.hs._registerWithKey(r.data.authKey, r.data.hostname);
  return { join: r.data, node };
}

const ultimoStep = () => Math.floor(Date.now() / 30000);

// ---------- 2FA pela própria pessoa ----------

test('2FA: a própria pessoa ativa com senha e código; sessões antigas caem e o login passa a pedir o código', async () => {
  const s = await startServer();
  try {
    await s.login();
    await s.req('POST', '/api/admin/users', { username: 'maria', password: SENHA, role: 'tecnico' });
    const a = navegador(s.base); const b = navegador(s.base);
    await a.entrar('maria', SENHA); await b.entrar('maria', SENHA);

    assert.equal((await a('POST', '/api/admin/me/2fa', { password: 'errada-123456' })).status, 403, 'senha errada não gera segredo');
    const st = await a('POST', '/api/admin/me/2fa', { password: SENHA });
    assert.equal(st.status, 200);
    assert.match(st.data.uri, /^otpauth:\/\/totp\/RGConnect:maria\?secret=[A-Z2-7]{32}&issuer=RGConnect$/);
    // antes de confirmar, nada muda: o login ainda entra sem código
    assert.equal((await navegador(s.base).entrar('maria', SENHA)).status, 200);
    assert.equal((await a('POST', '/api/admin/me/2fa/confirm', { code: '000000' })).status, 401, 'código errado não ativa');
    const ok = await a('POST', '/api/admin/me/2fa/confirm', { code: totpCode(st.data.secret) });
    assert.equal(ok.status, 200);
    assert.equal((await a('GET', '/api/admin/me')).data.twoFactor, true, 'a sessão de quem ativou continua');
    assert.equal((await b('GET', '/api/admin/me')).status, 401, 'a outra sessão caiu');
    const sem = await navegador(s.base).entrar('maria', SENHA);
    assert.equal(sem.status, 401); assert.equal(sem.data.needTotp, true);

    // trocar o 2FA exige também o código atual (sessão esquecida aberta + senha não basta)
    const sem2 = await a('POST', '/api/admin/me/2fa', { password: SENHA });
    assert.equal(sem2.status, 401); assert.equal(sem2.data.needTotp, true);

    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.actor === 'maria' && x.action === 'totp_enable_self'));
    void ultimoStep;
  } finally { s.close(); }
});

test('2FA: o dono não ativa pelo painel (vem do .env) e a ativação vence em 15 minutos', async () => {
  const s = await startServer();
  try {
    await s.login();
    assert.equal((await s.req('POST', '/api/admin/me/2fa', { password: 'senha-muito-forte' })).status, 409);
    await s.req('POST', '/api/admin/users', { username: 'joao', password: SENHA });
    const j = navegador(s.base); await j.entrar('joao', SENHA);
    const st = await j('POST', '/api/admin/me/2fa', { password: SENHA });
    s.parts.db.prepare("UPDATE totp_pending SET created_at = datetime('now', '-16 minutes')").run();
    assert.equal((await j('POST', '/api/admin/me/2fa/confirm', { code: totpCode(st.data.secret) })).status, 410);
  } finally { s.close(); }
});

test('REQUIRE_2FA=1: conta sem 2FA só consegue ativar o 2FA, trocar a senha e sair; o dono segue normal', async () => {
  const s = await startServer({ REQUIRE_2FA: '1' });
  try {
    await s.login();
    assert.equal((await s.req('GET', '/api/admin/networks')).status, 200, 'o dono não é bloqueado');
    await s.req('POST', '/api/admin/users', { username: 'ana', password: SENHA, role: 'admin' });
    const a = navegador(s.base); await a.entrar('ana', SENHA);
    const me = await a('GET', '/api/admin/me');
    assert.equal(me.status, 200); assert.equal(me.data.need2fa, true);
    const bloq = await a('GET', '/api/admin/networks');
    assert.equal(bloq.status, 403); assert.equal(bloq.data.need2fa, true);
    assert.equal((await a('GET', '/api/admin/users')).status, 403);
    const st = await a('POST', '/api/admin/me/2fa', { password: SENHA });
    assert.equal(st.status, 200);
    assert.equal((await a('POST', '/api/admin/me/2fa/confirm', { code: totpCode(st.data.secret) })).status, 200);
    assert.equal((await a('GET', '/api/admin/networks')).status, 200, 'com 2FA ativo, libera');
    assert.equal((await a('GET', '/api/admin/me')).data.need2fa, false);
  } finally { s.close(); }
});

test('sem REQUIRE_2FA nada muda para quem não tem 2FA', async () => {
  const s = await startServer();
  try {
    await s.login();
    await s.req('POST', '/api/admin/users', { username: 'ana', password: SENHA, role: 'admin' });
    const a = navegador(s.base); await a.entrar('ana', SENHA);
    assert.equal((await a('GET', '/api/admin/networks')).status, 200);
    assert.equal((await a('GET', '/api/admin/me')).data.need2fa, false);
  } finally { s.close(); }
});

// ---------- chave por dispositivo ----------

test('revogar a chave de uma máquina: só ela cai, o registro fica, e técnico não pode', async () => {
  const s = await startServer();
  try {
    await s.login();
    const n = await rede(s, 'loja');
    const { node: perdido } = await entra(s, 'loja', 'notebook-perdido');
    const { node: outro } = await entra(s, 'loja', 'caixa-1');

    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA, role: 'tecnico' });
    const t = navegador(s.base); await t.entrar('tec', SENHA);
    assert.equal((await t('POST', `/api/admin/members/${perdido.id}/revoke`)).status, 403);

    const r = await s.req('POST', `/api/admin/members/${perdido.id}/revoke`);
    assert.equal(r.status, 200); assert.equal(r.data.expired, true);
    const membros = (await s.req('GET', `/api/admin/networks/${n.id}/members`)).data;
    const p = membros.find((m) => m.id === perdido.id); const o = membros.find((m) => m.id === outro.id);
    assert.ok(p, 'o registro continua'); assert.equal(p.expired, true); assert.equal(p.online, false);
    assert.equal(o.expired, false); assert.equal(o.online, true, 'a outra máquina não muda');
    assert.equal((await s.req('POST', `/api/admin/members/${perdido.id}/revoke`)).status, 409, 'revogar de novo avisa');
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'member_revoke' && JSON.parse(x.detail).name === 'notebook-perdido'));
  } finally { s.close(); }
});

// ---------- acesso temporário ----------

test('acesso temporário: máquina que entra pelo convite é removida sozinha quando o tempo acaba', async () => {
  const s = await startServer();
  try {
    await s.login();
    const n = await rede(s, 'cliente-a');
    assert.equal((await s.req('POST', `/api/admin/networks/${n.id}/invites`, { hours: 24, maxUses: 1, accessHours: 200 })).status, 400);
    const inv = (await s.req('POST', `/api/admin/networks/${n.id}/invites`, { hours: 24, maxUses: 2, accessHours: 4, note: 'suporte' })).data;
    assert.equal(inv.accessHours, 4);
    assert.equal((await s.req('GET', `/api/public/invite/${inv.code}`, null, { admin: false })).data.accessHours, 4);

    const { join, node } = await entra(s, '', 'pc-suporte', { invite: inv.code, network: undefined, password: undefined });
    const ate = Date.parse(join.accessUntil);
    assert.ok(Math.abs(ate - (Date.now() + 4 * 3600e3)) < 60e3, 'vale 4 horas a partir da entrada');
    const { node: fixo } = await entra(s, 'cliente-a', 'servidor');

    let m = (await s.req('GET', `/api/admin/networks/${n.id}/members`)).data;
    assert.ok(m.find((x) => x.id === node.id).tempUntil, 'aparece como temporária');
    assert.equal(m.find((x) => x.id === fixo.id).tempUntil, null);

    // antes do fim: nada acontece
    assert.deepEqual(await s.parts.svc.sweepTempAccess(Date.now() + 3 * 3600e3), []);
    // depois do fim: remove só a temporária
    const fim = await s.parts.svc.sweepTempAccess(Date.now() + 5 * 3600e3);
    assert.deepEqual(fim.map((e) => [e.name, e.reason]), [['pc-suporte', 'expirou']]);
    m = (await s.req('GET', `/api/admin/networks/${n.id}/members`)).data;
    assert.deepEqual(m.map((x) => x.name), ['servidor']);
    assert.deepEqual(await s.parts.svc.sweepTempAccess(Date.now() + 6 * 3600e3), [], 'não repete');
  } finally { s.close(); }
});

test('acesso temporário: achar a máquina pelo nome quando o Headscale não informa a chave; encerrar e estender', async () => {
  const s = await startServer();
  try {
    await s.login();
    const n = await rede(s, 'cliente-b');
    const inv = (await s.req('POST', `/api/admin/networks/${n.id}/invites`, { hours: 24, maxUses: 3, accessHours: 2 })).data;
    const a = await entra(s, '', 'suporte-1', { invite: inv.code });
    delete s.hs.state.nodes.find((x) => x.id === a.node.id).preAuthKey;      // Headscale que não manda a chave
    const b = await entra(s, '', 'suporte-2', { invite: inv.code });

    await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA, role: 'tecnico' });
    const t = navegador(s.base); await t.entrar('tec', SENHA);
    assert.equal((await t('POST', `/api/admin/members/${a.node.id}/temp/extend`, { hours: 10 })).status, 403, 'estender é de administrador');
    const ext = await s.req('POST', `/api/admin/members/${a.node.id}/temp/extend`, { hours: 10 });
    assert.equal(ext.status, 200);
    assert.ok(Math.abs(Date.parse(ext.data.tempUntil) - (Date.now() + 10 * 3600e3)) < 60e3);

    assert.equal((await t('POST', `/api/admin/members/${b.node.id}/temp/end`)).status, 200, 'técnico encerra');
    assert.equal(s.hs.state.nodes.some((x) => x.id === b.node.id), false);

    // passou das 2 horas originais: a estendida continua
    assert.deepEqual(await s.parts.svc.sweepTempAccess(Date.now() + 3 * 3600e3), []);
    assert.equal(s.hs.state.nodes.some((x) => x.id === a.node.id), true);
    // máquina permanente não tem acesso temporário para encerrar
    const { node: fixo } = await entra(s, 'cliente-b', 'fixo');
    assert.equal((await s.req('POST', `/api/admin/members/${fixo.id}/temp/end`)).status, 404);
  } finally { s.close(); }
});

test('acesso temporário: convite usado sem a máquina entrar, ou máquina removida antes, encerra sem remover ninguém', async () => {
  const s = await startServer();
  try {
    await s.login();
    const n = await rede(s, 'cliente-c');
    const inv = (await s.req('POST', `/api/admin/networks/${n.id}/invites`, { hours: 24, maxUses: 2, accessHours: 1 })).data;
    const r = await s.req('POST', '/api/join', { invite: inv.code, hostname: 'nunca-entrou' }, { admin: false });
    assert.equal(r.status, 200);
    const b = await entra(s, '', 'removida-antes', { invite: inv.code });
    await s.parts.svc.sweepTempAccess();                 // liga a linha à máquina
    await s.req('DELETE', `/api/admin/members/${b.node.id}`);
    const fim = await s.parts.svc.sweepTempAccess(Date.now() + 2 * 3600e3);
    assert.deepEqual(fim.map((e) => [e.name, e.reason]).sort(), [['nunca-entrou', 'nao_entrou'], ['removida-antes', 'removida']]);
  } finally { s.close(); }
});

test('acesso temporário pelo celular (convite) também expira', async () => {
  const s = await startServer();
  try {
    await s.login();
    const n = await rede(s, 'cel');
    const inv = (await s.req('POST', `/api/admin/networks/${n.id}/invites`, { hours: 24, maxUses: 1, accessHours: 1 })).data;
    const id = 'hskey-authreq-' + 'a'.repeat(24);
    s.hs._addAuthRequest(id, 'iphone-tecnico');
    const r = await s.req('POST', '/api/join/phone', { invite: inv.code, code: id }, { admin: false });
    assert.equal(r.status, 200);
    assert.ok(r.data.accessUntil);
    assert.equal(r.data.nodeId, undefined, 'o id interno não vai na resposta');
    const fim = await s.parts.svc.sweepTempAccess(Date.now() + 2 * 3600e3);
    assert.deepEqual(fim.map((e) => e.name), ['iphone-tecnico']);
    assert.equal((await s.req('GET', `/api/admin/networks/${n.id}/members`)).data.length, 0);
  } finally { s.close(); }
});

// ---------- grupos por cliente ----------

test('conta cliente: vê só as próprias redes e máquinas e não altera nada', async () => {
  const s = await startServer();
  try {
    await s.login();
    const a = await rede(s, 'padaria'); const b = await rede(s, 'farmacia');
    const { node: pa } = await entra(s, 'padaria', 'caixa-padaria');
    const { node: fa } = await entra(s, 'farmacia', 'caixa-farmacia');
    assert.equal((await s.req('POST', '/api/admin/users', { username: 'dono-padaria', password: SENHA, role: 'cliente', networks: [999] })).status, 400, 'rede que não existe');
    const u = (await s.req('POST', '/api/admin/users', { username: 'dono-padaria', password: SENHA, role: 'cliente', networks: [a.id] })).data;
    assert.deepEqual(u.networks, [a.id]);

    const c = navegador(s.base);
    assert.equal((await c.entrar('dono-padaria', SENHA)).data.role, 'cliente');
    const nets = (await c('GET', '/api/admin/networks')).data;
    assert.deepEqual(nets.map((x) => x.name), ['padaria']);
    assert.equal((await c('GET', `/api/admin/networks/${a.id}/members`)).status, 200);
    assert.equal((await c('GET', `/api/admin/networks/${b.id}/members`)).status, 404);
    assert.deepEqual((await c('GET', '/api/admin/machines')).data.results.map((x) => x.name), ['caixa-padaria']);
    assert.equal((await c('GET', `/api/admin/members/${pa.id}/rdp`)).status, 200);
    assert.equal((await c('GET', `/api/admin/members/${fa.id}/rdp`)).status, 404);
    // nada que altere ou mostre outras coisas
    for (const [m, url, body] of [
      ['POST', `/api/admin/networks/${a.id}/invites`, { hours: 1 }], ['GET', `/api/admin/networks/${a.id}/invites`],
      ['GET', `/api/admin/networks/${a.id}/requests`], ['DELETE', `/api/admin/members/${pa.id}`], ['POST', `/api/admin/members/${pa.id}/revoke`],
      ['GET', '/api/admin/users'], ['GET', '/api/admin/audit'], ['GET', `/api/admin/members/${pa.id}/routes`], ['PATCH', `/api/admin/members/${pa.id}`, { name: 'x' }],
    ]) {
      assert.equal((await c(m, url, body)).status, 403, `${m} ${url}`);
    }
    // o administrador muda as redes do cliente: vale na hora
    await s.req('PATCH', `/api/admin/users/${u.id}`, { networks: [b.id] });
    assert.deepEqual((await c('GET', '/api/admin/networks')).data.map((x) => x.name), ['farmacia']);
    // virar técnico apaga a lista
    const t = (await s.req('PATCH', `/api/admin/users/${u.id}`, { role: 'tecnico' })).data;
    assert.deepEqual(t.networks, []);
    assert.equal((await c('GET', '/api/admin/networks')).data.length, 2);
  } finally { s.close(); }
});

// ---------- registro de sessões ----------

test('registro de sessões: períodos online pelo Headscale e conexões informadas pelo app', async () => {
  const s = await startServer();
  try {
    await s.login();
    const a = await rede(s, 'escritorio'); await rede(s, 'outra');
    const { node: pc } = await entra(s, 'escritorio', 'pc-1');
    const { node: srv } = await entra(s, 'escritorio', 'servidor');
    const { node: fora } = await entra(s, 'outra', 'fora');
    const tracker = s.parts.sessionTracker;
    await tracker.tick();
    let ses = (await s.req('GET', '/api/admin/sessions')).data;
    assert.equal(ses.online.filter((x) => x.online).length, 3);
    // pc-1 cai
    s.hs.state.nodes.find((x) => x.id === pc.id).online = false;
    await tracker.tick();
    ses = (await s.req('GET', `/api/admin/sessions?node=${pc.id}`)).data;
    assert.equal(ses.online.length, 1); assert.equal(ses.online[0].online, false); assert.ok(ses.online[0].endedAt);
    // volta: nova sessão
    s.hs.state.nodes.find((x) => x.id === pc.id).online = true;
    await tracker.tick();
    assert.equal((await s.req('GET', `/api/admin/sessions?node=${pc.id}`)).data.online.length, 2);

    // o app informa conexões (autodeclarado)
    const ipPc = pc.ipAddresses[0]; const ipSrv = srv.ipAddresses[0];
    const agora = Date.now();
    const iso = (ms) => new Date(ms).toISOString();
    const r = await s.req('POST', '/api/app/sessions', { ip: ipPc, sessions: [
      { peer: ipSrv, start: iso(agora - 3600e3), end: iso(agora - 1800e3) },       // vale
      { peer: '100.64.9.9', start: iso(agora - 3600e3), end: iso(agora) },          // destino desconhecido
      { peer: ipSrv, start: iso(agora - 30 * 86400e3), end: iso(agora - 29 * 86400e3) }, // velho demais
      { peer: ipSrv, start: iso(agora), end: iso(agora - 60e3) },                  // fim antes do início
      { peer: ipSrv, start: iso(agora - 10e3), end: iso(agora) },                  // curto demais
    ] }, { admin: false });
    assert.equal(r.status, 200);
    await s.req('POST', '/api/app/sessions', { ip: ipPc, sessions: [{ peer: ipSrv, start: iso(agora - 3600e3), end: iso(agora - 1800e3) }] }, { admin: false });
    await s.req('POST', '/api/app/sessions', { ip: '100.64.200.1', sessions: [{ peer: ipSrv, start: iso(agora - 3600e3), end: iso(agora) }] }, { admin: false });
    ses = (await s.req('GET', '/api/admin/sessions')).data;
    assert.equal(ses.connections.length, 1, 'só a válida, sem repetir');
    assert.equal(ses.connections[0].from.name, 'pc-1'); assert.equal(ses.connections[0].to.name, 'servidor');
    assert.equal(ses.connections[0].seconds, 1800); assert.equal(ses.connections[0].selfReported, true);

    // cliente de outra rede não vê nada disso
    const o = (await s.req('GET', '/api/admin/networks')).data.find((x) => x.name === 'outra');
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA, role: 'cliente', networks: [o.id] });
    const c = navegador(s.base); await c.entrar('cli', SENHA);
    const vis = (await c('GET', '/api/admin/sessions')).data;
    assert.deepEqual(vis.online.map((x) => x.name), ['fora']); assert.equal(vis.connections.length, 0);
    void a; void fora;

    // baixar o .rdp fica registrado
    await s.req('GET', `/api/admin/members/${srv.id}/rdp?motivo=Conferir%20o%20servidor`);
    assert.ok((await s.req('GET', '/api/admin/audit')).data.some((x) => x.action === 'rdp_download'));
  } finally { s.close(); }
});

test('registro de sessões: máquina removida com sessão aberta é encerrada', async () => {
  const s = await startServer();
  try {
    await s.login();
    await rede(s, 'esc');
    const { node } = await entra(s, 'esc', 'pc-x');
    await s.parts.sessionTracker.tick();
    await s.req('DELETE', `/api/admin/members/${node.id}`);
    await s.parts.sessionTracker.tick();
    const ses = (await s.req('GET', '/api/admin/sessions')).data;
    assert.equal(ses.online.length, 1); assert.equal(ses.online[0].online, false);
  } finally { s.close(); }
});

// ---------- migração ----------

test('banco antigo (sem acesso temporário, sessões e contas cliente) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mig-melhorias-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, display_name TEXT, password_hash TEXT)");
  old.exec("CREATE TABLE invites (id INTEGER PRIMARY KEY AUTOINCREMENT, network_id INTEGER, code TEXT NOT NULL UNIQUE, max_uses INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.exec("INSERT INTO invites (network_id, code, expires_at) VALUES (1, 'ANTIGO1234', datetime('now', '+1 day'))");
  old.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'tecnico', totp_secret TEXT, disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')), last_login TEXT)");
  old.exec("INSERT INTO users (username, password_hash) VALUES ('antigo', 'x')");
  old.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT access_hours FROM invites').get().access_hours, 0, 'convites antigos são permanentes');
  for (const t of ['temp_access', 'node_sessions', 'peer_sessions']) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t), t);
  }
  db.close();
});

// ---------- atualização assinada do app Windows ----------

test('versão do app publica a assinatura quando existe (e ignora arquivo inválido)', async () => {
  const sigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-sig-'));
  const sigPath = path.join(sigDir, 'RGConnect.sig');
  const s = await startServer({}, { appSigPath: sigPath });
  try {
    const get = async () => (await fetch(s.base + '/api/public/app')).json();
    let info = await get();
    assert.match(info.version, /^\d+\.\d+\.\d+$/);
    assert.equal(info.signature, undefined, 'sem arquivo: sem assinatura (o app pergunta antes de atualizar)');
    const sig = Buffer.alloc(384, 7).toString('base64');
    fs.writeFileSync(sigPath, sig + '\n');
    info = await get();
    assert.equal(info.signature, sig);
    fs.writeFileSync(sigPath, '<script>alert(1)</script>');
    assert.equal((await get()).signature, undefined, 'conteúdo que não é base64 não é publicado');
  } finally {
    s.close();
  }
});
