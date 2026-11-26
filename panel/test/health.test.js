import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { cleanHealth, HEALTH_CODES } from '../src/service.js';

const SENHA = 'senha-da-rede-1';

async function cenario() {
  const s = await startServer();
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA })).data;
  const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
  const node = s.hs._registerWithKey(j.authKey, 'caixa01');
  const ipv4 = node.ipAddresses.find((x) => x.includes('.'));
  const report = (body) => s.req('POST', '/api/app/report', body, { admin: false });
  const membro = async () => (await s.req('GET', `/api/admin/networks/${net.id}/members`)).data[0];
  return { s, ipv4, report, membro };
}

test('cleanHealth: só códigos conhecidos, sem repetir; não-lista é "não informou"', () => {
  assert.deepEqual(cleanHealth(['dns', 'dns', 'xpto', 'rdp_desligado']), ['dns', 'rdp_desligado']);
  assert.deepEqual(cleanHealth([]), []);
  assert.equal(cleanHealth(undefined), null);
  assert.equal(cleanHealth('dns'), null);
  assert.deepEqual(cleanHealth(['constructor', '__proto__', 'toString']), [], 'nomes herdados de Object não valem como código');
  assert.equal(cleanHealth(Array(100).fill('dns')).length, 1);
  assert.ok(Object.keys(HEALTH_CODES).every((c) => /^[a-z_]{2,30}$/.test(c)), 'códigos curtos e simples');
});

test('o app informa a saúde: o painel mostra selos com texto e gravidade, do pior ao mais leve', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    assert.deepEqual((await membro()).health, []);
    const r = await report({ ip: ipv4, version: '1.3.0', health: ['rdp_desligado', 'servidor_antigo', 'sem_tailscale', 'codigo-novo-de-um-app-mais-recente'] });
    assert.equal(r.status, 200);
    const h = (await membro()).health;
    assert.deepEqual(h.map((x) => x.code), ['sem_tailscale', 'servidor_antigo', 'rdp_desligado'], 'fail, warn, info; código desconhecido ignorado');
    assert.deepEqual(h.map((x) => x.level), ['fail', 'warn', 'info']);
    assert.ok(h.every((x) => x.label && x.hint));
    assert.equal((await membro()).appVersion, '1.3.0');
  } finally { s.close(); }
});

test('sem "health" no pedido mantém o anterior; lista vazia limpa; versão continua atualizando', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    await report({ ip: ipv4, version: '1.3.0', health: ['dns'] });
    await report({ ip: ipv4, version: '1.3.1' });
    let m = await membro();
    assert.equal(m.appVersion, '1.3.1');
    assert.deepEqual(m.health.map((x) => x.code), ['dns'], 'app antigo/pedido sem health não apaga');
    await report({ ip: ipv4, version: '1.3.1', health: 'lixo' });
    assert.deepEqual((await membro()).health.map((x) => x.code), ['dns'], 'valor que não é lista conta como "não informou"');
    await report({ ip: ipv4, version: '1.3.1', health: [] });
    assert.deepEqual((await membro()).health, [], 'a máquina resolveu o problema: some');
  } finally { s.close(); }
});

test('informação com mais de 48 h não vira selo, mas a versão continua aparecendo', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    await report({ ip: ipv4, version: '1.3.0', health: ['dns'] });
    assert.equal((await membro()).health.length, 1);
    s.parts.db.prepare("UPDATE app_versions SET reported_at = datetime('now', '-3 days') WHERE ip = ?").run(ipv4);
    const m = await membro();
    assert.deepEqual(m.health, []);
    assert.equal(m.appVersion, '1.3.0');
  } finally { s.close(); }
});

test('IP desconhecido: mesma resposta e nada gravado (não revela IPs nem aceita saúde de quem não é máquina)', async () => {
  const { s, ipv4, report, membro } = await cenario();
  try {
    const conhecido = await report({ ip: ipv4, version: '1.3.0', health: ['dns'] });
    const desconhecido = await report({ ip: '100.64.9.9', version: '1.3.0', health: ['dns'] });
    assert.equal(desconhecido.status, conhecido.status);
    assert.deepEqual(desconhecido.data, conhecido.data);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS c FROM app_versions').get().c, 1);
    assert.equal((await membro()).health.length, 1);
  } finally { s.close(); }
});

test('banco antigo (sem a coluna health) é migrado ao abrir', async () => {
  const { openDb } = await import('../src/db.js');
  const { DatabaseSync } = await import('node:sqlite');
  const os = await import('node:os'); const fs = await import('node:fs'); const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mig-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE app_versions (ip TEXT PRIMARY KEY, version TEXT NOT NULL, reported_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.exec("INSERT INTO app_versions (ip, version) VALUES ('100.64.0.2', '1.2.4')");
  old.close();
  const db = openDb(dir);
  const cols = db.prepare('PRAGMA table_info(app_versions)').all().map((c) => c.name);
  assert.ok(cols.includes('health'));
  assert.equal(db.prepare("SELECT health FROM app_versions WHERE ip = '100.64.0.2'").get().health, '[]');
  db.close();
});
