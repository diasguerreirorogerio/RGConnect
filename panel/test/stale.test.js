import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const SENHA = 'senha-da-rede-1';
const diasAtras = (d) => new Date(Date.now() - d * 86400e3).toISOString();

async function cenario() {
  const s = await startServer();
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', password: SENHA })).data;
  const entra = async (rede, host) => {
    const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: host }, { admin: false })).data;
    return s.hs._registerWithKey(j.authKey, host);
  };
  const m = {
    velha: await entra('loja', 'pc-velha'),
    recente: await entra('loja', 'pc-recente'),
    online: await entra('loja', 'pc-online'),
    semData: await entra('loja', 'pc-sem-data'),
    deOutra: await entra('outra', 'pc-de-outra-rede'),
  };
  m.velha.online = false; m.velha.lastSeen = diasAtras(90);
  m.recente.online = false; m.recente.lastSeen = diasAtras(3);
  m.online.lastSeen = diasAtras(400); // online: nunca é antiga, mesmo com data velha
  m.semData.online = false; m.semData.lastSeen = '0001-01-01T00:00:00Z';
  m.deOutra.online = false; m.deOutra.lastSeen = diasAtras(200);
  return { s, net, outra, m };
}

// o mock devolve cópias dos nós: aplica as alterações de volta nos objetos originais
const sync = (s, m) => {
  for (const n of Object.values(m)) {
    const real = s.hs.state.nodes.find((x) => x.id === n.id);
    Object.assign(real, { online: n.online, lastSeen: n.lastSeen });
  }
};

test('lista só as máquinas da rede offline há pelo menos N dias', async () => {
  const { s, net, m } = await cenario();
  try {
    sync(s, m);
    let r = await s.req('GET', `/api/admin/networks/${net.id}/stale?days=30`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.machines.map((x) => x.name), ['pc-velha']);
    assert.ok(r.data.machines[0].daysOffline >= 89 && r.data.machines[0].daysOffline <= 91);
    assert.equal(r.data.machines[0].servesSubnets, false);
    // prazo menor pega também a recente? (3 dias: abaixo do mínimo de 7, então recusa)
    r = await s.req('GET', `/api/admin/networks/${net.id}/stale?days=3`);
    assert.equal(r.status, 400);
    r = await s.req('GET', `/api/admin/networks/${net.id}/stale?days=abc`);
    assert.equal(r.status, 400);
    r = await s.req('GET', `/api/admin/networks/${net.id}/stale?days=7`);
    assert.deepEqual(r.data.machines.map((x) => x.name), ['pc-velha']);
    // sem data confiável (0001-01-01) e online nunca entram
    assert.ok(!r.data.machines.some((x) => ['pc-sem-data', 'pc-online', 'pc-de-outra-rede'].includes(x.name)));
  } finally { s.close(); }
});

test('remove só o que foi escolhido e ainda está antigo; preserva quem voltou ao ar', async () => {
  const { s, net, m } = await cenario();
  try {
    sync(s, m);
    // a máquina antiga volta ao ar entre a busca e a remoção
    const velha = s.hs.state.nodes.find((n) => n.name === 'pc-velha');
    const lista = (await s.req('GET', `/api/admin/networks/${net.id}/stale?days=30`)).data.machines;
    assert.equal(lista.length, 1);
    velha.online = true;
    let r = await s.req('POST', `/api/admin/networks/${net.id}/stale/remove`, { days: 30, ids: [lista[0].id, m.recente.id, m.deOutra.id] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.removed, []);
    assert.equal(r.data.skipped.length, 3, 'voltou ao ar, não é antiga e é de outra rede: nenhuma removida');
    assert.equal(s.hs.state.nodes.length, 5);

    // agora offline de novo: remove
    velha.online = false;
    r = await s.req('POST', `/api/admin/networks/${net.id}/stale/remove`, { days: 30, ids: [lista[0].id] });
    assert.deepEqual(r.data.removed.map((x) => x.name), ['pc-velha']);
    assert.ok(!s.hs.state.nodes.some((n) => n.name === 'pc-velha'));
    assert.ok(s.hs.state.nodes.some((n) => n.name === 'pc-de-outra-rede'), 'outra rede intacta');

    const audit = (await s.req('GET', '/api/admin/audit')).data;
    const a = audit.find((x) => x.action === 'stale_cleanup' && JSON.parse(x.detail).removed.includes('pc-velha'));
    assert.ok(a, 'registrou na auditoria quem foi removido');
  } finally { s.close(); }
});

test('exige escolher máquinas e é só para administradores', async () => {
  const { s, net } = await cenario();
  try {
    let r = await s.req('POST', `/api/admin/networks/${net.id}/stale/remove`, { days: 30, ids: [] });
    assert.equal(r.status, 400);
    r = await s.req('POST', `/api/admin/networks/${net.id}/stale/remove`, { days: 30 });
    assert.equal(r.status, 400);
    assert.equal((await s.req('GET', '/api/admin/networks/999/stale?days=30')).status, 404);

    // técnico não pode listar nem remover
    await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao-1', role: 'tecnico' });
    const t = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'joao', password: 'senha-do-joao-1' }),
    });
    const cookie = t.headers.get('set-cookie').split(';')[0];
    const tech = (method, url, body) => fetch(s.base + url, {
      method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal((await tech('GET', `/api/admin/networks/${net.id}/stale?days=30`)).status, 403);
    assert.equal((await tech('POST', `/api/admin/networks/${net.id}/stale/remove`, { days: 30, ids: ['1'] })).status, 403);
  } finally { s.close(); }
});

test('máquina que serve sub-rede é sinalizada e a política é atualizada ao removê-la', async () => {
  const { s, net, m } = await cenario();
  try {
    sync(s, m);
    const velha = s.hs.state.nodes.find((n) => n.name === 'pc-velha');
    await s.hs.setApprovedRoutes(velha.id, ['192.168.7.0/24']);
    await s.req('POST', '/api/admin/policy/sync', {});
    assert.ok(JSON.parse(s.hs.state.policy).grants.find((g) => g.src[0] === 'loja@').dst.includes('192.168.7.0/24'));
    const r = (await s.req('GET', `/api/admin/networks/${net.id}/stale?days=30`)).data;
    assert.equal(r.machines[0].servesSubnets, true);
    await s.req('POST', `/api/admin/networks/${net.id}/stale/remove`, { days: 30, ids: [r.machines[0].id] });
    assert.ok(!JSON.parse(s.hs.state.policy).grants.find((g) => g.src[0] === 'loja@').dst.includes('192.168.7.0/24'));
  } finally { s.close(); }
});
