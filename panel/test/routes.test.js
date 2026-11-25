import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { toVia, fromVia, parseIPv4Cidr, describeRoute, routerCommands } from '../src/routes.js';
import { buildPolicy } from '../src/policy.js';
import { createApp } from '../src/server.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';

test('4via6 igual ao Tailscale e ao Headscale', () => {
  // exemplo da documentação do Tailscale: site 7, 10.1.1.0/24
  assert.equal(toVia(7, '10.1.1.0/24'), 'fd7a:115c:a1e0:b1a:0:7:a01:100/120');
  // vetor do teste do Headscale (issue 3267): site 0x13, 10.210.115.0/24
  assert.equal(toVia(19, '10.210.115.0/24'), 'fd7a:115c:a1e0:b1a:0:13:ad2:7300/120');
  assert.deepEqual(fromVia('fd7a:115c:a1e0:b1a:0:13:ad2:7300/120'), { siteId: 19, cidr: '10.210.115.0/24' });
  assert.deepEqual(fromVia(toVia(65535, '192.168.0.0/24')), { siteId: 65535, cidr: '192.168.0.0/24' });
  assert.equal(fromVia('192.168.0.0/24'), null);
  assert.equal(fromVia('fd7a:115c:a1e0::5/128'), null);
});

test('validação de sub-rede', () => {
  assert.equal(parseIPv4Cidr('192.168.0.77/24').cidr, '192.168.0.0/24');
  assert.equal(parseIPv4Cidr(' 10.0.0.0 / 8 ').cidr, '10.0.0.0/8');
  assert.equal(parseIPv4Cidr('172.20.1.0/24').cidr, '172.20.1.0/24');
  assert.throws(() => parseIPv4Cidr('8.8.8.0/24'), /privada/);
  assert.throws(() => parseIPv4Cidr('192.168.0.0'), /formato/);
  assert.throws(() => parseIPv4Cidr('192.168.300.0/24'), /inválida/);
  assert.throws(() => parseIPv4Cidr('10.0.0.0/4'), /inválida/);
});

test('descrição e comandos', () => {
  const d = describeRoute(toVia(7, '192.168.0.0/24'));
  assert.equal(d.mode, 'via');
  assert.equal(d.cidr, '192.168.0.0/24');
  assert.equal(d.howToAccess, '192-168-0-10-via-7');
  assert.equal(describeRoute('192.168.5.0/24').mode, 'direct');
  const c = routerCommands(['192.168.5.0/24', 'fd7a:115c:a1e0:b1a:0:7:c0a8:0/120']);
  assert.match(c.windows, /set --advertise-routes=192\.168\.5\.0\/24,fd7a/);
  assert.match(c.linux, /ip_forward/);
});

test('política inclui só as sub-redes da própria rede', () => {
  const p = buildPolicy(
    [{ id: 1, name: 'loja-a', is_support: 0 }, { id: 2, name: 'loja-b', is_support: 0 }, { id: 3, name: 'suporte', is_support: 1 }],
    { 'loja-a': ['192.168.0.0/24', '0.0.0.0/0'], 'loja-b': [toVia(2, '192.168.0.0/24')] },
  );
  assert.deepEqual(p.grants[0], { src: ['loja-a@'], dst: ['loja-a@', '192.168.0.0/24'], ip: ['*'] });
  assert.deepEqual(p.grants[1].dst, ['loja-b@', 'fd7a:115c:a1e0:b1a:0:2:c0a8:0/120']);
  assert.deepEqual(p.grants[3], { src: ['suporte@'], dst: ['*'], ip: ['*'] });
});

test('política ignora rota 4via6 de outro site', () => {
  const p = buildPolicy(
    [{ id: 1, name: 'loja-a', is_support: 0 }, { id: 2, name: 'loja-b', is_support: 0 }],
    { 'loja-a': [toVia(1, '192.168.0.0/24'), toVia(2, '192.168.0.0/24')], 'loja-b': [toVia(2, '192.168.0.0/24')] },
  );
  assert.deepEqual(p.grants[0].dst, ['loja-a@', toVia(1, '192.168.0.0/24')]);
  assert.deepEqual(p.grants[1].dst, ['loja-b@', toVia(2, '192.168.0.0/24')]);
});

test('API de sub-redes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-'));
  const hs = createMockHeadscale();
  const { app, svc } = createApp({
    env: {
      HEADSCALE_URL: 'http://mock', HEADSCALE_API_KEY: 'x', LOGIN_SERVER: 'https://hs.x', PUBLIC_URL: 'http://vpn.x',
      ADMIN_PASSWORD: 'senha-muito-forte', SESSION_SECRET: 's',
    },
    db: openDb(dir), hs,
  });
  await svc.startupSync();
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  try {
    await req('POST', '/api/auth/login', { username: 'admin', password: 'senha-muito-forte' });
    const a = (await req('POST', '/api/admin/networks', { name: 'loja-a', password: 'abc123-senha' })).data;
    const b = (await req('POST', '/api/admin/networks', { name: 'loja-b', password: 'abc123-senha' })).data;
    const ja = (await req('POST', '/api/join', { network: 'loja-a', password: 'abc123-senha', hostname: 'servidor-a' })).data;
    const jb = (await req('POST', '/api/join', { network: 'loja-b', password: 'abc123-senha', hostname: 'servidor-b' })).data;
    const na = hs._registerWithKey(ja.authKey, 'servidor-a');
    const nb = hs._registerWithKey(jb.authKey, 'servidor-b');

    // loja A: modo direto
    let r = await req('POST', `/api/admin/members/${na.id}/routes`, { cidr: '192.168.0.1/24', mode: 'direct' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.route.route, '192.168.0.0/24');
    assert.match(r.data.commands.windows, /--advertise-routes=192\.168\.0\.0\/24$/);
    assert.equal(r.data.member.routes[0].approved, true);
    assert.equal(r.data.member.routes[0].advertised, false);

    // loja B com a mesma faixa em modo direto: conflito
    r = await req('POST', `/api/admin/members/${nb.id}/routes`, { cidr: '192.168.0.0/24', mode: 'direct' });
    assert.equal(r.status, 409);
    // modo sem conflito
    r = await req('POST', `/api/admin/members/${nb.id}/routes`, { cidr: '192.168.0.0/24', mode: 'via' });
    assert.equal(r.status, 201);
    assert.equal(r.data.route.route, toVia(b.id, '192.168.0.0/24'));
    assert.equal(r.data.route.howToAccess, `192-168-0-10-via-${b.id}`);

    // política: cada rede só com a sua sub-rede
    const pol = JSON.parse(hs.state.policy);
    assert.deepEqual(pol.grants.find((g) => g.src[0] === 'loja-a@').dst, ['loja-a@', '192.168.0.0/24']);
    assert.deepEqual(pol.grants.find((g) => g.src[0] === 'loja-b@').dst, ['loja-b@', toVia(b.id, '192.168.0.0/24')]);

    // máquina anuncia uma rota a mais; o painel mostra como pendente e aprova
    hs._advertise(na.id, ['192.168.0.0/24', '10.10.0.0/16']);
    r = await req('GET', `/api/admin/members/${na.id}/routes`);
    const pending = r.data.member.routes.find((x) => x.route === '10.10.0.0/16');
    assert.equal(pending.advertised, true);
    assert.equal(pending.approved, false);
    r = await req('PATCH', `/api/admin/members/${na.id}/routes`, { route: '10.10.0.0/16', approved: true });
    assert.equal(r.status, 200);
    assert.ok(JSON.parse(hs.state.policy).grants[0].dst.includes('10.10.0.0/16'));

    // remover a aprovação tira da política
    await req('PATCH', `/api/admin/members/${na.id}/routes`, { route: '192.168.0.0/24', approved: false });
    assert.ok(!JSON.parse(hs.state.policy).grants[0].dst.includes('192.168.0.0/24'));

    // visão geral conta as sub-redes
    const ov = (await req('GET', '/api/admin/networks')).data;
    assert.equal(ov.find((n) => n.name === 'loja-b').subnetCount, 1);
    assert.equal(ov.find((n) => n.name === 'loja-a').siteId, a.id);

    // remover a máquina tira as rotas da política
    await req('DELETE', `/api/admin/members/${nb.id}`);
    assert.deepEqual(JSON.parse(hs.state.policy).grants.find((g) => g.src[0] === 'loja-b@').dst, ['loja-b@']);
  } finally {
    server.close();
  }
});
