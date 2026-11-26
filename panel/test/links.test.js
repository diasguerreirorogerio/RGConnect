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
