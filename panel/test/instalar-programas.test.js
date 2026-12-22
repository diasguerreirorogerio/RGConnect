// Instalar programas: só administrador cadastra (arquivo .msi/.exe conferido pelo começo, até 300 MB, SHA-256), técnico manda para uma
// loja por vez, entrega pela consulta de cada minuto com link de download de uso do pedido, resultado só do IP certo, apagar cancela,
// prazos, fora do backup do VPS e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanArgs, detectKind, createInstallers, MAX_INSTALLER_BYTES } from '../src/installers.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;
const MSI = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), crypto.randomBytes(5000)]);
const EXE = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(3000)]);

test('cleanArgs e detectKind', () => {
  assert.equal(cleanArgs('  /quiet   /norestart '), '/quiet /norestart');
  assert.equal(cleanArgs('ALLUSERS=1 INSTALLDIR="C:\\Program Files\\X"'), 'ALLUSERS=1 INSTALLDIR="C:\\Program Files\\X"');
  assert.equal(cleanArgs(''), '');
  for (const ruim of ['/S & calc', '/S | x', '/S > c:\\x', '/S < y', '`x`', '$env:X', '/S;del', 'x'.repeat(301)]) assert.throws(() => cleanArgs(ruim), /Parâmetros/, ruim);
  assert.equal(detectKind(EXE.subarray(0, 8)), 'exe');
  assert.equal(detectKind(MSI.subarray(0, 8)), 'msi');
  assert.equal(detectKind(Buffer.from('%PDF-1.7')), null);
  assert.equal(detectKind(Buffer.from('M')), null);
});

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-in-'));
  const s = await startServer({}, { now: () => agora, dataDir });
  s.dataDir = dataDir;
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  s.loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  s.outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA })).data;
  await s.req('POST', '/api/admin/networks', { name: 'suporte', displayName: 'Suporte', password: SENHA, isSupport: true, requireApproval: false });
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    return s.hs._registerWithKey(r.data.authKey, nome);
  };
  s.caixa = await entra('loja', 'caixa');
  s.gerencia = await entra('loja', 'gerencia');
  s.pdv = await entra('outra', 'pdv');
  s.tecpc = await entra('suporte', 'pc-suporte');
  s.ip = (n) => n.ipAddresses.find((x) => x.includes('.'));
  s.wake = async (n) => (await s.req('POST', '/api/app/wake', { ip: s.ip(n) }, { admin: false })).data.install;
  s.result = async (n, body) => s.req('POST', '/api/app/install', { ip: s.ip(n), ...body }, { admin: false });
  s.envia = async (buf, q, cookie = null) => {
    const res = await fetch(`${s.base}/api/admin/installers?${new URLSearchParams(q)}`, {
      method: 'POST', body: buf, headers: { 'Content-Type': 'application/octet-stream', 'X-RGConnect': '1', ...(cookie ? { Cookie: cookie } : { Cookie: s.cookie() }) },
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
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
    f.cookie = () => cookie;
    return f;
  };
  return s;
}

test('cadastro: só administrador; tipo pelo começo do arquivo; nome único; SHA-256; parâmetros; técnico vê; cliente não', async () => {
  const s = await cenario();
  try {
    let r = await s.envia(MSI, { name: 'Leitor PDF', file: 'leitor.msi', args: 'ALLUSERS=1' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const inst = r.data;
    assert.equal(inst.kind, 'msi');
    assert.equal(inst.bytes, MSI.length);
    assert.equal(inst.sha256, crypto.createHash('sha256').update(MSI).digest('hex'));
    const guardados = fs.readdirSync(path.join(s.dataDir, 'instaladores'));
    assert.equal(guardados.length, 1, 'sem arquivo parcial sobrando');
    assert.ok(fs.readFileSync(path.join(s.dataDir, 'instaladores', guardados[0])).equals(MSI));

    assert.equal((await s.envia(MSI, { name: 'leitor pdf', file: 'x.msi' })).status, 409);
    assert.equal((await s.envia(EXE, { name: 'Exe disfarçado', file: 'x.msi' })).status, 400, '.msi que começa com MZ');
    assert.equal((await s.envia(Buffer.from('%PDF-1.7 qualquer coisa'), { name: 'PDF', file: 'x.exe' })).status, 400);
    assert.equal((await s.envia(EXE, { name: 'Script', file: 'x.ps1' })).status, 400);
    assert.equal((await s.envia(EXE, { name: 'Ruim', file: 'x.exe', args: '/S & calc' })).status, 400);
    assert.equal((await s.envia(EXE, { name: 'ab', file: 'x.exe' })).status, 400);
    assert.equal(fs.readdirSync(path.join(s.dataDir, 'instaladores')).length, 1, 'arquivos recusados são apagados');
    // sem o cabeçalho do painel (CSRF) não passa
    const semCsrf = await fetch(`${s.base}/api/admin/installers?name=Outro&file=o.exe`, { method: 'POST', body: EXE, headers: { 'Content-Type': 'application/octet-stream', Cookie: s.cookie() } });
    assert.equal(semCsrf.status, 403);

    r = await s.req('PUT', `/api/admin/installers/${inst.id}`, { args: '/qn TRANSFORMS=x.mst' });
    assert.equal(r.data.args, '/qn TRANSFORMS=x.mst');
    assert.equal((await s.req('PUT', `/api/admin/installers/${inst.id}`, { args: 'a|b' })).status, 400);

    const tec = await s.entra('tec');
    assert.equal((await tec('GET', '/api/admin/installers')).data.length, 1);
    assert.equal((await s.envia(EXE, { name: 'Do técnico', file: 't.exe' }, tec.cookie())).status, 403);
    assert.equal((await tec('PUT', `/api/admin/installers/${inst.id}`, { args: '' })).status, 403);
    assert.equal((await tec('DELETE', `/api/admin/installers/${inst.id}`)).status, 403);
    const cli = await s.entra('cli');
    assert.equal((await cli('GET', '/api/admin/installers')).status, 403);
    assert.equal((await cli('GET', '/api/admin/install-runs')).status, 403);

    const audit = (await s.req('GET', '/api/admin/audit')).data.filter((x) => x.action.startsWith('installer_'));
    assert.deepEqual(audit.map((x) => x.action).sort(), ['installer_args', 'installer_upload']);
  } finally { s.close(); }
});

test('instalar: técnico numa loja; administrador em várias; entrega uma vez com link de uso do pedido; download confere; resultado só do IP certo', async () => {
  const s = await cenario();
  try {
    const inst = (await s.envia(EXE, { name: 'Driver impressora', file: 'driver.exe', args: '/S' })).data;
    const tec = await s.entra('tec');
    let r = await tec('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id, s.pdv.id] });
    assert.equal(r.status, 403, 'técnico não manda para duas lojas');
    r = await tec('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id, s.gerencia.id, s.tecpc.id] });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.deepEqual(r.data.created.map((x) => x.name).sort(), ['caixa', 'gerencia']);
    assert.deepEqual(r.data.skipped.map((x) => x.reason), ['máquina da rede de suporte']);
    // a mesma máquina não recebe dois pedidos ao mesmo tempo
    r = await s.req('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id, s.pdv.id] });
    assert.deepEqual(r.data.created.map((x) => x.name), ['pdv']);
    assert.equal(r.data.skipped[0].reason, 'já tem uma instalação em andamento');

    // pedido aparece uma vez na consulta de cada minuto da própria máquina
    const ordem = await s.wake(s.caixa);
    assert.equal(ordem.name, 'Driver impressora');
    assert.equal(ordem.kind, 'exe');
    assert.equal(ordem.args, '/S');
    assert.equal(ordem.sha256, inst.sha256);
    assert.equal(ordem.bytes, EXE.length);
    assert.equal(ordem.timeoutSec, 1800);
    assert.equal(ordem.by, 'tec');
    assert.match(ordem.url, /^http:\/\/vpn\.x\/api\/app\/installer\/\d+\?t=[\w-]{32}$/);
    assert.equal(await s.wake(s.caixa), null, 'entregue uma vez');

    // download: só com o token certo, do pedido certo
    const local = ordem.url.replace('http://vpn.x', s.base);
    let d = await fetch(local);
    assert.equal(d.status, 200);
    assert.ok(Buffer.from(await d.arrayBuffer()).equals(EXE));
    assert.equal((await fetch(local.replace(/t=.*/, 't=errado'))).status, 404);
    assert.equal((await fetch(local.replace(/installer\/(\d+)/, (m, n) => `installer/${Number(n) + 1}`))).status, 404, 'token de outro pedido');
    const gerOrdem = await s.wake(s.gerencia);
    assert.notEqual(gerOrdem.url.split('t=')[1], ordem.url.split('t=')[1]);

    // resultado: só do IP que recebeu
    await s.result(s.gerencia, { id: ordem.id, status: 'feito', exitCode: 0 });
    let runs = (await s.req('GET', '/api/admin/install-runs')).data;
    assert.equal(runs.find((x) => x.id === ordem.id).status, 'entregue', 'outra máquina não fecha o pedido');
    await s.result(s.caixa, { id: ordem.id, status: 'reiniciar', exitCode: 3010, detail: 'x'.repeat(900), user: 'CAIXA\\op' });
    runs = (await s.req('GET', '/api/admin/install-runs')).data;
    const feito = runs.find((x) => x.id === ordem.id);
    assert.equal(feito.status, 'reiniciar');
    assert.equal(feito.exitCode, 3010);
    assert.equal(feito.detail.length, 400);
    assert.equal(feito.windowsUser, 'CAIXA\\op');
    assert.equal((await fetch(local)).status, 404, 'link morre com o resultado');
    // status desconhecido vira falhou
    await s.result(s.gerencia, { id: gerOrdem.id, status: 'qualquer' });
    assert.equal((await s.req('GET', `/api/admin/install-runs?node=${s.gerencia.id}`)).data[0].status, 'falhou');

    // máquina offline não recebe; o pedido espera
    const audit = (await s.req('GET', '/api/admin/audit')).data.filter((x) => x.action === 'installer_install');
    assert.equal(audit.length, 2);
  } finally { s.close(); }
});

test('prazos: não buscou em 1 hora vence; link vale 45 minutos; sem resultado em 1 hora; apagar cancela e tira o arquivo', async () => {
  const s = await cenario();
  try {
    const inst = (await s.envia(MSI, { name: 'Leitor', file: 'leitor.msi' })).data;
    await s.req('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id, s.gerencia.id, s.pdv.id] });
    s.avancar(61 * MIN);
    assert.equal(await s.wake(s.caixa), null);
    let runs = (await s.req('GET', '/api/admin/install-runs')).data;
    assert.ok(runs.every((x) => x.status === 'vencido'), JSON.stringify(runs.map((x) => x.status)));

    await s.req('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id, s.gerencia.id] });
    const o = await s.wake(s.caixa);
    const local = o.url.replace('http://vpn.x', s.base);
    s.avancar(46 * MIN);
    assert.equal((await fetch(local)).status, 404, 'link vencido');
    s.avancar(15 * MIN);
    runs = (await s.req('GET', `/api/admin/install-runs?node=${s.caixa.id}`)).data;
    assert.equal(runs[0].status, 'sem_resultado');
    await s.result(s.caixa, { id: o.id, status: 'feito' });
    assert.equal((await s.req('GET', `/api/admin/install-runs?node=${s.caixa.id}`)).data[0].status, 'sem_resultado', 'resultado tardio não vale');

    // pedido entregue e depois instalador apagado: link morre; pendente vence
    await s.req('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id] });
    const o2 = await s.wake(s.caixa);
    const r = await s.req('DELETE', `/api/admin/installers/${inst.id}`);
    assert.equal(r.status, 200);
    assert.equal((await fetch(o2.url.replace('http://vpn.x', s.base))).status, 404);
    runs = (await s.req('GET', '/api/admin/install-runs')).data;
    assert.ok(runs.every((x) => !['pendente', 'entregue'].includes(x.status)));
    assert.deepEqual(fs.readdirSync(path.join(s.dataDir, 'instaladores')), [], 'arquivo apagado do VPS');
    assert.equal((await s.req('GET', '/api/admin/installers')).data.length, 0);
    assert.equal((await s.req('POST', `/api/admin/installers/${inst.id}/install`, { nodes: [s.caixa.id] })).status, 404);
  } finally { s.close(); }
});

test('upload grande demais: recusado pelo tamanho declarado e, sem ele, ao passar de 300 MB, sem sobrar arquivo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-in-'));
  const db = openDb(dir);
  const inst = createInstallers({ db, hs: { listNodes: async () => [] }, dataDir: dir });
  await assert.rejects(inst.upload(Readable.from([EXE]), { name: 'Grande', fileName: 'g.exe', declaredBytes: MAX_INSTALLER_BYTES + 1 }), /300 MB/);
  // fluxo que passa do limite sem declarar o tamanho
  const pedaco = Buffer.alloc(32 * 1024 * 1024);
  pedaco.write('MZ');
  let n = 0;
  const grande = new Readable({ read() { n += 1; this.push(n <= 10 ? pedaco : null); } });
  await assert.rejects(inst.upload(grande, { name: 'Grande', fileName: 'g.exe' }), /300 MB/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'instaladores')), []);
  // envio interrompido
  const cortado = new Readable({ read() {} });
  cortado.push(EXE);
  const p = inst.upload(cortado, { name: 'Cortado', fileName: 'c.exe' });
  setTimeout(() => cortado.destroy(), 20);
  await assert.rejects(p, /interrompido/);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'instaladores')), []);
  assert.equal(inst.list().length, 0);
});

test('implantação: instaladores fora do backup do VPS', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'backup.sh'), 'utf8'), /tar -czf "\$file" .*--exclude=data\/panel\/instaladores /);
});

test('migração: banco antigo ganha as tabelas de instalação', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-in-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  const db = openDb(dir);
  for (const t of ['installers', 'install_runs']) assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(t), t);
});
