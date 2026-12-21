import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { totpCode } from '../src/auth.js';

test('contas de técnico: login, permissões, 2FA, desativar e remover', async () => {
  const owner = await startServer();
  const { req, login, close, base, hs } = owner;
  try {
    await login();
    let r = await req('GET', '/api/admin/me');
    assert.equal(r.data.role, 'admin');
    assert.equal(r.data.owner, true);

    // cria rede, máquina e técnico
    const net = (await req('POST', '/api/admin/networks', { name: 'loja-centro', displayName: 'Loja Centro', password: 'abc123-senha' })).data;
    const j = (await req('POST', '/api/join', { network: 'loja-centro', password: 'abc123-senha', hostname: 'caixa01' }, { admin: false })).data;
    hs._registerWithKey(j.authKey, 'caixa01');

    assert.equal((await req('POST', '/api/admin/users', { username: 'Joao', password: 'curta' })).status, 400);
    r = await req('POST', '/api/admin/users', { username: 'joao', displayName: 'João', password: 'senha-do-joao', role: 'tecnico' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const joaoId = r.data.id;
    assert.equal((await req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao' })).status, 409);
    assert.equal((await req('POST', '/api/admin/users', { username: 'admin', password: 'senha-do-joao' })).status, 409);
    assert.equal((await req('GET', '/api/admin/users')).data.length, 2);

    // sessão do técnico (outro "navegador")
    let cookie = '';
    const tech = async (method, url, body) => {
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
    assert.equal((await tech('POST', '/api/auth/login', { username: 'joao', password: 'errada-errada' })).status, 401);
    r = await tech('POST', '/api/auth/login', { username: 'JOAO', password: 'senha-do-joao' });
    assert.equal(r.status, 200);
    assert.equal(r.data.role, 'tecnico');

    // técnico pode: ver, buscar, RDP, convites
    assert.equal((await tech('GET', '/api/admin/networks')).status, 200);
    assert.equal((await tech('GET', `/api/admin/networks/${net.id}/members`)).data.length, 1);
    r = await tech('GET', '/api/admin/machines?q=caixa');
    assert.equal(r.data.total, 1);
    assert.equal(r.data.results[0].networkDisplay, 'Loja Centro');
    const nodeId = r.data.results[0].id;
    assert.equal((await tech('GET', `/api/admin/members/${nodeId}/rdp?motivo=suporte`)).status, 200);
    assert.equal((await tech('POST', `/api/admin/networks/${net.id}/invites`, { hours: 1 })).status, 201);

    // técnico não pode: criar/alterar/excluir redes, remover máquinas, sub-redes, chaves, usuários, auditoria
    const denied = [
      ['POST', '/api/admin/networks', { name: 'x-rede', password: 'abc123-senha' }],
      ['PATCH', `/api/admin/networks/${net.id}`, { joinEnabled: false }],
      ['DELETE', `/api/admin/networks/${net.id}`],
      ['DELETE', `/api/admin/members/${nodeId}`],
      ['PATCH', `/api/admin/members/${nodeId}`, { name: 'outro' }],
      ['POST', `/api/admin/members/${nodeId}/routes`, { cidr: '192.168.0.0/24' }],
      ['POST', `/api/admin/networks/${net.id}/keys`, { hours: 1 }],
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users', { username: 'x', password: '1234567890' }],
      ['GET', '/api/admin/audit'],
      ['GET', '/api/admin/policy'],
    ];
    for (const [m, u, b] of denied) assert.equal((await tech(m, u, b)).status, 403, `${m} ${u}`);
    assert.equal(hs.state.nodes.length, 1, 'nada foi removido');

    // técnico troca a própria senha
    assert.equal((await tech('POST', '/api/admin/me/password', { current: 'errada', password: 'nova-senha-123' })).status, 403);
    assert.equal((await tech('POST', '/api/admin/me/password', { current: 'senha-do-joao', password: 'nova-senha-123' })).status, 200);

    // auditoria registra o nome do técnico
    const audit = (await req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((a) => a.actor === 'joao' && a.action === 'invite_create'));

    // desativar derruba a sessão na hora
    await req('PATCH', `/api/admin/users/${joaoId}`, { disabled: true });
    assert.equal((await tech('GET', '/api/admin/networks')).status, 401);
    assert.equal((await tech('POST', '/api/auth/login', { username: 'joao', password: 'nova-senha-123' })).status, 401);

    // reativa com 2FA: login pede o código
    r = await req('PATCH', `/api/admin/users/${joaoId}`, { disabled: false, resetTotp: true });
    assert.match(r.data.totpUri, /^otpauth:\/\/totp\/RGConnect:joao\?secret=[A-Z2-7]{32}&issuer=RGConnect$/);
    const secret = r.data.totpSecret;
    r = await tech('POST', '/api/auth/login', { username: 'joao', password: 'nova-senha-123' });
    assert.equal(r.status, 401);
    assert.equal(r.data.needTotp, true);
    r = await tech('POST', '/api/auth/login', { username: 'joao', password: 'nova-senha-123', totp: '000000' });
    assert.equal(r.status, 401);
    r = await tech('POST', '/api/auth/login', { username: 'joao', password: 'nova-senha-123', totp: totpCode(secret) });
    assert.equal(r.status, 200);

    // promover a administrador
    await req('PATCH', `/api/admin/users/${joaoId}`, { role: 'admin' });
    assert.equal((await tech('GET', '/api/admin/users')).status, 200);

    // remover encerra a sessão
    await req('DELETE', `/api/admin/users/${joaoId}`);
    assert.equal((await tech('GET', '/api/admin/networks')).status, 401);

    // o dono não troca a senha pelo painel
    assert.equal((await req('POST', '/api/admin/me/password', { current: 'senha-muito-forte', password: 'qualquer-coisa' })).status, 400);
  } finally { close(); }
});

test('busca em todas as redes', async () => {
  const { req, login, close, hs } = await startServer();
  try {
    await login();
    await req('POST', '/api/admin/networks', { name: 'loja-centro', displayName: 'Padaria Centro', password: 'abc123-senha' });
    await req('POST', '/api/admin/networks', { name: 'loja-norte', displayName: 'Mercado Norte', password: 'abc123-senha' });
    for (const [net, host] of [['loja-centro', 'caixa01'], ['loja-centro', 'gerencia'], ['loja-norte', 'caixa01-norte']]) {
      const j = (await req('POST', '/api/join', { network: net, password: 'abc123-senha', hostname: host }, { admin: false })).data;
      hs._registerWithKey(j.authKey, host, host !== 'gerencia');
    }
    assert.equal((await req('GET', '/api/admin/machines')).data.total, 3);
    let r = (await req('GET', '/api/admin/machines?q=caixa')).data;
    assert.equal(r.total, 2);
    r = (await req('GET', '/api/admin/machines?q=padaria')).data;
    assert.equal(r.total, 2, 'busca pelo nome da rede');
    assert.equal(r.results[1].name, 'gerencia', 'offline por último');
    r = (await req('GET', '/api/admin/machines?q=caixa norte')).data;
    assert.equal(r.total, 1, 'todas as palavras');
    const ip = hs.state.nodes[0].ipAddresses[0];
    assert.equal((await req('GET', `/api/admin/machines?q=${ip}`)).data.results[0].ipv4, ip);
    assert.equal((await req('GET', '/api/admin/machines?q=MÉRCADO')).data.total, 1, 'sem acento e sem caixa');
  } finally { close(); }
});
