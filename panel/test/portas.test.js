// Regras por porta: cada rede pode liberar só algumas portas para quem chega da própria rede e das ligações.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildPolicy, normalizePorts, portList, MAX_PORT_RULES } from '../src/policy.js';
import { openDb } from '../src/db.js';
import { startServer } from './helpers.js';

test('normalizePorts: aceita números, faixas e tcp:/udp:, tira repetidos e ordena', () => {
  assert.equal(normalizePorts('5432, 3389 udp:53;tcp:8000-8010  3389'), 'udp:53,3389,5432,tcp:8000-8010');
  assert.equal(normalizePorts(['3389', 'TCP:443']), 'tcp:443,3389');
  assert.equal(normalizePorts(''), '');
  assert.equal(normalizePorts('   '), '');
  assert.equal(normalizePorts('*'), '');
  assert.equal(normalizePorts('todas'), '');
  assert.equal(normalizePorts(null), '');
  assert.equal(normalizePorts('80-80'), '80');
});

test('normalizePorts: recusa o que o Headscale não entenderia', () => {
  for (const bad of ['0', '65536', 'abc', 'icmp:1', '10-5', '22,*', 'tcp:', '-5', '1-2-3', 'tcp:22:1']) {
    assert.throws(() => normalizePorts(bad), /Porta/, bad);
  }
  const muitas = Array.from({ length: MAX_PORT_RULES + 1 }, (_, i) => String(1000 + i)).join(',');
  assert.throws(() => normalizePorts(muitas), /No máximo/);
});

test('política: rede com portas libera só elas e o ping, dentro da rede e nas ligações; suporte segue com tudo', () => {
  const nets = [
    { id: 1, name: 'loja', is_support: 0, allowed_ports: '3389,5432' },
    { id: 2, name: 'filial', is_support: 0, allowed_ports: '' },
    { id: 3, name: 'suporte', is_support: 1, allowed_ports: '' },
  ];
  const p = buildPolicy(nets, { loja: ['192.168.1.0/24'] }, [{ from: 'filial', to: 'loja' }, { from: 'loja', to: 'filial' }]);
  const g = (src, dst0) => p.grants.find((x) => x.src[0] === src && x.dst[0] === dst0);
  assert.deepEqual(g('loja@', 'loja@').ip, ['3389', '5432', 'icmp:*']);
  assert.deepEqual(g('loja@', 'loja@').dst, ['loja@', '192.168.1.0/24'], 'a sub-rede da loja fica com as mesmas portas');
  assert.deepEqual(g('filial@', 'filial@').ip, ['*'], 'rede sem portas continua com tudo');
  assert.deepEqual(g('filial@', 'loja@').ip, ['3389', '5432', 'icmp:*'], 'ligação para a loja respeita as portas da loja');
  assert.deepEqual(g('loja@', 'filial@').ip, ['*'], 'ligação para a filial usa as portas da filial (todas)');
  assert.deepEqual(g('suporte@', '*').ip, ['*'], 'suporte alcança todas as portas');
  assert.deepEqual(portList(nets[0]), ['3389', '5432']);
  assert.deepEqual(portList(nets[1]), []);
});

test('política: ligação só de algumas máquinas também respeita as portas do destino', () => {
  const nets = [{ id: 1, name: 'a', is_support: 0 }, { id: 2, name: 'b', is_support: 0, allowed_ports: 'tcp:22' }];
  const p = buildPolicy(nets, {}, [{ from: 'a', to: 'b', srcIps: ['100.64.0.5'] }]);
  assert.deepEqual(p.grants[2], { src: ['100.64.0.5'], dst: ['b@'], ip: ['tcp:22', 'icmp:*'] });
});

test('painel: criar e mudar as portas grava, valida e reaplica a política no Headscale', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    let r = await req('POST', '/api/admin/networks', { name: 'loja', password: 'senha-da-rede-1', allowedPorts: '5432, 3389' });
    assert.equal(r.status, 201);
    assert.deepEqual(r.data.allowedPorts, ['3389', '5432']);
    const id = r.data.id;
    let pol = JSON.parse(hs.state.policy);
    assert.deepEqual(pol.grants.find((x) => x.src[0] === 'loja@').ip, ['3389', '5432', 'icmp:*']);

    r = await req('PATCH', `/api/admin/networks/${id}`, { allowedPorts: 'porta-errada' });
    assert.equal(r.status, 400);
    assert.match(r.data.error, /Porta inválida/);
    r = await req('GET', '/api/admin/networks');
    assert.deepEqual(r.data[0].allowedPorts, ['3389', '5432'], 'erro não muda nada');

    r = await req('PATCH', `/api/admin/networks/${id}`, { allowedPorts: 'udp:53' });
    assert.equal(r.status, 200);
    pol = JSON.parse(hs.state.policy);
    assert.deepEqual(pol.grants.find((x) => x.src[0] === 'loja@').ip, ['udp:53', 'icmp:*'], 'a política nova vai para o Headscale na hora');

    r = await req('PATCH', `/api/admin/networks/${id}`, { allowedPorts: '' });
    assert.deepEqual(r.data.allowedPorts, []);
    pol = JSON.parse(hs.state.policy);
    assert.deepEqual(pol.grants.find((x) => x.src[0] === 'loja@').ip, ['*'], 'vazio volta a liberar tudo');

    r = await req('POST', '/api/admin/networks', { name: 'outra', password: 'senha-da-rede-1', allowedPorts: '99999' });
    assert.equal(r.status, 400, 'criar com porta inválida não cria a rede');
    r = await req('GET', '/api/admin/networks');
    assert.equal(r.data.length, 1);

    r = await req('GET', '/api/admin/access-map');
    if (r.status === 200) assert.deepEqual(r.data.networks[0].allowedPorts, []);
  } finally { close(); }
});

test('banco antigo (networks sem allowed_ports) é migrado ao abrir e fica com todas as portas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-portas-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec(`CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0,
    join_enabled INTEGER NOT NULL DEFAULT 1, max_members INTEGER NOT NULL DEFAULT 50, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO networks (name, display_name, password_hash) VALUES ('antiga', 'Antiga', 'x');`);
  old.close();
  const db = openDb(dir);
  const row = db.prepare('SELECT * FROM networks WHERE name = ?').get('antiga');
  assert.equal(row.allowed_ports, '');
  assert.deepEqual(buildPolicy([row]).grants[0].ip, ['*']);
  fs.rmSync(dir, { recursive: true, force: true });
});
