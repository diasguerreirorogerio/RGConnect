import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

const SENHA = 'senha-da-rede-1';
const mk = (req, name, extra = {}) => req('POST', '/api/admin/networks', { name, password: SENHA, ...extra }).then((r) => r.data);

async function cenario() {
  const s = await startServer();
  await s.login();
  const entra = async (rede, host) => {
    const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: host }, { admin: false })).data;
    return s.hs._registerWithKey(j.authKey, host);
  };
  return { s, entra };
}
const mapa = async (s) => (await s.req('GET', '/api/admin/access-map')).data;
const par = (e) => `${e.from.name}>${e.to.name}`;

// Lê a política do Headscale e devolve os pares "origem>destino" entre redes diferentes que ela libera (só rede inteira ou "*").
function paresDaPolitica(policy, redes) {
  const out = new Set();
  for (const g of JSON.parse(policy).grants) {
    const src = g.src.filter((x) => x.endsWith('@')).map((x) => x.slice(0, -1));
    if (!src.length) continue;   // origem por IP (algumas máquinas): comparada à parte
    const dst = g.dst.includes('*') ? redes : g.dst.filter((x) => x.endsWith('@')).map((x) => x.slice(0, -1));
    for (const a of src) for (const b of dst) if (a !== b) out.add(`${a}>${b}`);
  }
  return out;
}

test('sem ligações todas as redes aparecem isoladas; rede de suporte aparece alcançando todas', async () => {
  const { s } = await cenario();
  try {
    await mk(s.req, 'nca'); await mk(s.req, 'rederogerio');
    let m = await mapa(s);
    assert.deepEqual(m.networks.map((n) => n.name).sort(), ['nca', 'rederogerio']);
    assert.deepEqual(m.edges, []);
    await mk(s.req, 'tecnicos', { isSupport: true });
    m = await mapa(s);
    assert.deepEqual(m.edges.map(par).sort(), ['tecnicos>nca', 'tecnicos>rederogerio']);
    assert.ok(m.edges.every((e) => e.kind === 'suporte' && e.machines === null && e.active));
    assert.equal(m.networks.find((n) => n.name === 'tecnicos').isSupport, true);
  } finally { s.close(); }
});

test('ligações: um sentido, os dois, e só algumas máquinas (com os nomes)', async () => {
  const { s, entra } = await cenario();
  try {
    const nca = await mk(s.req, 'nca'); const rr = await mk(s.req, 'rederogerio'); const loja = await mk(s.req, 'loja');
    await entra('rederogerio', 'vps'); const pc = await entra('rederogerio', 'pc-rogerio'); await entra('nca', 'pc-nca');
    await s.req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id, machines: [pc.id] });
    await s.req('POST', '/api/admin/links', { fromId: loja.id, toId: nca.id, both: true });
    const m = await mapa(s);
    assert.deepEqual(m.edges.map(par).sort(), ['loja>nca', 'nca>loja', 'rederogerio>nca']);
    const e = m.edges.find((x) => par(x) === 'rederogerio>nca');
    assert.deepEqual({ kind: e.kind, machines: e.machines, active: e.active }, { kind: 'ligacao', machines: ['pc-rogerio'], active: true });
    assert.equal(m.edges.find((x) => par(x) === 'loja>nca').machines, null, 'ligação da rede inteira');
    assert.equal(m.networks.find((n) => n.name === 'rederogerio').machineCount, 2);
    assert.equal(m.networks.find((n) => n.name === 'loja').machineCount, 0);
  } finally { s.close(); }
});

test('ligação de rede de suporte é ignorada (como na política); máquinas que saíram deixam a ligação "sem efeito"', async () => {
  const { s, entra } = await cenario();
  try {
    const sup = await mk(s.req, 'tecnicos', { isSupport: true }); const a = await mk(s.req, 'rede-a');
    await s.req('POST', '/api/admin/links', { fromId: sup.id, toId: a.id });
    let m = await mapa(s);
    assert.deepEqual(m.edges.map((e) => e.kind), ['suporte'], 'a ligação saindo do suporte não vira uma segunda aresta');

    const b = await mk(s.req, 'rede-b'); const pc = await entra('rede-b', 'pc-b');
    await s.req('POST', '/api/admin/links', { fromId: b.id, toId: a.id, machines: [pc.id] });
    await s.req('DELETE', `/api/admin/members/${pc.id}`);
    m = await mapa(s);
    const e = m.edges.find((x) => par(x) === 'rede-b>rede-a');
    assert.equal(e.active, false);
    assert.deepEqual(e.machines, ['(removida)']);
  } finally { s.close(); }
});

test('o mapa bate com a política que está no Headscale (a mesma verdade)', async () => {
  const { s, entra } = await cenario();
  try {
    const sup = await mk(s.req, 'tecnicos', { isSupport: true });
    const a = await mk(s.req, 'rede-a'); const b = await mk(s.req, 'rede-b'); const c = await mk(s.req, 'rede-c');
    await entra('rede-b', 'pc-b');
    await s.req('POST', '/api/admin/links', { fromId: a.id, toId: b.id });                 // um sentido
    await s.req('POST', '/api/admin/links', { fromId: b.id, toId: c.id, both: true });     // dois sentidos
    await s.req('POST', '/api/admin/links', { fromId: c.id, toId: sup.id });               // para a rede de suporte
    const m = await mapa(s);
    const redes = m.networks.map((n) => n.name);
    const daPolitica = paresDaPolitica(s.hs.state.policy, redes);
    const doMapa = new Set(m.edges.filter((e) => e.active && !e.machines).map(par));
    assert.deepEqual([...doMapa].sort(), [...daPolitica].sort());
    assert.ok(doMapa.has('tecnicos>rede-a') && doMapa.has('rede-a>rede-b') && doMapa.has('rede-c>tecnicos'));
    assert.ok(!doMapa.has('rede-b>rede-a'), 'a volta não está liberada');
  } finally { s.close(); }
});

test('ligação só de algumas máquinas aparece no mapa com as mesmas máquinas que a política libera (por IP)', async () => {
  const { s, entra } = await cenario();
  try {
    const a = await mk(s.req, 'rede-a'); const b = await mk(s.req, 'rede-b');
    await entra('rede-a', 'vps'); const pc = await entra('rede-a', 'pc');
    await s.req('POST', '/api/admin/links', { fromId: a.id, toId: b.id, machines: [pc.id] });
    const m = await mapa(s);
    assert.deepEqual(m.edges[0].machines, ['pc']);
    const g = JSON.parse(s.hs.state.policy).grants.find((x) => x.dst.includes('rede-b@') && !x.src.includes('rede-b@'));
    assert.deepEqual(g.src, [...pc.ipAddresses].sort());
  } finally { s.close(); }
});

test('só administrador vê o mapa; sem login, 401', async () => {
  const { s } = await cenario();
  try {
    await mk(s.req, 'rede-a');
    await s.req('POST', '/api/admin/users', { username: 'tec', password: 'senha-do-tecnico-1', role: 'tecnico' });
    await s.req('POST', '/api/admin/logout');
    assert.equal((await s.req('GET', '/api/admin/access-map')).status, 401);
    await s.req('POST', '/api/auth/login', { username: 'tec', password: 'senha-do-tecnico-1' });
    assert.equal((await s.req('GET', '/api/admin/access-map')).status, 403);
  } finally { s.close(); }
});
