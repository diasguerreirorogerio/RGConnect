import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const SENHA = 'senha-da-rede-1';

async function cenario() {
  const s = await startServer();
  await s.login();
  const a = (await s.req('POST', '/api/admin/networks', { name: 'loja-a', password: SENHA })).data;
  const b = (await s.req('POST', '/api/admin/networks', { name: 'loja-b', password: SENHA })).data;
  const chave = async (rede, body) => (await s.req('POST', `/api/admin/networks/${rede.id}/keys`, body)).data;
  return { s, a, b, chave };
}

test('lista só as chaves em massa ativas da rede, sem o valor e sem as de entrada automática', async () => {
  const { s, a, b, chave } = await cenario();
  try {
    const reuso = await chave(a, { hours: 48, reusable: true });
    await chave(a, { hours: 2, reusable: false });
    await chave(b, { hours: 24, reusable: true });
    // uma entrada normal por senha cria uma chave de uso único de 30 minutos: não é "em massa"
    await s.req('POST', '/api/join', { network: 'loja-a', password: SENHA, hostname: 'pc-novo' }, { admin: false });
    const r = await s.req('GET', `/api/admin/networks/${a.id}/keys`);
    assert.equal(r.status, 200);
    assert.equal(r.data.length, 2, 'só as duas chaves em massa da rede A');
    assert.deepEqual(r.data.map((k) => k.reusable).sort(), [false, true]);
    assert.ok(!JSON.stringify(r.data).includes(reuso.key), 'o valor da chave nunca aparece na lista');
    for (const k of r.data) assert.deepEqual(Object.keys(k).sort(), ['createdAt', 'expiresAt', 'id', 'reusable', 'used']);
    // ordenadas pela validade (a mais próxima de vencer primeiro)
    assert.ok(Date.parse(r.data[0].expiresAt) <= Date.parse(r.data[1].expiresAt));
  } finally { s.close(); }
});

test('revogar expira a chave na hora e some da lista; chave de outra rede dá 404', async () => {
  const { s, a, b, chave } = await cenario();
  try {
    await chave(a, { hours: 48, reusable: true });
    const kb = await chave(b, { hours: 24, reusable: true });
    const [ka] = (await s.req('GET', `/api/admin/networks/${a.id}/keys`)).data;
    const [kbList] = (await s.req('GET', `/api/admin/networks/${b.id}/keys`)).data;

    // não revoga a chave da rede B usando a rede A
    let r = await s.req('DELETE', `/api/admin/networks/${a.id}/keys/${kbList.id}`);
    assert.equal(r.status, 404);
    assert.equal((await s.req('GET', `/api/admin/networks/${b.id}/keys`)).data.length, 1, 'a chave de B segue ativa');

    r = await s.req('DELETE', `/api/admin/networks/${a.id}/keys/${ka.id}`);
    assert.equal(r.status, 200);
    assert.equal((await s.req('GET', `/api/admin/networks/${a.id}/keys`)).data.length, 0);
    const noHeadscale = s.hs.state.keys.find((k) => String(k.id) === ka.id);
    assert.ok(Date.parse(noHeadscale.expiration) <= Date.now(), 'no Headscale a chave expira agora');
    assert.ok(kb.key, 'a chave de B continua existindo');

    assert.equal((await s.req('DELETE', `/api/admin/networks/${a.id}/keys/99999`)).status, 404);
    assert.equal((await s.req('DELETE', `/api/admin/networks/999/keys/${ka.id}`)).status, 404);

    const audit = (await s.req('GET', '/api/admin/audit')).data.find((x) => x.action === 'key_revoke');
    assert.ok(audit, 'registrou a revogação');
    assert.equal(JSON.parse(audit.detail).key, ka.id);
  } finally { s.close(); }
});

test('chave de uso único já usada e chave expirada não aparecem', async () => {
  const { s, a, chave } = await cenario();
  try {
    await chave(a, { hours: 24, reusable: false });
    await chave(a, { hours: 24, reusable: true });
    // a de uso único é usada; a reutilizável vence
    const usada = s.hs.state.keys.find((k) => !k.reusable); usada.used = true;
    const vencida = s.hs.state.keys.find((k) => k.reusable); vencida.expiration = new Date(Date.now() - 1000).toISOString();
    assert.equal((await s.req('GET', `/api/admin/networks/${a.id}/keys`)).data.length, 0);
  } finally { s.close(); }
});

test('só administradores listam e revogam chaves', async () => {
  const { s, a, chave } = await cenario();
  try {
    await chave(a, { hours: 24, reusable: true });
    const [k] = (await s.req('GET', `/api/admin/networks/${a.id}/keys`)).data;
    await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao-1', role: 'tecnico' });
    const t = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'joao', password: 'senha-do-joao-1' }) });
    const cookie = t.headers.get('set-cookie').split(';')[0];
    const tech = (method, url) => fetch(s.base + url, { method, headers: { 'X-RGConnect': '1', Cookie: cookie } });
    assert.equal((await tech('GET', `/api/admin/networks/${a.id}/keys`)).status, 403);
    assert.equal((await tech('DELETE', `/api/admin/networks/${a.id}/keys/${k.id}`)).status, 403);
    assert.equal((await s.req('GET', `/api/admin/networks/${a.id}/keys`)).data.length, 1, 'nada foi revogado');
  } finally { s.close(); }
});
