// Robustez e higiene do painel: cabeçalhos de segurança, página 404 em português, cache revalidado da interface,
// /health que confere o banco, espera do SQLite, limpeza dos pedidos de ajuda e encerramento limpo com SIGTERM.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';
import { sqlTime } from '../src/sessions-log.js';

const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('cabeçalhos de segurança saem do próprio painel (páginas, API e arquivos da interface)', async () => {
  const s = await startServer();
  try {
    for (const url of ['/admin', '/entrar?convite=ABCD-EFGH', '/api/public/info', '/static/admin.js', '/naoexiste']) {
      const r = await fetch(s.base + url);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff', url);
      assert.equal(r.headers.get('referrer-policy'), 'no-referrer', `${url}: o código do convite não vaza pelo Referer`);
      assert.equal(r.headers.get('x-frame-options'), 'DENY', url);
      assert.match(r.headers.get('permissions-policy') || '', /camera=\(\)/, url);
      assert.match(r.headers.get('content-security-policy') || '', /script-src 'self'/, url);
      assert.equal(r.headers.get('x-powered-by'), null, url);
    }
  } finally { s.close(); }
});

test('endereço inexistente: página em português (fora da API) e JSON (na API)', async () => {
  const s = await startServer();
  try {
    const r = await fetch(s.base + '/pagina-que-nao-existe');
    assert.equal(r.status, 404);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.match(html, /<html lang="pt-BR">/);
    assert.match(html, /Página não encontrada/);
    assert.doesNotMatch(html, /Cannot GET/);
    assert.doesNotMatch(html, /<script/, 'sem JavaScript: a CSP não permite inline');
    const api = await fetch(s.base + '/api/nada-aqui');
    assert.equal(api.status, 404);
    assert.deepEqual(await api.json(), { error: 'Rota não encontrada.' });
    assert.equal((await fetch(s.base + '/static/nao-existe.js')).status, 404);
  } finally { s.close(); }
});

test('arquivos da interface: o navegador guarda e revalida (304); API e páginas continuam sem cache', async () => {
  const s = await startServer();
  try {
    const r = await fetch(s.base + '/static/admin.js');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    const etag = r.headers.get('etag');
    assert.ok(etag, 'tem ETag');
    // node:http e não fetch: o fetch acrescenta "Cache-Control: no-cache" ao If-None-Match, o que o navegador não faz ao revalidar
    const status = await new Promise((resolve, reject) => {
      http.get(s.base + '/static/admin.js', { headers: { 'If-None-Match': etag } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
    });
    assert.equal(status, 304, 'sem mudança: não baixa de novo');
    for (const url of ['/admin', '/api/public/info']) assert.equal((await fetch(s.base + url)).headers.get('cache-control'), 'no-store', url);
  } finally { s.close(); }
});

test('/health: "ok" com o banco de pé, 503 quando o banco não responde', async () => {
  const s = await startServer();
  try {
    const ok = await fetch(s.base + '/health');
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'ok');
    s.parts.db.close();
    const bad = await fetch(s.base + '/health');
    assert.equal(bad.status, 503);
    assert.equal(await bad.text(), 'banco indisponível');
  } finally { s.close(); }
});

test('banco: espera até 5 s por um bloqueio (backup, sqlite3 aberto) em vez de errar na hora', async () => {
  const s = await startServer();
  try {
    assert.equal(s.parts.db.prepare('PRAGMA busy_timeout').get().timeout, 5000);
  } finally { s.close(); }
});

test('pedidos de ajuda, mensagens e espera entre pedidos: a varredura apaga o que passou do prazo', async () => {
  const s = await startServer();
  try {
    const db = s.parts.db;
    const dias = (d) => sqlTime(Date.now() - d * 86400e3);
    db.prepare('INSERT INTO help_cooldown (ip, at) VALUES (?, ?), (?, ?)').run('100.64.0.1', dias(2), '100.64.0.2', sqlTime(Date.now()));
    const ins = db.prepare('INSERT INTO help_requests (ip, node_id, node_name, network, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('100.64.0.1', '1', 'caixa', 'nca', 'velho', dias(401));
    ins.run('100.64.0.1', '1', 'caixa', 'nca', 'do ano', dias(300));
    const msg = db.prepare('INSERT INTO machine_messages (node_id, ip, text, sent_by, created_at) VALUES (?, ?, ?, ?, ?)');
    msg.run('1', '100.64.0.1', 'velha', 'admin', dias(181));
    msg.run('1', '100.64.0.1', 'recente', 'admin', dias(10));

    s.parts.helpDesk.sweep();

    assert.deepEqual(db.prepare('SELECT ip FROM help_cooldown').all().map((r) => r.ip), ['100.64.0.2'], 'espera vencida sai, a atual fica');
    assert.deepEqual(db.prepare('SELECT text FROM help_requests').all().map((r) => r.text), ['do ano'], 'o relatório mensal ainda tem o último ano');
    assert.deepEqual(db.prepare('SELECT text FROM machine_messages').all().map((r) => r.text), ['recente']);
  } finally { s.close(); }
});

// ---------- encerramento limpo (node src/server.js, como no contêiner) ----------

async function freePort() {
  const srv = http.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

test('SIGTERM: o painel fecha o servidor e o banco e sai com código 0 em menos de 5 s', async () => {
  const hs = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    let body = '{}';
    if (req.url.startsWith('/api/v1/user')) body = req.method === 'GET' ? '{"users":[]}' : '{"user":{"id":"1","name":"x"}}';
    else if (req.url.startsWith('/api/v1/node')) body = '{"nodes":[]}';
    else if (req.url.startsWith('/api/v1/policy')) body = '{"policy":""}';
    else if (req.url.startsWith('/api/v1/preauthkey')) body = '{"preAuthKeys":[]}';
    res.end(body);
  });
  await new Promise((r) => hs.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-sigterm-'));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port), DATA_DIR: dataDir,
    HEADSCALE_URL: `http://127.0.0.1:${hs.address().port}`, HEADSCALE_API_KEY: 'chave-de-teste', LOGIN_SERVER: 'https://hs.exemplo',
    PUBLIC_URL: 'https://vpn.exemplo', ADMIN_USER: 'admin', ADMIN_PASSWORD: 'senha-muito-forte', SESSION_SECRET: 'segredo-de-teste', TRUST_PROXY: '1',
  };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { cwd: panelDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })));
  try {
    const t0 = Date.now();
    while (!out.includes('ouvindo na porta') && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, /ouvindo na porta/, out);
    // uma conexão mantida aberta (keep-alive) não segura o encerramento
    const agent = new http.Agent({ keepAlive: true });
    await new Promise((r) => http.get({ host: '127.0.0.1', port, path: '/health', agent }, (res) => { res.resume(); res.on('end', r); }));
    const t1 = Date.now();
    child.kill('SIGTERM');
    const r = await exited;
    agent.destroy();
    assert.deepEqual(r, { code: 0, signal: null }, `saiu sozinho e sem erro (${out.slice(-300)})`);
    assert.ok(Date.now() - t1 < 5000, 'em menos de 5 s');
    assert.match(out, /Recebido SIGTERM: encerrando o painel\./);
    assert.doesNotMatch(out, /demorou mais de 5 s/);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await new Promise((r) => hs.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
