import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { buildPolicy } from '../src/policy.js';
import { toVia } from '../src/routes.js';

const SENHA = 'senha-da-rede-1';
const mk = (req, name, extra = {}) => req('POST', '/api/admin/networks', { name, password: SENHA, ...extra }).then((r) => r.data);
const grants = (hs) => JSON.parse(hs.state.policy).grants;
const has = (hs, src, dst) => grants(hs).some((g) => g.src.join() === `${src}@` && g.dst.includes(dst));

test('política: ligação libera só um sentido e leva as sub-redes da rede de destino', () => {
  const nets = [{ id: 1, name: 'nca', is_support: 0 }, { id: 2, name: 'rederogerio', is_support: 0 }, { id: 3, name: 'outra', is_support: 0 }];
  const p = buildPolicy(nets, { nca: ['192.168.0.0/24', toVia(1, '10.0.0.0/24'), toVia(3, '10.0.0.0/24')] }, [{ from: 'rederogerio', to: 'nca' }]);
  assert.deepEqual(p.grants[3], { src: ['rederogerio@'], dst: ['nca@', '192.168.0.0/24', toVia(1, '10.0.0.0/24')], ip: ['*'] });
  assert.equal(p.grants.length, 4, 'nada para a rede "outra" nem de volta para a rederogerio');
});

test('política ignora ligação inválida: rede inexistente, consigo mesma, repetida ou de rede de suporte', () => {
  const nets = [{ id: 1, name: 'a', is_support: 0 }, { id: 2, name: 'sup', is_support: 1 }];
  const p = buildPolicy(nets, {}, [{ from: 'a', to: 'x' }, { from: 'a', to: 'a' }, { from: 'sup', to: 'a' }, { from: 'a', to: 'sup' }, { from: 'a', to: 'sup' }]);
  assert.equal(p.grants.filter((g) => g.src[0] === 'a@').length, 2, 'a→sup entra uma vez só');
  assert.ok(!p.grants.some((g) => g.src[0] === 'sup@' && g.dst[0] === 'a@' && g.dst.length === 1 && p.grants.indexOf(g) > 2));
});

test('criar ligação de um sentido aplica a política, registra e avisa; sem ela, isolado', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    const nca = await mk(req, 'nca');
    const rr = await mk(req, 'rederogerio');
    assert.ok(!has(hs, 'rederogerio', 'nca@'), 'isoladas antes');

    const r = await req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id });
    assert.equal(r.status, 201);
    assert.equal(r.data.links.length, 1);
    assert.ok(has(hs, 'rederogerio', 'nca@'), 'rederogerio inicia conexões na nca');
    assert.ok(!has(hs, 'nca', 'rederogerio@'), 'a nca não inicia para a rederogerio');

    const list = (await req('GET', '/api/admin/links')).data;
    assert.equal(list.length, 1);
    assert.equal(list[0].from.name, 'rederogerio');
    assert.equal(list[0].to.name, 'nca');
    assert.equal(list[0].createdBy, 'admin');

    const audit = (await req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((a) => a.action === 'link_create' && /rederogerio/.test(a.detail) && /nca/.test(a.detail)));

    assert.match(JSON.stringify((await req('GET', '/api/admin/policy')).data), /rederogerio@/);
  } finally { close(); }
});

test('nos dois sentidos cria duas ligações; repetir dá 409; só a que falta é criada', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    const a = await mk(req, 'rede-a');
    const b = await mk(req, 'rede-b');
    let r = await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id, both: true });
    assert.equal(r.status, 201);
    assert.equal(r.data.links.length, 2);
    assert.ok(has(hs, 'rede-a', 'rede-b@') && has(hs, 'rede-b', 'rede-a@'));
    r = await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id, both: true });
    assert.equal(r.status, 409);
    // remove a volta e pede os dois sentidos de novo: cria só a que falta
    const volta = (await req('GET', '/api/admin/links')).data.find((l) => l.from.name === 'rede-b');
    assert.equal((await req('DELETE', `/api/admin/links/${volta.id}`)).status, 200);
    r = await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id, both: true });
    assert.equal(r.data.links.length, 1);
    assert.equal(r.data.links[0].from.name, 'rede-b');
  } finally { close(); }
});

test('remover a ligação volta ao isolamento; redes iguais ou inexistentes são recusadas', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    const a = await mk(req, 'rede-a');
    const b = await mk(req, 'rede-b');
    assert.equal((await req('POST', '/api/admin/links', { fromId: a.id, toId: a.id })).status, 400);
    assert.equal((await req('POST', '/api/admin/links', { fromId: a.id, toId: 999 })).status, 404);
    const l = (await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id })).data.links[0];
    assert.ok(has(hs, 'rede-a', 'rede-b@'));
    assert.equal((await req('DELETE', `/api/admin/links/${l.id}`)).status, 200);
    assert.ok(!has(hs, 'rede-a', 'rede-b@'), 'isoladas de novo');
    assert.equal((await req('DELETE', `/api/admin/links/${l.id}`)).status, 404);
    const audit = (await req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'link_delete'));
  } finally { close(); }
});

test('excluir uma das redes apaga as ligações dela e tira a regra da política', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    const a = await mk(req, 'rede-a');
    const b = await mk(req, 'rede-b');
    await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id, both: true });
    await req('DELETE', `/api/admin/networks/${b.id}`);
    assert.deepEqual((await req('GET', '/api/admin/links')).data, []);
    assert.ok(!grants(hs).some((g) => g.dst.includes('rede-b@')));
  } finally { close(); }
});

test('se o Headscale recusa a política, a ligação não fica gravada', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    const a = await mk(req, 'rede-a');
    const b = await mk(req, 'rede-b');
    const orig = hs.setPolicy;
    hs.setPolicy = async () => { throw new Error('headscale fora do ar'); };
    const r = await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id, both: true });
    assert.ok(r.status >= 400);
    hs.setPolicy = orig;
    assert.deepEqual((await req('GET', '/api/admin/links')).data, [], 'nada gravado');
  } finally { close(); }
});

test('técnico não vê nem mexe nas ligações; sem login, 401', async () => {
  const { req, login, close } = await startServer();
  try {
    assert.equal((await req('GET', '/api/admin/links')).status, 401);
    await login();
    const a = await mk(req, 'rede-a');
    const b = await mk(req, 'rede-b');
    await req('POST', '/api/admin/users', { username: 'tec', password: 'senha-do-tecnico-1', role: 'tecnico' });
    await req('POST', '/api/auth/logout');
    await req('POST', '/api/auth/login', { username: 'tec', password: 'senha-do-tecnico-1' });
    assert.equal((await req('GET', '/api/admin/links')).status, 403);
    assert.equal((await req('POST', '/api/admin/links', { fromId: a.id, toId: b.id })).status, 403);
    assert.equal((await req('DELETE', '/api/admin/links/1')).status, 403);
  } finally { close(); }
});

// ---------- ligação só para algumas máquinas da rede de origem ----------

async function comMaquinas() {
  const s = await startServer();
  await s.login();
  const rr = await mk(s.req, 'rederogerio');
  const nca = await mk(s.req, 'nca');
  const entra = async (rede, host) => {
    const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: host }, { admin: false })).data;
    return s.hs._registerWithKey(j.authKey, host);
  };
  const vps = await entra('rederogerio', 'vps');
  const pc = await entra('rederogerio', 'pc-rogerio');
  await entra('nca', 'pc-nca');
  return { s, rr, nca, vps, pc };
}
const srcs = (hs) => grants(hs).filter((g) => g.dst.includes('nca@') && !g.src.includes('nca@')).map((g) => g.src);

test('ligação só com o PC: a VPS não entra na regra, então não aparece na nca', async () => {
  const { s, rr, nca, vps, pc } = await comMaquinas();
  try {
    const r = await s.req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id, machines: [pc.id] });
    assert.equal(r.status, 201);
    assert.deepEqual(r.data.links[0].machines, [{ id: pc.id, name: 'pc-rogerio' }]);
    const g = grants(s.hs).find((x) => x.dst.includes('nca@') && !x.src.includes('nca@'));
    assert.deepEqual(g.src, [...pc.ipAddresses].sort(), 'só os IPs do PC');
    assert.ok(!JSON.stringify(g.src).includes(vps.ipAddresses[0]), 'a VPS fica de fora');
    const list = (await s.req('GET', '/api/admin/links')).data;
    assert.deepEqual(list[0].machines, [{ id: pc.id, name: 'pc-rogerio' }]);
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((a) => a.action === 'link_create' && /pc-rogerio/.test(a.detail)));
  } finally { s.close(); }
});

test('máquinas escolhidas: validação (rede errada, vazio, dois sentidos) e remoção da máquina', async () => {
  const { s, rr, nca, vps, pc } = await comMaquinas();
  try {
    const ncaPc = s.hs.state.nodes.find((n) => n.name === 'pc-nca');
    assert.equal((await s.req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id, machines: [ncaPc.id] })).status, 404, 'máquina de outra rede');
    assert.equal((await s.req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id, machines: [] })).status, 400);
    assert.equal((await s.req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id, machines: [pc.id], both: true })).status, 400);
    assert.deepEqual((await s.req('GET', '/api/admin/links')).data, [], 'nada gravado nos erros');

    await s.req('POST', '/api/admin/links', { fromId: rr.id, toId: nca.id, machines: [pc.id] });
    // a máquina escolhida sai da rede: a ligação não libera ninguém (não vira "todas")
    await s.req('DELETE', `/api/admin/members/${pc.id}`);
    await s.req('POST', '/api/admin/policy/sync');
    assert.deepEqual(srcs(s.hs), [], 'sem máquina escolhida, sem regra');
    assert.equal((await s.req('GET', '/api/admin/links')).data[0].machines[0].name, '(removida)');
    assert.ok(vps);
  } finally { s.close(); }
});

test('política: srcIps vazio não libera nada; sem srcIps vale a rede toda', () => {
  const nets = [{ id: 1, name: 'a', is_support: 0 }, { id: 2, name: 'b', is_support: 0 }];
  assert.equal(buildPolicy(nets, {}, [{ from: 'a', to: 'b', srcIps: [] }]).grants.length, 2);
  const p = buildPolicy(nets, {}, [{ from: 'a', to: 'b', srcIps: ['100.64.0.2', '100.64.0.2', 'fd7a::2'] }]);
  assert.deepEqual(p.grants[2].src, ['100.64.0.2', 'fd7a::2']);
  assert.deepEqual(buildPolicy(nets, {}, [{ from: 'a', to: 'b' }]).grants[2].src, ['a@']);
});
