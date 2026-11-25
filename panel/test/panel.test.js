import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';
import { buildPolicy } from '../src/policy.js';
import { totpCode, verifyTotp, hashPassword, verifyPassword } from '../src/auth.js';
import { normalizeHostname } from '../src/service.js';

const ENV = {
  HEADSCALE_URL: 'http://mock',
  HEADSCALE_API_KEY: 'x',
  LOGIN_SERVER: 'https://hs.1.2.3.4.sslip.io',
  PUBLIC_URL: 'http://vpn.test',
  ADMIN_USER: 'admin',
  ADMIN_PASSWORD: 'senha-muito-forte',
  SESSION_SECRET: 'segredo-de-teste',
};

async function startServer(envExtra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-'));
  const hs = createMockHeadscale();
  const { app, svc } = createApp({ env: { ...ENV, ...envExtra }, db: openDb(dir), hs });
  await svc.startupSync();
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (method, url, body, { admin = true, csrf = true } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(admin ? { Cookie: cookie } : {}),
        ...(admin && csrf ? { 'X-RGConnect': '1' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  return { hs, req, base, close: () => server.close() };
}

test('política isola redes e libera a rede de suporte', () => {
  const p = buildPolicy([{ name: 'loja-a', is_support: 0 }, { name: 'loja-b', is_support: 0 }, { name: 'suporte', is_support: 1 }]);
  assert.deepEqual(p.grants, [
    { src: ['loja-a@'], dst: ['loja-a@'], ip: ['*'] },
    { src: ['loja-b@'], dst: ['loja-b@'], ip: ['*'] },
    { src: ['suporte@'], dst: ['suporte@'], ip: ['*'] },
    { src: ['suporte@'], dst: ['*'], ip: ['*'] },
  ]);
  assert.deepEqual(buildPolicy([]), { grants: [] });
});

test('senha e TOTP', () => {
  const h = hashPassword('abc123-senha');
  assert.ok(verifyPassword('abc123-senha', h));
  assert.ok(!verifyPassword('abc124', h));
  // vetor do RFC 6238 (segredo "12345678901234567890" em base32, T = 59 s)
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(totpCode(secret, 59000), '287082');
  assert.ok(verifyTotp(secret, '287082', 59000));
  assert.ok(!verifyTotp(secret, '000000', 59000));
});

test('normaliza nome de máquina', () => {
  assert.equal(normalizeHostname('Caixa 01 Padaria'), 'caixa-01-padaria');
  assert.equal(normalizeHostname('Estação-Técnico'), 'estacao-tecnico');
  assert.throws(() => normalizeHostname('---'));
});

test('fluxo completo: login, redes, entrada, isolamento, remoção', async () => {
  const { hs, req, base, close } = await startServer();
  try {
    // sem login
    assert.equal((await req('GET', '/api/admin/networks')).status, 401);
    assert.equal((await req('POST', '/api/auth/login', { username: 'admin', password: 'errada' })).status, 401);
    assert.equal((await req('POST', '/api/auth/login', { username: 'admin', password: 'senha-muito-forte' })).status, 200);

    // cria redes
    let r = await req('POST', '/api/admin/networks', { name: 'loja-centro', displayName: 'Loja Centro', password: 'abc123-senha', maxMembers: 2 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const lojaId = r.data.id;
    r = await req('POST', '/api/admin/networks', { name: 'suporte', displayName: 'Técnicos', password: 'xyz789-senha', isSupport: true });
    assert.equal(r.status, 201);
    assert.equal((await req('POST', '/api/admin/networks', { name: 'Loja Centro', password: 'abc123-senha' })).status, 400);
    assert.equal((await req('POST', '/api/admin/networks', { name: 'loja-centro', password: 'abc123-senha' })).status, 409);

    const policy = JSON.parse(hs.state.policy);
    assert.equal(policy.grants.length, 3);

    // entrada com senha errada e certa
    r = await req('POST', '/api/join', { network: 'loja-centro', password: 'errada', hostname: 'caixa01' }, { admin: false });
    assert.equal(r.status, 403);
    r = await req('POST', '/api/join', { network: 'loja-centro', password: 'abc123-senha', hostname: 'Caixa01' }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.hostname, 'caixa01');
    assert.match(r.data.commands.windows, /--login-server=https:\/\/hs\.1\.2\.3\.4\.sslip\.io/);
    assert.match(r.data.commands.windows, /--authkey=hskey-/);
    hs._registerWithKey(r.data.authKey, 'caixa01');

    // convite
    r = await req('POST', `/api/admin/networks/${lojaId}/invites`, { hours: 2, maxUses: 1 });
    assert.equal(r.status, 201);
    const code = r.data.code;
    assert.equal((await req('GET', `/api/public/invite/${code}`, null, { admin: false })).data.network, 'Loja Centro');
    r = await req('POST', '/api/join', { invite: code, hostname: 'caixa02' }, { admin: false });
    assert.equal(r.status, 200);
    hs._registerWithKey(r.data.authKey, 'caixa02');
    // convite de uso único já foi usado
    assert.equal((await req('POST', '/api/join', { invite: code, hostname: 'caixa03' }, { admin: false })).status, 403);

    // limite de membros (2)
    r = await req('POST', '/api/join', { network: 'loja-centro', password: 'abc123-senha', hostname: 'caixa03' }, { admin: false });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /limite/);

    // membros e visão geral
    r = await req('GET', `/api/admin/networks/${lojaId}/members`);
    assert.equal(r.data.length, 2);
    assert.equal(r.data[0].fqdn.endsWith('.rgconnect.internal'), true);
    r = await req('GET', '/api/admin/networks');
    assert.equal(r.data.find((n) => n.name === 'loja-centro').memberCount, 2);

    // fechar entrada
    await req('PATCH', `/api/admin/networks/${lojaId}`, { joinEnabled: false, maxMembers: 10 });
    r = await req('POST', '/api/join', { network: 'loja-centro', password: 'abc123-senha', hostname: 'caixa03' }, { admin: false });
    assert.equal(r.status, 403);

    // remover membro
    const members = (await req('GET', `/api/admin/networks/${lojaId}/members`)).data;
    assert.equal((await req('DELETE', `/api/admin/members/${members[0].id}`)).status, 200);
    assert.equal(hs.state.nodes.length, 1);

    // chave direta
    r = await req('POST', `/api/admin/networks/${lojaId}/keys`, { hours: 1, reusable: true });
    assert.equal(r.status, 201);
    assert.ok(r.data.key);

    // script do Windows com endereços preenchidos
    r = await req('GET', '/entrar.ps1?convite=ABCDEF2345', null, { admin: false });
    assert.match(r.data, /\$PanelUrl\s+= 'http:\/\/vpn\.test'/);
    assert.match(r.data, /\$Invite\s+= 'ABCDEF2345'/);
    assert.doesNotMatch(r.data, /__PANEL_URL__/);
    r = await req('GET', "/entrar.ps1?convite=';calc;'", null, { admin: false });
    assert.match(r.data, /\$Invite\s+= ''/);

    // download do app com configuração embutida no final do exe
    {
      const res = await fetch(base + '/download/RGConnect.exe?convite=ABCDEF2345');
      assert.equal(res.status, 200);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.equal(buf.subarray(0, 2).toString(), 'MZ');
      const tail = buf.subarray(buf.length - 300).toString('utf8');
      const cfg = JSON.parse(tail.slice(tail.lastIndexOf('#RGCONNECT-CONFIG#') + 18).trim());
      assert.deepEqual(cfg, { panelUrl: 'http://vpn.test', loginServer: 'https://hs.1.2.3.4.sslip.io', invite: 'ABCDEF2345' });
    }

    // versão do app para a atualização automática
    {
      const info = (await req('GET', '/api/public/app', null, { admin: false })).data;
      assert.match(info.version, /^\d+\.\d+\.\d+$/);
      const res = await fetch(base + '/download/RGConnect.exe');
      const buf = Buffer.from(await res.arrayBuffer());
      const marker = buf.lastIndexOf(Buffer.from('\n#RGCONNECT-CONFIG#'));
      const crypto = await import('node:crypto');
      assert.equal(crypto.createHash('sha256').update(buf.subarray(0, marker)).digest('hex'), info.sha256);
    }

    // excluir rede remove as máquinas e atualiza a política
    assert.equal((await req('DELETE', `/api/admin/networks/${lojaId}`)).status, 200);
    assert.equal(hs.state.nodes.length, 0);
    assert.equal(JSON.parse(hs.state.policy).grants.length, 2);

    // auditoria
    r = await req('GET', '/api/admin/audit');
    assert.ok(r.data.some((a) => a.action === 'join'));
    assert.ok(r.data.some((a) => a.action === 'login_failed'));

    // logout
    await req('POST', '/api/admin/logout', {});
    assert.equal((await req('GET', '/api/admin/networks')).status, 401);
  } finally {
    close();
  }
});

test('alteração sem o cabeçalho anti-CSRF é recusada', async () => {
  const { req, close } = await startServer();
  try {
    await req('POST', '/api/auth/login', { username: 'admin', password: 'senha-muito-forte' });
    const r = await req('POST', '/api/admin/networks', { name: 'abc', password: 'abc123-senha' }, { csrf: false });
    assert.equal(r.status, 403);
    assert.equal((await req('POST', '/api/admin/networks', { name: 'abc', password: 'abc123-senha' })).status, 201);
  } finally { close(); }
});

test('login exige TOTP quando configurado', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const { req, close } = await startServer({ ADMIN_TOTP_SECRET: secret });
  try {
    assert.equal((await req('POST', '/api/auth/login', { username: 'admin', password: 'senha-muito-forte' })).status, 401);
    const ok = await req('POST', '/api/auth/login', { username: 'admin', password: 'senha-muito-forte', totp: totpCode(secret) });
    assert.equal(ok.status, 200);
  } finally { close(); }
});
