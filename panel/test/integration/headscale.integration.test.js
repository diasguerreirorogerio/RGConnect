// Testes de integração contra um Headscale DE VERDADE (a mesma versão de produção, em contêiner no CI).
// Os outros testes do painel usam um Headscale simulado; estes conferem que o simulador reflete o comportamento real.
//
// Só rodam com HEADSCALE_URL e HEADSCALE_API_KEY definidos (veja .github/workflows/integration.yml);
// sem eles, são pulados. Localmente:  npm run test:integration
//
// Limite: não há máquinas reais (precisaria do cliente Tailscale), então o que depende de nós de verdade
// (online/lastSeen, renomear, remover, rotas anunciadas) segue coberto só pelo simulador.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createHeadscale } from '../../src/headscale.js';
import { createService } from '../../src/service.js';
import { openDb } from '../../src/db.js';
import { buildPolicy, policyToString, normalizePorts } from '../../src/policy.js';
import { toVia } from '../../src/routes.js';

const URL_ = process.env.HEADSCALE_URL;
const KEY = process.env.HEADSCALE_API_KEY;
const skip = !URL_ || !KEY ? 'defina HEADSCALE_URL e HEADSCALE_API_KEY para rodar contra um Headscale real' : false;

const rnd = Math.random().toString(36).slice(2, 8);
const name = (p) => `${p}-${rnd}`;

describe('Headscale real', { skip }, () => {
  const hs = skip ? null : createHeadscale({ baseUrl: URL_, apiKey: KEY });
  const criados = [];          // usuários criados, para limpar no fim
  after(async () => {
    for (const id of criados) { try { await hs.deleteUser(id); } catch { /* já removido ou com chaves */ } }
  });

  test('saúde e autenticação', async () => {
    assert.equal((await hs.health()).databaseConnectivity, true);
    // a tela de saúde do servidor mostra a versão (rota /version, sem a chave da API)
    assert.match(String((await hs.version()).version), /^v?\d+\.\d+/);
    const ruim = createHeadscale({ baseUrl: URL_, apiKey: 'hskey-api-invalida' });
    await assert.rejects(() => ruim.listUsers(), (e) => e.status === 401 || e.status === 403 || /unauthorized|denied|key/i.test(e.message));
  });

  test('usuários: criar, listar, duplicado dá erro', async () => {
    const n = name('it-user');
    const u = await hs.createUser(n, 'Rede de teste');
    criados.push(u.id);
    assert.equal(u.name, n);
    assert.ok(u.id, 'id vem como texto numérico');
    assert.equal(typeof u.id, 'string');
    assert.ok((await hs.listUsers()).some((x) => x.name === n));
    await assert.rejects(() => hs.createUser(n, 'de novo'), /./, 'nome repetido é recusado');
  });

  test('chaves de pré-autenticação: campos reais, valor mascarado na lista, expirar', async () => {
    const u = await hs.createUser(name('it-key'), 'Chaves');
    criados.push(u.id);
    const exp = new Date(Date.now() + 48 * 3600e3);
    const k = await hs.createPreAuthKey({ userId: u.id, reusable: true, expiresAt: exp });
    assert.match(k.key, /^hskey-auth-/, 'o valor completo só vem na criação');
    assert.equal(k.reusable, true);
    assert.equal(k.used, false);
    assert.ok(k.createdAt && k.expiration, 'createdAt e expiration existem (a lista de chaves do painel depende disso)');
    assert.equal(k.user.name, u.name);

    const lista = (await hs.listPreAuthKeys()).filter((x) => x.user?.name === u.name);
    assert.equal(lista.length, 1);
    assert.ok(lista[0].key.endsWith('***') && lista[0].key !== k.key, 'na lista a chave vem mascarada');
    assert.equal(String(lista[0].id), String(k.id));

    await hs.expirePreAuthKey(k.id);
    const depois = (await hs.listPreAuthKeys()).find((x) => String(x.id) === String(k.id));
    assert.ok(Date.parse(depois.expiration) <= Date.now(), 'expirar muda a validade para agora');
    assert.equal(depois.reusable, true);
  });

  test('política: aceita o que o painel gera (grants, rede de suporte, sub-redes e 4via6) e devolve igual', async () => {
    const a = await hs.createUser(name('it-pol-a'), 'A'); const b = await hs.createUser(name('it-pol-b'), 'B');
    const sup = await hs.createUser(name('it-pol-s'), 'Suporte');
    criados.push(a.id, b.id, sup.id);
    const redes = [
      { id: 1, name: a.name, is_support: 0 }, { id: 2, name: b.name, is_support: 0 }, { id: 3, name: sup.name, is_support: 1 },
    ];
    const policy = policyToString(buildPolicy(redes, {
      [a.name]: ['192.168.7.0/24', toVia(1, '192.168.7.0/24')], [b.name]: [toVia(2, '10.0.0.0/24')],
    }));
    await hs.setPolicy(policy);
    const lida = await hs.getPolicy();
    assert.deepEqual(JSON.parse(lida), JSON.parse(policy), 'o Headscale guarda a política como enviada');
  });

  test('política com rota 4via6 e IPv4 duplicado entre redes é aceita (lojas com a mesma faixa)', async () => {
    const a = await hs.createUser(name('it-via-a'), 'A'); const b = await hs.createUser(name('it-via-b'), 'B');
    criados.push(a.id, b.id);
    const policy = policyToString(buildPolicy(
      [{ id: 10, name: a.name, is_support: 0 }, { id: 11, name: b.name, is_support: 0 }],
      { [a.name]: [toVia(10, '192.168.0.0/24')], [b.name]: [toVia(11, '192.168.0.0/24')] },
    ));
    await hs.setPolicy(policy);
    assert.deepEqual(JSON.parse(await hs.getPolicy()).grants.map((g) => g.dst.length), [2, 2]);
  });

  test('política com ligações entre redes (um e dois sentidos) é aceita e devolvida igual', async () => {
    const a = await hs.createUser(name('it-lnk-a'), 'A'); const b = await hs.createUser(name('it-lnk-b'), 'B');
    criados.push(a.id, b.id);
    const policy = policyToString(buildPolicy(
      [{ id: 20, name: a.name, is_support: 0 }, { id: 21, name: b.name, is_support: 0 }],
      { [b.name]: [toVia(21, '10.1.0.0/24')] },
      [{ from: a.name, to: b.name }],
    ));
    await hs.setPolicy(policy);
    const grants = JSON.parse(await hs.getPolicy()).grants;
    assert.deepEqual(grants.at(-1), { src: [`${a.name}@`], dst: [`${b.name}@`, toVia(21, '10.1.0.0/24')], ip: ['*'] });
    assert.equal(grants.length, 3);
  });

  test('política com ligação só de algumas máquinas (src por IP) é aceita e devolvida igual', async () => {
    const a = await hs.createUser(name('it-ip-a'), 'A'); const b = await hs.createUser(name('it-ip-b'), 'B');
    criados.push(a.id, b.id);
    const policy = policyToString(buildPolicy(
      [{ id: 30, name: a.name, is_support: 0 }, { id: 31, name: b.name, is_support: 0 }], {},
      [{ from: a.name, to: b.name, srcIps: ['100.64.0.7', 'fd7a:115c:a1e0::7'] }],
    ));
    await hs.setPolicy(policy);
    const grants = JSON.parse(await hs.getPolicy()).grants;
    assert.deepEqual(grants.at(-1), { src: ['100.64.0.7', 'fd7a:115c:a1e0::7'], dst: [`${b.name}@`], ip: ['*'] });
  });

  test('política com a regra do backup do banco (IP da loja -> IP do VPS, só tcp:41680) é aceita e devolvida igual', async () => {
    const a = await hs.createUser(name('it-bkp-a'), 'A');
    criados.push(a.id);
    const extra = [{ src: ['100.64.0.7', '100.64.0.9'], dst: ['100.64.0.250'], ip: ['tcp:41680'] }];
    const policy = policyToString(buildPolicy([{ id: 50, name: a.name, is_support: 0 }], {}, [], [], extra));
    await hs.setPolicy(policy);
    const grants = JSON.parse(await hs.getPolicy()).grants;
    assert.deepEqual(grants.at(-1), extra[0]);
  });

  test('política com regras por porta (números, faixas, tcp:/udp: e ping) é aceita e devolvida igual', async () => {
    const a = await hs.createUser(name('it-prt-a'), 'A'); const b = await hs.createUser(name('it-prt-b'), 'B');
    criados.push(a.id, b.id);
    const policy = policyToString(buildPolicy(
      [{ id: 40, name: a.name, is_support: 0, allowed_ports: normalizePorts('3389, 5432, tcp:8000-8010, udp:53') }, { id: 41, name: b.name, is_support: 0 }],
      { [a.name]: ['192.168.40.0/24'] },
      [{ from: b.name, to: a.name }],
    ));
    await hs.setPolicy(policy);
    const grants = JSON.parse(await hs.getPolicy()).grants;
    const ip = ['udp:53', '3389', '5432', 'tcp:8000-8010', 'icmp:*'];
    assert.deepEqual(grants[0], { src: [`${a.name}@`], dst: [`${a.name}@`, '192.168.40.0/24'], ip });
    assert.deepEqual(grants.at(-1), { src: [`${b.name}@`], dst: [`${a.name}@`, '192.168.40.0/24'], ip });
  });

  test('política com loja fora do horário (suporte sem "*", com autogroup:internet) é aceita e devolvida igual', async () => {
    const a = await hs.createUser(name('it-hor-a'), 'A'); const b = await hs.createUser(name('it-hor-b'), 'B'); const sup = await hs.createUser(name('it-hor-s'), 'S');
    criados.push(a.id, b.id, sup.id);
    const policy = policyToString(buildPolicy(
      [{ id: 50, name: a.name, is_support: 0 }, { id: 51, name: b.name, is_support: 0 }, { id: 52, name: sup.name, is_support: 1 }],
      { [a.name]: ['192.168.50.0/24'], [b.name]: ['10.50.0.0/24'] },
      [{ from: b.name, to: a.name }],
      [a.name],
    ));
    await hs.setPolicy(policy);
    const grants = JSON.parse(await hs.getPolicy()).grants;
    const doSuporte = grants.filter((g) => g.src[0] === `${sup.name}@`)[1];
    assert.deepEqual(doSuporte, { src: [`${sup.name}@`], dst: [`${b.name}@`, '10.50.0.0/24', `${sup.name}@`, 'autogroup:internet'], ip: ['*'] });
    assert.ok(!grants.some((g) => g.src[0] === `${b.name}@` && g.dst.includes(`${a.name}@`)));
  });

  test('registro pelo celular (auth/register): corpo e erros reais do Headscale 0.29', async () => {
    const u = await hs.createUser(name('it-cel'), 'Celular'); criados.push(u.id);
    const erro = async (user, id) => { try { await hs.authRegister(user, id); return null; } catch (e) { return e; } };
    // o Headscale confere primeiro o formato do código: prefixo e tamanho fixos (38 caracteres)
    assert.match((await erro(u.name, 'qualquer-coisa')).message, /invalid prefix/i);
    assert.match((await erro(u.name, 'hskey-authreq-curto')).message, /invalid length/i);
    // código bem formado que ninguém pediu: o usuário existe, mas não há pedido no cache de registro
    const naoPedido = await erro(u.name, 'hskey-authreq-' + 'a'.repeat(24));
    assert.match(naoPedido.message, /registration cache/i);
    // usuário que não existe (o nome, não o id)
    assert.match((await erro('nao-existe-' + rnd, 'hskey-authreq-' + 'a'.repeat(24))).message, /user not found/i);
    assert.match((await erro(u.id, 'hskey-authreq-' + 'a'.repeat(24))).message, /user not found/i, 'o campo user é o NOME, não o id');
  });

  test('nós: listagem vazia tem o formato esperado', async () => {
    assert.ok(Array.isArray(await hs.listNodes()));
  });
});

describe('Serviço do painel contra o Headscale real', { skip }, () => {
  let dir, db, svc, hs;
  const usuarios = [];
  if (!skip) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-int-'));
    db = openDb(dir);
    hs = createHeadscale({ baseUrl: URL_, apiKey: KEY });
    svc = createService({
      db, hs, loginServer: 'https://hs.teste', publicUrl: 'https://vpn.teste', magicDomain: 'rgconnect.internal',
      currentAppVersion: () => '1.2.4',
    });
  }
  after(async () => {
    for (const id of usuarios) { try { await hs.deleteUser(id); } catch { /* ok */ } }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('criar redes sincroniza a política com o Headscale e remover a rede limpa tudo', async () => {
    const loja = await svc.createNetwork({ name: name('loja'), displayName: 'Loja', password: 'senha-da-rede-1' });
    const sup = await svc.createNetwork({ name: name('sup'), displayName: 'Suporte', password: 'senha-da-rede-1', isSupport: true });
    const usuariosHs = await hs.listUsers();
    for (const n of [loja, sup]) {
      const u = usuariosHs.find((x) => x.name === n.name);
      assert.ok(u, `a rede ${n.name} virou um usuário no Headscale`);
      usuarios.push(u.id);
    }
    const pol = JSON.parse(await hs.getPolicy());
    assert.ok(pol.grants.some((g) => g.src[0] === `${loja.name}@` && g.dst.includes(`${loja.name}@`)), 'isolamento da loja');
    assert.ok(pol.grants.some((g) => g.src[0] === `${sup.name}@` && g.dst[0] === '*'), 'a rede de suporte alcança tudo');
    assert.equal(sup.requireApproval === undefined || typeof sup.requireApproval === 'boolean', true);

    // mudar a rede de suporte atualiza a política
    await svc.updateNetwork(loja.id, { isSupport: true });
    const pol2 = JSON.parse(await hs.getPolicy());
    assert.ok(pol2.grants.some((g) => g.src[0] === `${loja.name}@` && g.dst[0] === '*'));

    const r = await svc.deleteNetwork(sup.id);
    assert.equal(r.removedMembers, 0);
    assert.ok(!(await hs.listUsers()).some((x) => x.name === sup.name), 'o usuário da rede removida sumiu do Headscale');
    assert.ok(!JSON.parse(await hs.getPolicy()).grants.some((g) => g.src[0] === `${sup.name}@`), 'e saiu da política');
  });

  test('chaves em massa: criar, listar (sem as de entrada e sem o valor), revogar', async () => {
    const rede = await svc.createNetwork({ name: name('chaves'), displayName: 'Chaves', password: 'senha-da-rede-1' });
    usuarios.push((await hs.listUsers()).find((x) => x.name === rede.name).id);

    const grande = await svc.createDirectKey(rede.id, { hours: 72, reusable: true });
    const curta = await svc.createDirectKey(rede.id, { hours: 2, reusable: false });
    // entrar por senha gera uma chave de uso único de 30 minutos: não é "em massa"
    const entrada = await svc.join({ network: rede.name, password: 'senha-da-rede-1', hostname: 'pc-integracao' });
    assert.ok(entrada.authKey);

    const lista = await svc.listDirectKeys(rede.id);
    assert.equal(lista.length, 2, 'duas chaves em massa; a de entrada automática fica de fora');
    assert.deepEqual(lista.map((k) => k.reusable).sort(), [false, true]);
    const txt = JSON.stringify(lista);
    assert.ok(!txt.includes(grande.key) && !txt.includes(curta.key) && !txt.includes(entrada.authKey), 'nenhum valor de chave na lista');

    const alvo = lista.find((k) => k.reusable);
    await svc.revokeDirectKey(rede.id, alvo.id);
    const depois = await svc.listDirectKeys(rede.id);
    assert.equal(depois.length, 1);
    assert.equal(depois[0].reusable, false);

    await assert.rejects(() => svc.revokeDirectKey(rede.id, '999999'), (e) => e.status === 404);
  });

  test('entrada por senha e por convite emite chave de uso único e respeita o limite de membros', async () => {
    const rede = await svc.createNetwork({ name: name('entrada'), displayName: 'Entrada', password: 'senha-da-rede-1', maxMembers: 1 });
    usuarios.push((await hs.listUsers()).find((x) => x.name === rede.name).id);
    const r = await svc.join({ network: rede.name, password: 'senha-da-rede-1', hostname: 'caixa01' });
    assert.match(r.authKey, /^hskey-auth-/);
    assert.match(r.commands.windows, /--login-server=https:\/\/hs\.teste/);
    const inv = svc.createInvite(rede.id, { hours: 1, maxUses: 2 });
    const viaConvite = await svc.join({ invite: inv.code, hostname: 'caixa02' }).catch((e) => e);
    // sem máquinas registradas, o limite de 1 membro ainda não foi atingido: o convite emite a chave
    assert.match(viaConvite.authKey || '', /^hskey-auth-/);
  });

  test('listas de máquinas vazias e versão do app funcionam sem nós', async () => {
    const rede = await svc.createNetwork({ name: name('vazia'), displayName: 'Vazia', password: 'senha-da-rede-1' });
    usuarios.push((await hs.listUsers()).find((x) => x.name === rede.name).id);
    assert.deepEqual(await svc.members(rede.id), []);
    assert.deepEqual((await svc.staleMembers(rede.id, 30)).machines, []);
    assert.equal(await svc.recordAppVersion('100.64.9.9', '1.2.4'), false, 'IP desconhecido não grava');
    assert.deepEqual((await svc.searchMachines('')).results.filter((m) => m.network === rede.name), []);
  });
});
