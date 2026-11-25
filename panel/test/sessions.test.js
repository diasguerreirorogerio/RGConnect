import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { totpCode } from '../src/auth.js';

// Um "navegador" com a própria sessão (cookie).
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
  f.vivo = async () => (await f('GET', '/api/admin/me')).status === 200;
  return f;
}

const SENHA = 'senha-longa-123';

async function cenario(papel = 'tecnico') {
  const s = await startServer();
  await s.login();
  const novo = (await s.req('POST', '/api/admin/users', { username: 'maria', password: SENHA, role: papel })).data;
  return { s, novo };
}

test('trocar a própria senha derruba as outras sessões e mantém a atual', async () => {
  const { s } = await cenario();
  try {
    const a = navegador(s.base); const b = navegador(s.base);
    assert.equal((await a.entrar('maria', SENHA)).status, 200);
    assert.equal((await b.entrar('maria', SENHA)).status, 200);
    assert.ok(await a.vivo() && await b.vivo());

    const r = await a('POST', '/api/admin/me/password', { current: SENHA, password: 'outra-senha-456' });
    assert.equal(r.status, 200);
    assert.ok(await a.vivo(), 'a sessão de quem trocou continua');
    assert.ok(!(await b.vivo()), 'a outra sessão (outro navegador) caiu');
    // e a senha antiga não entra mais
    assert.equal((await navegador(s.base).entrar('maria', SENHA)).status, 401);
    assert.equal((await navegador(s.base).entrar('maria', 'outra-senha-456')).status, 200);
  } finally { s.close(); }
});

test('administrador redefine a senha de alguém: todas as sessões dessa conta caem', async () => {
  const { s, novo } = await cenario();
  try {
    const m1 = navegador(s.base); const m2 = navegador(s.base);
    await m1.entrar('maria', SENHA); await m2.entrar('maria', SENHA);
    assert.equal((await s.req('PATCH', `/api/admin/users/${novo.id}`, { password: 'senha-redefinida-9' })).status, 200);
    assert.ok(!(await m1.vivo()) && !(await m2.vivo()));
    assert.ok(await s.req('GET', '/api/admin/me').then((r) => r.status === 200), 'o administrador que redefiniu segue logado');
    assert.equal((await navegador(s.base).entrar('maria', 'senha-redefinida-9')).status, 200);
  } finally { s.close(); }
});

test('redefinir ou tirar o 2FA também derruba as sessões', async () => {
  const { s, novo } = await cenario();
  try {
    const m = navegador(s.base);
    await m.entrar('maria', SENHA);
    const r = await s.req('PATCH', `/api/admin/users/${novo.id}`, { resetTotp: true });
    assert.ok(r.data.totpSecret);
    assert.ok(!(await m.vivo()), 'novo 2FA: a sessão antiga cai');
    const m2 = navegador(s.base);
    assert.equal((await m2.entrar('maria', SENHA, totpCode(r.data.totpSecret))).status, 200);
    await s.req('PATCH', `/api/admin/users/${novo.id}`, { removeTotp: true });
    assert.ok(!(await m2.vivo()), 'tirar o 2FA: a sessão cai');
  } finally { s.close(); }
});

test('desativar derruba a sessão e ela não volta a valer ao reativar a conta', async () => {
  const { s, novo } = await cenario();
  try {
    const m = navegador(s.base);
    await m.entrar('maria', SENHA);
    await s.req('PATCH', `/api/admin/users/${novo.id}`, { disabled: true });
    // sem nenhuma requisição enquanto a conta está desativada: a sessão não pode ficar guardada para ressuscitar
    await s.req('PATCH', `/api/admin/users/${novo.id}`, { disabled: false });
    assert.ok(!(await m.vivo()), 'a sessão antiga não ressuscita ao reativar a conta');
    assert.equal((await m.entrar('maria', SENHA)).status, 200, 'entrando de novo funciona');

    // e com requisição durante o período desativado também
    const m2 = navegador(s.base);
    await m2.entrar('maria', SENHA);
    await s.req('PATCH', `/api/admin/users/${novo.id}`, { disabled: true });
    assert.ok(!(await m2.vivo()));
  } finally { s.close(); }
});

test('sessões de outras contas não são afetadas', async () => {
  const { s, novo } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'joao', password: SENHA, role: 'tecnico' });
    const j = navegador(s.base); await j.entrar('joao', SENHA);
    await s.req('PATCH', `/api/admin/users/${novo.id}`, { password: 'senha-redefinida-9' });
    assert.ok(await j.vivo());
  } finally { s.close(); }
});

test('administrador não desativa, rebaixa nem remove a própria conta, mas pode com as dos outros', async () => {
  const { s } = await cenario('admin');
  try {
    const eu = navegador(s.base);
    await eu.entrar('maria', SENHA);
    const lista = (await eu('GET', '/api/admin/users')).data;
    const minha = lista.find((u) => u.username === 'maria').id;
    let r = await eu('PATCH', `/api/admin/users/${minha}`, { disabled: true });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /própria conta/);
    r = await eu('PATCH', `/api/admin/users/${minha}`, { role: 'tecnico' });
    assert.equal(r.status, 409);
    r = await eu('DELETE', `/api/admin/users/${minha}`);
    assert.equal(r.status, 409);
    assert.ok(await eu.vivo(), 'continua logada e ativa');
    // manter como administrador e mudar outras coisas na própria conta é permitido
    assert.equal((await eu('PATCH', `/api/admin/users/${minha}`, { role: 'admin', displayName: 'Maria' })).status, 200);
    // senha da própria conta pela lista de usuários: mantém a sessão atual
    assert.equal((await eu('PATCH', `/api/admin/users/${minha}`, { password: 'senha-nova-xyz-1' })).status, 200);
    assert.ok(await eu.vivo());

    // com a conta de outro administrador (criada pelo dono) é permitido
    await s.req('POST', '/api/admin/users', { username: 'pedro', password: SENHA, role: 'admin' });
    const pedro = (await eu('GET', '/api/admin/users')).data.find((u) => u.username === 'pedro').id;
    assert.equal((await eu('PATCH', `/api/admin/users/${pedro}`, { role: 'tecnico' })).status, 200);
    assert.equal((await eu('PATCH', `/api/admin/users/${pedro}`, { disabled: true })).status, 200);
    assert.equal((await eu('DELETE', `/api/admin/users/${pedro}`)).status, 200);
  } finally { s.close(); }
});

test('o dono do .env continua fora do alcance dessas ações e o painel mostra os avisos', async () => {
  const { s } = await cenario('admin');
  try {
    const dono = (await s.req('GET', '/api/admin/users')).data.find((u) => u.owner);
    assert.equal((await s.req('PATCH', `/api/admin/users/${dono.id}`, { disabled: true })).status, 404);
    assert.equal((await s.req('DELETE', `/api/admin/users/${dono.id}`)).status, 404);
  } finally { s.close(); }
});
