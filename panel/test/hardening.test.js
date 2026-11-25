import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { toVia } from '../src/routes.js';
import { totpCode, totpStep } from '../src/auth.js';

const SENHA = 'senha-da-rede-1';

test('senha da rede exige 10 caracteres (criar e trocar)', async () => {
  const { req, login, close } = await startServer();
  try {
    await login();
    let r = await req('POST', '/api/admin/networks', { name: 'loja', password: '123456789' });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /10 caracteres/);
    r = await req('POST', '/api/admin/networks', { name: 'loja', password: '1234567890' });
    assert.equal(r.status, 201);
    r = await req('PATCH', `/api/admin/networks/${r.data.id}`, { password: 'curta' });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /10 caracteres/);
  } finally { close(); }
});

test('rede de suporte exige aprovação por padrão; rede comum não', async () => {
  const { req, login, close } = await startServer();
  try {
    await login();
    const sup = (await req('POST', '/api/admin/networks', { name: 'suporte', password: SENHA, isSupport: true })).data;
    const loja = (await req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
    const livre = (await req('POST', '/api/admin/networks', { name: 'suporte2', password: SENHA, isSupport: true, requireApproval: false })).data;
    assert.equal(sup.requireApproval, true);
    assert.equal(loja.requireApproval, false);
    assert.equal(livre.requireApproval, false);
    const r = await req('POST', '/api/join', { network: 'suporte', password: SENHA, hostname: 'tecnico01' }, { admin: false });
    assert.equal(r.status, 202);
    assert.equal(r.data.pending, true);
  } finally { close(); }
});

test('senhas erradas de IPs diferentes travam a rede, mas convite e outras redes seguem', async () => {
  const { req, login, close } = await startServer({ TRUST_PROXY: '1' });
  try {
    await login();
    const loja = (await req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
    await req('POST', '/api/admin/networks', { name: 'outra', password: SENHA });
    const inv = (await req('POST', `/api/admin/networks/${loja.id}/invites`, {})).data;
    const from = (i) => ({ admin: false, headers: { 'X-Forwarded-For': `203.0.113.${i}` } });
    for (let i = 1; i <= 10; i++) {
      const r = await req('POST', '/api/join', { network: 'loja', password: 'errada', hostname: 'pc' }, from(i));
      assert.equal(r.status, 403);
    }
    // 11ª tentativa, de outro IP, mesmo com a senha certa: bloqueada.
    let r = await req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'pc' }, from(99));
    assert.equal(r.status, 429);
    // maiúsculas e espaços não furam o limite
    r = await req('POST', '/api/join', { network: ' LOJA ', password: SENHA, hostname: 'pc' }, from(98));
    assert.equal(r.status, 429);
    // convite e outras redes não são afetados
    r = await req('POST', '/api/join', { invite: inv.code, hostname: 'pc-convite' }, from(97));
    assert.equal(r.status, 200);
    r = await req('POST', '/api/join', { network: 'outra', password: SENHA, hostname: 'pc2' }, from(96));
    assert.equal(r.status, 200);
  } finally { close(); }
});

test('painel recusa aprovar rota 4via6 de outro site', async () => {
  const { req, login, hs, close } = await startServer();
  try {
    await login();
    const a = (await req('POST', '/api/admin/networks', { name: 'loja-a', password: SENHA })).data;
    const b = (await req('POST', '/api/admin/networks', { name: 'loja-b', password: SENHA })).data;
    const ja = (await req('POST', '/api/join', { network: 'loja-a', password: SENHA, hostname: 'srv-a' }, { admin: false })).data;
    const na = hs._registerWithKey(ja.authKey, 'srv-a');
    const alheia = toVia(b.id, '192.168.0.0/24');
    const propria = toVia(a.id, '192.168.0.0/24');
    hs._advertise(na.id, [alheia, propria]);

    let r = await req('PATCH', `/api/admin/members/${na.id}/routes`, { route: alheia, approved: true });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /não é o da rede/);
    assert.ok(!JSON.parse(hs.state.policy).grants.find((g) => g.src[0] === 'loja-a@').dst.includes(alheia));

    r = await req('PATCH', `/api/admin/members/${na.id}/routes`, { route: propria, approved: true });
    assert.equal(r.status, 200);
    assert.ok(JSON.parse(hs.state.policy).grants.find((g) => g.src[0] === 'loja-a@').dst.includes(propria));
  } finally { close(); }
});

test('rota 4via6 de outro site aprovada direto no Headscale não entra na política', async () => {
  const { req, login, hs, close } = await startServer();
  try {
    await login();
    const a = (await req('POST', '/api/admin/networks', { name: 'loja-a', password: SENHA })).data;
    const b = (await req('POST', '/api/admin/networks', { name: 'loja-b', password: SENHA })).data;
    const ja = (await req('POST', '/api/join', { network: 'loja-a', password: SENHA, hostname: 'srv-a' }, { admin: false })).data;
    const na = hs._registerWithKey(ja.authKey, 'srv-a');
    const alheia = toVia(b.id, '10.0.0.0/24');
    await hs.setApprovedRoutes(na.id, [alheia]);
    await req('POST', '/api/admin/policy/sync', {});
    assert.deepEqual(JSON.parse(hs.state.policy).grants.find((g) => g.src[0] === 'loja-a@').dst, ['loja-a@']);
    assert.ok(a.id !== b.id);
  } finally { close(); }
});

test('sem TRUST_PROXY o cabeçalho X-Forwarded-For é ignorado (não dá para fugir do limite)', async () => {
  const { req, close } = await startServer();
  try {
    const bad = (i) => req('POST', '/api/auth/login', { username: 'admin', password: 'errada' },
      { admin: false, headers: { 'X-Forwarded-For': `203.0.113.${i}` } });
    for (let i = 1; i <= 10; i++) assert.equal((await bad(i)).status, 401);
    assert.equal((await bad(99)).status, 429);
  } finally { close(); }
});

test('totpStep identifica a janela do código', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const t = 1_700_000_000_000;
  const step = Math.floor(t / 1000 / 30);
  assert.equal(totpStep(secret, totpCode(secret, t), t), step);
  assert.equal(totpStep(secret, totpCode(secret, t + 30000), t), step + 1);
  assert.equal(totpStep(secret, totpCode(secret, t - 30000), t), step - 1);
  assert.equal(totpStep(secret, totpCode(secret, t + 90000), t), null);
  assert.equal(totpStep(secret, 'abc', t), null);
});

test('código TOTP do dono não vale duas vezes', async () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const { req, close } = await startServer({ ADMIN_TOTP_SECRET: secret });
  try {
    const login = (totp, password = 'senha-muito-forte') => req('POST', '/api/auth/login', { username: 'admin', password, totp });
    const code = totpCode(secret);
    // senha errada com código certo: não consome o código
    assert.equal((await login(code, 'errada')).status, 401);
    assert.equal((await login(code)).status, 200);
    // mesmo código de novo (por exemplo, visto por cima do ombro): recusado
    const again = await login(code);
    assert.equal(again.status, 401);
    assert.equal(again.data.needTotp, true);
    assert.match(again.data.error, /já foi usado/);
    // um código de passo anterior também não volta
    assert.equal((await login(totpCode(secret, Date.now() - 30000))).status, 401);
    // o próximo passo ainda é aceito
    assert.equal((await login(totpCode(secret, Date.now() + 30000))).status, 200);
  } finally { close(); }
});

test('código TOTP de técnico não vale duas vezes', async () => {
  const { req, login, close } = await startServer();
  try {
    await login();
    const created = (await req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao-1', totp: true })).data;
    const code = totpCode(created.totpSecret);
    const tryLogin = (totp) => req('POST', '/api/auth/login', { username: 'joao', password: 'senha-do-joao-1', totp });
    assert.equal((await tryLogin(code)).status, 200);
    assert.equal((await tryLogin(code)).status, 401);
  } finally { close(); }
});
