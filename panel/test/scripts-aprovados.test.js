// Scripts aprovados: só administrador cadastra (versões no registro), técnico roda numa máquina, entrega pela consulta de cada minuto
// com SHA-256, autorização da loja, resultado só do IP certo, saída cortada, versão mudou antes de entregar, prazos e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanBody } from '../src/scripts-lib.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;
const CORPO = "Get-Service Spooler\r\nRestart-Service Spooler -Force\r\n";

test('cleanBody: quebras de linha do Windows, controles fora, limite', () => {
  assert.equal(cleanBody('a\r\nb\u0007\tc  \n\n'), 'a\nb\tc');
  assert.throws(() => cleanBody('   '), /Escreva/);
  assert.throws(() => cleanBody('x'.repeat(8001)), /8000/);
});

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  s.loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  s.auth = (await s.req('POST', '/api/admin/networks', { name: 'auth', displayName: 'Com autorização', password: SENHA, requireConsent: true })).data;
  await s.req('POST', '/api/admin/networks', { name: 'suporte', displayName: 'Suporte', password: SENHA, isSupport: true, requireApproval: false });
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    return s.hs._registerWithKey(r.data.authKey, nome);
  };
  s.caixa = await entra('loja', 'caixa');
  s.gerencia = await entra('loja', 'gerencia');
  s.pdv = await entra('auth', 'pdv');
  s.tecpc = await entra('suporte', 'pc-suporte');
  s.ip = (n) => n.ipAddresses.find((x) => x.includes('.'));
  s.wake = async (n) => (await s.req('POST', '/api/app/wake', { ip: s.ip(n) }, { admin: false })).data.script;
  s.result = async (n, body) => s.req('POST', '/api/app/script', { ip: s.ip(n), ...body }, { admin: false });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [s.loja.id] });
  s.entra = async (u) => {
    let cookie = '';
    const f = async (method, url, body) => {
      const res = await fetch(s.base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    await f('POST', '/api/auth/login', { username: u, password: SENHA_CONTA });
    return f;
  };
  return s;
}

test('cadastro: só administrador, nome único, versões e registro; técnico vê; cliente não', async () => {
  const s = await cenario();
  try {
    let r = await s.req('POST', '/api/admin/scripts', { name: 'Limpar fila', description: 'reinicia o spooler', body: CORPO, admin: true });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const sc = r.data;
    assert.equal(sc.version, 1);
    assert.equal(sc.body, 'Get-Service Spooler\nRestart-Service Spooler -Force');
    assert.equal(sc.sha256, crypto.createHash('sha256').update(sc.body).digest('hex'));
    assert.equal((await s.req('POST', '/api/admin/scripts', { name: 'limpar FILA', body: 'x' })).status, 409);
    assert.equal((await s.req('POST', '/api/admin/scripts', { name: 'ab', body: 'x' })).status, 400);
    r = await s.req('PUT', `/api/admin/scripts/${sc.id}`, { body: 'Get-Date' });
    assert.equal(r.data.version, 2);
    assert.equal(r.data.admin, true, 'o resto fica como estava');
    const v = (await s.req('GET', `/api/admin/scripts/${sc.id}/versions`)).data;
    assert.deepEqual(v.map((x) => x.version), [2, 1]);
    const audit = (await s.req('GET', '/api/admin/audit')).data.filter((x) => x.action.startsWith('script_'));
    assert.deepEqual(audit.map((x) => x.action).sort(), ['script_create', 'script_update']);

    const tec = await s.entra('tec');
    assert.equal((await tec('GET', '/api/admin/scripts')).data.length, 1);
    assert.equal((await tec('POST', '/api/admin/scripts', { name: 'Outro', body: 'x' })).status, 403);
    assert.equal((await tec('PUT', `/api/admin/scripts/${sc.id}`, { body: 'x' })).status, 403);
    assert.equal((await tec('DELETE', `/api/admin/scripts/${sc.id}`)).status, 403);
    const cli = await s.entra('cli');
    assert.equal((await cli('GET', '/api/admin/scripts')).status, 403);
    assert.equal((await cli('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.caixa.id)] })).status, 403);
  } finally { s.close(); }
});

test('rodar: técnico numa máquina; administrador em várias; entrega uma vez com SHA-256; resultado só do IP certo; saída cortada', async () => {
  const s = await cenario();
  try {
    const sc = (await s.req('POST', '/api/admin/scripts', { name: 'Fila', body: CORPO })).data;
    const tec = await s.entra('tec');
    assert.equal((await tec('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.caixa.id), String(s.gerencia.id)] })).status, 403);
    let r = await tec('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.caixa.id)] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.created.length, 1);
    r = await s.req('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.caixa.id), String(s.gerencia.id), String(s.tecpc.id), '999'] });
    assert.deepEqual(r.data.created.map((x) => x.name), ['gerencia']);
    assert.deepEqual(r.data.skipped.map((x) => x.reason).sort(), ['já tem um script em andamento', 'máquina da rede de suporte', 'máquina não encontrada']);

    const o = await s.wake(s.caixa);
    assert.equal(o.name, 'Fila');
    assert.equal(o.body, sc.body);
    assert.equal(o.sha256, sc.sha256);
    assert.equal(o.admin, false);
    assert.equal(o.confirm, false);
    assert.equal(o.timeoutSec, 300);
    assert.equal(await s.wake(s.caixa), null, 'entregue uma vez');

    // outra máquina não manda o resultado de um pedido que não é dela
    await s.result(s.gerencia, { id: o.id, status: 'feito', output: 'mentira' });
    let runs = (await s.req('GET', `/api/admin/script-runs?node=${s.caixa.id}`)).data;
    assert.equal(runs[0].status, 'entregue');
    await s.result(s.caixa, { id: o.id, status: 'feito', exitCode: 0, output: 'x'.repeat(70000), user: 'LOJA\\caixa' });
    runs = (await s.req('GET', `/api/admin/script-runs?node=${s.caixa.id}`)).data;
    assert.equal(runs[0].status, 'feito');
    assert.equal(runs[0].exitCode, 0);
    assert.equal(runs[0].windowsUser, 'LOJA\\caixa');
    assert.ok(Buffer.byteLength(runs[0].output) <= 64 * 1024 + 40);
    assert.match(runs[0].output, /cortada em 64 KB/);
    await s.result(s.caixa, { id: o.id, status: 'falhou' });
    assert.equal((await s.req('GET', `/api/admin/script-runs?node=${s.caixa.id}`)).data[0].status, 'feito', 'resultado vale uma vez');

    // gerência: o script muda antes de a máquina buscar: não roda a versão nova
    await s.req('PUT', `/api/admin/scripts/${sc.id}`, { body: 'Remove-Item C:\\x' });
    assert.equal(await s.wake(s.gerencia), null);
    assert.equal((await s.req('GET', `/api/admin/script-runs?node=${s.gerencia.id}`)).data[0].status, 'vencido');
  } finally { s.close(); }
});

test('rede com autorização da loja manda confirm; status da loja; prazos de entrega e de resultado; apagar cancela pendentes', async () => {
  const s = await cenario();
  try {
    const sc = (await s.req('POST', '/api/admin/scripts', { name: 'Admin', body: 'whoami', admin: true })).data;
    await s.req('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.pdv.id)] });
    const o = await s.wake(s.pdv);
    assert.equal(o.confirm, true);
    assert.equal(o.admin, true);
    await s.result(s.pdv, { id: o.id, status: 'negou' });
    assert.equal((await s.req('GET', `/api/admin/script-runs?node=${s.pdv.id}`)).data[0].statusText, 'a loja não autorizou');

    // entrega vence em 30 minutos
    await s.req('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.caixa.id)] });
    s.avancar(31 * MIN);
    assert.equal(await s.wake(s.caixa), null);
    assert.equal((await s.req('GET', `/api/admin/script-runs?node=${s.caixa.id}`)).data[0].status, 'vencido');
    // resultado depois de 20 minutos não vale
    await s.req('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.caixa.id)] });
    const o2 = await s.wake(s.caixa);
    s.avancar(21 * MIN);
    await s.result(s.caixa, { id: o2.id, status: 'feito' });
    assert.equal((await s.req('GET', `/api/admin/script-runs?node=${s.caixa.id}`)).data[0].status, 'sem_resultado');
    // apagar o script: o pedido que não saiu não roda
    await s.req('POST', `/api/admin/scripts/${sc.id}/run`, { nodes: [String(s.gerencia.id)] });
    assert.equal((await s.req('DELETE', `/api/admin/scripts/${sc.id}`)).status, 200);
    assert.equal(await s.wake(s.gerencia), null);
    assert.equal((await s.req('GET', '/api/admin/scripts')).data.length, 0);
  } finally { s.close(); }
});

test('migração: banco antigo ganha as tabelas de scripts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-sc-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  const db = openDb(dir);
  for (const t of ['scripts', 'script_versions', 'script_runs']) assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(t), t);
});
