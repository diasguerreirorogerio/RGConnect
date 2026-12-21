// Teste de velocidade da internet da loja: uma máquina por loja (app 1.14+), uma vez por dia de madrugada; aviso se cair muito.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { startMinute } from '../src/speed-test.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

test('startMinute: cada loja num minuto fixo entre 02:00 e 04:29', () => {
  for (const n of ['loja', 'padaria-centro', 'x', 'mercado_2']) {
    const m = startMinute(n);
    assert.ok(m >= 120 && m < 270, `${n}: ${m}`);
    assert.equal(startMinute(n), m, 'sempre o mesmo');
  }
});

async function cenario({ speedTest = true } = {}) {
  // 2026-12-21 00:00 em Brasília = 03:00 UTC
  let agora = Date.parse('2026-12-21T03:00:00Z');
  const enviados = [];
  const notifier = { enabled: true, send: async (html, o) => { enviados.push({ html, kind: o?.kind }); return true; } };
  const s = await startServer({}, { now: () => agora, notifier });
  s.agora = (iso) => { agora = Date.parse(iso); };
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA, notifyOffline: true, speedTest })).data;
  const entra = async (nome, versao) => {
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    const ip = node.ipAddresses.find((x) => x.includes('.'));
    if (versao) await s.req('POST', '/api/app/report', { ip, version: versao }, { admin: false });
    return { node, ip };
  };
  const consulta = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data.speedTest;
  const manda = (ip, down, up) => s.req('POST', '/api/app/speed', { ip, down, up }, { admin: false });
  const inicio = startMinute('loja');
  // instante (UTC) do minuto em que a loja começa a testar no dia "dia" (AAAA-MM-DD, Brasília)
  const hora = (dia, extraMin = 0) => Date.parse(`${dia}T00:00:00Z`) + 3 * 3600e3 + (inicio + extraMin) * MIN;
  return { s, loja, entra, consulta, manda, hora, enviados };
}

test('só uma máquina por loja, com o app 1.14+, no minuto da loja, uma vez por dia', async () => {
  const { s, entra, consulta, manda, hora } = await cenario();
  try {
    const antigo = await entra('caixa-antigo', '1.13.0');
    const a = await entra('caixa-a', '1.14.0');
    const b = await entra('caixa-b', '1.14.2');
    const ipsOrdem = [a.ip, b.ip].sort((x, y) => x.split('.').map((n) => n.padStart(3, '0')).join('.').localeCompare(y.split('.').map((n) => n.padStart(3, '0')).join('.')));
    s.agora(new Date(hora('2026-12-21', -1)).toISOString());
    for (const m of [antigo, a, b]) assert.equal(await consulta(m.ip), false, 'antes do minuto da loja');
    s.avancar(MIN);
    assert.equal(await consulta(antigo.ip), false, 'app antigo não testa');
    const primeira = await consulta(ipsOrdem[1]);
    const escolhida = await consulta(ipsOrdem[0]);
    assert.equal(primeira, false, 'só a de menor IP testa');
    assert.equal(escolhida, true);
    assert.equal(await consulta(ipsOrdem[0]), false, 'já pediu: espera o resultado');
    assert.equal((await manda(ipsOrdem[1], 50, 10)).status, 200);
    const db = openDb(s.dir);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM speed_tests').get().n, 0, 'resultado de quem não foi escolhida é ignorado');
    await manda(ipsOrdem[0], 95.44, 20.06);
    const row = db.prepare('SELECT * FROM speed_tests').get();
    assert.equal(row.down_mbps, 95.4);
    assert.equal(row.up_mbps, 20.1);
    assert.equal(row.day, '2026-12-21');
    s.avancar(60 * MIN);
    assert.equal(await consulta(ipsOrdem[0]), false, 'uma vez por dia');
    s.agora(new Date(hora('2026-12-22', 1)).toISOString());
    assert.equal(await consulta(ipsOrdem[0]), true, 'no dia seguinte, de novo');
    s.agora('2026-12-22T09:00:00Z');   // 06:00 em Brasília
    db.close();
  } finally { await s.close(); }
});

test('rede sem o teste ligado não testa de madrugada; "Testar agora" funciona a qualquer hora', async () => {
  const { s, loja, entra, consulta, manda, hora } = await cenario({ speedTest: false });
  try {
    const a = await entra('caixa-a', '1.14.0');
    s.agora(new Date(hora('2026-12-21', 5)).toISOString());
    assert.equal(await consulta(a.ip), false);
    s.agora('2026-12-21T17:00:00Z');   // 14h
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/speed-test`)).status, 200);
    assert.equal(await consulta(a.ip), true);
    await manda(a.ip, 80, 15);
    const q = (await s.req('GET', `/api/admin/networks/${loja.id}/quality?days=1`)).data;
    assert.equal(q.speedTest, false);
    assert.deepEqual(q.speed.map((x) => [x.down, x.up, x.name]), [[80, 15, 'caixa-a']]);
    assert.ok((await s.req('GET', '/api/admin/audit')).data.some((x) => x.action === 'speed_test_now'));
    assert.equal((await s.req('POST', '/api/admin/networks/999/speed-test')).status, 404);
  } finally { await s.close(); }
});

test('aviso quando o download cai para menos da metade do normal (com pelo menos 3 testes antes)', async () => {
  const { s, entra, consulta, manda, hora, enviados } = await cenario();
  try {
    const a = await entra('caixa-a', '1.14.0');
    const dia = (n) => `2026-12-${String(21 + n).padStart(2, '0')}`;
    const roda = async (n, down) => {
      s.agora(new Date(hora(dia(n), 1)).toISOString());
      assert.equal(await consulta(a.ip), true, `dia ${n}`);
      await manda(a.ip, down, 10);
      await new Promise((r) => setTimeout(r, 30));
    };
    await roda(0, 20);          // poucos testes: sem comparação
    await roda(1, 100);
    assert.equal(enviados.filter((e) => e.kind === 'velocidade').length, 0);
    await roda(2, 100);
    await roda(3, 90);          // mediana de 20, 100, 100 = 100; 90 está bom
    assert.equal(enviados.filter((e) => e.kind === 'velocidade').length, 0);
    await roda(4, 30);          // mediana de 20, 100, 100, 90 = 95; 30 < 47,5
    const av = enviados.filter((e) => e.kind === 'velocidade');
    assert.equal(av.length, 1);
    assert.match(av[0].html, /internet da loja <b>Loja<\/b> está lenta: <b>30 Mbps<\/b>.*normal é 95 Mbps/);
  } finally { await s.close(); }
});

test('cliente vê os testes da própria rede mas não pede teste', async () => {
  const { s, loja } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'cli', password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${s.base}/api/admin/networks/${loja.id}/quality`, { headers: { Cookie: cookie } })).status, 200);
    assert.equal((await fetch(`${s.base}/api/admin/networks/${loja.id}/speed-test`, { method: 'POST', headers: { Cookie: cookie, 'X-RGConnect': '1' } })).status, 403);
  } finally { await s.close(); }
});

test('configuração da rede liga e desliga o teste; banco antigo ganha a coluna e a tabela', async () => {
  const { s, loja } = await cenario({ speedTest: false });
  try {
    assert.equal(loja.speedTest, false);
    assert.equal((await s.req('PATCH', `/api/admin/networks/${loja.id}`, { speedTest: true })).data.speedTest, true);
  } finally { await s.close(); }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-vel-'));
  const a = openDb(dir);
  a.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  a.exec('ALTER TABLE networks DROP COLUMN speed_test');
  a.exec('DROP TABLE speed_tests');
  a.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT speed_test FROM networks').get().speed_test, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM speed_tests').get().n, 0);
  db.close();
});

test('tela: opção na configuração da rede e seção no diálogo Conexão', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  assert.match(html, /id="nfSpeed"/);
  assert.match(html, /id="qSpeed"/);
  assert.match(html, /id="btnSpeedNow"/);
  assert.match(fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8'), /speedTest: \$\('#nfSpeed'\)\.checked/);
});
