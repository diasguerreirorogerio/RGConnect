import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { compareVersions } from '../src/service.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLICADA = fs.readFileSync(path.join(here, '..', 'clients', 'windows', 'RGConnect.version'), 'utf8').trim();
const SENHA = 'senha-da-rede-1';

test('compareVersions', () => {
  assert.ok(compareVersions('1.2.3', '1.2.4') < 0);
  assert.ok(compareVersions('1.10.0', '1.9.9') > 0);
  assert.equal(compareVersions('2.0.0', '2.0.0'), 0);
  assert.ok(compareVersions('1.2.9', '1.3.0') < 0);
});

async function cenario() {
  const s = await startServer();
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
  const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
  const node = s.hs._registerWithKey(j.authKey, 'caixa01');
  const ipv4 = node.ipAddresses.find((x) => x.includes('.'));
  const report = (body) => s.req('POST', '/api/app/report', body, { admin: false });
  const membro = async () => (await s.req('GET', `/api/admin/networks/${net.id}/members`)).data[0];
  return { s, net, ipv4, report, membro };
}

test('o app informa a versão e o painel mostra; versão antiga aparece como desatualizada', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    assert.equal((await membro()).appVersion, null);
    assert.equal((await report({ ip: ipv4, version: '0.9.0' })).status, 200);
    let m = await membro();
    assert.equal(m.appVersion, '0.9.0');
    assert.equal(m.appOutdated, true);
    assert.equal(m.appLatest, PUBLICADA);
    // atualizou: nova versão substitui a antiga
    await report({ ip: ipv4, version: PUBLICADA });
    m = await membro();
    assert.equal(m.appVersion, PUBLICADA);
    assert.equal(m.appOutdated, false);
    // versão mais nova que a publicada (build de teste) não é "desatualizada"
    await report({ ip: ipv4, version: '99.0.0' });
    assert.equal((await membro()).appOutdated, false);
  } finally { s.close(); }
});

test('IP desconhecido: mesma resposta, nada gravado (não revela quais IPs existem)', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    const conhecido = await report({ ip: ipv4, version: '1.0.0' });
    const desconhecido = await report({ ip: '100.64.9.9', version: '1.0.0' });
    assert.equal(desconhecido.status, conhecido.status);
    assert.deepEqual(desconhecido.data, conhecido.data);
    assert.equal((await membro()).appVersion, '1.0.0');
    const db = new DatabaseSync(path.join(s.dir, 'rgconnect.sqlite'));
    const ips = db.prepare('SELECT ip FROM app_versions').all().map((r) => r.ip);
    db.close();
    assert.deepEqual(ips, [ipv4], 'só o IP de uma máquina conhecida é gravado');
  } finally { s.close(); }
});

test('versão inválida é recusada e não grava', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    for (const version of ['', 'abc', '1.2', '1.2.3.4', '<script>', '1.2.3; drop table', undefined]) {
      const r = await report({ ip: ipv4, version });
      assert.equal(r.status, 400, `versão ${JSON.stringify(version)}`);
    }
    assert.equal((await membro()).appVersion, null);
  } finally { s.close(); }
});

test('painel mostra a versão e o aviso de desatualizadas (página)', () => {
  const js = fs.readFileSync(path.join(here, '..', 'public', 'static', 'admin.js'), 'utf8');
  assert.match(js, /m\.appVersion/);
  assert.match(js, /desatualizado/);
  assert.match(js, /#outdatedNotice/);
});
