// Sobe o painel do jeito que o contêiner sobe (node src/server.js, com o .env no ambiente)
// e confere que ele continua de pé. Pega erro que só aparece na execução direta, fora do createApp:
// o #38 passou no CI e caiu na VPS com "alerts is not defined" logo depois do listen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const panelDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// porta livre: abre e fecha um servidor na porta 0
async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// Headscale mínimo: responde lista vazia para tudo, o bastante para a sincronização de subida
async function fakeHeadscale() {
  const s = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    let body = '{}';
    if (req.url.startsWith('/api/v1/user')) body = req.method === 'GET' ? '{"users":[]}' : '{"user":{"id":"1","name":"x"}}';
    else if (req.url.startsWith('/api/v1/node')) body = '{"nodes":[]}';
    else if (req.url.startsWith('/api/v1/policy')) body = req.method === 'GET' ? '{"policy":""}' : '{"policy":""}';
    else if (req.url.startsWith('/api/v1/preauthkey')) body = '{"preAuthKeys":[]}';
    res.end(body);
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) };
}

async function bootPanel(extraEnv) {
  const hs = await fakeHeadscale();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-subida-'));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port), DATA_DIR: dataDir,
    HEADSCALE_URL: hs.url, HEADSCALE_API_KEY: 'chave-de-teste', LOGIN_SERVER: 'https://hs.exemplo', PUBLIC_URL: 'https://vpn.exemplo',
    ADMIN_USER: 'admin', ADMIN_PASSWORD: 'senha-muito-forte', SESSION_SECRET: 'segredo-de-teste', TRUST_PROXY: '1',
    // as tarefas periódicas (varredura de minuto, resumo semanal, conferência do Telegram) rodam logo, dentro da espera do teste
    STARTUP_TIMERS_MS: '300',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], { cwd: panelDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });

  const stop = async () => {
    if (!exited) { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)); }
    await hs.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return { port, stop, output: () => out, exited: () => exited };
}

// espera o painel responder em /health, e depois confere que ele continua vivo um pouco além disso
async function assertStaysUp(p) {
  let health = null;
  for (let i = 0; i < 100 && !p.exited() && !health; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${p.port}/health`);
      if (r.ok) health = r.status;
    } catch { /* ainda subindo */ }
    if (!health) await sleep(100);
  }
  assert.equal(p.exited(), null, `o painel saiu na subida:\n${p.output()}`);
  assert.equal(health, 200, `o painel não respondeu em /health:\n${p.output()}`);
  // passa da primeira execução das tarefas periódicas (STARTUP_TIMERS_MS)
  await sleep(2500);
  assert.equal(p.exited(), null, `o painel caiu depois de subir:\n${p.output()}`);
  assert.doesNotMatch(p.output(), /ReferenceError|TypeError|is not defined/, p.output());
  return p.output();
}

test('o painel sobe com node src/server.js só com o .env mínimo', { timeout: 30000 }, async () => {
  const p = await bootPanel({});
  try {
    const out = await assertStaysUp(p);
    assert.match(out, /ouvindo na porta/);
    assert.match(out, /Redes e política sincronizadas com o Headscale/);
  } finally { await p.stop(); }
});

test('o painel sobe com Telegram, WhatsApp e e-mail configurados', { timeout: 30000 }, async () => {
  const p = await bootPanel({
    TELEGRAM_BOT_TOKEN: '123:abc', TELEGRAM_CHAT_ID: '1', TELEGRAM_APPROVER_IDS: '1',
    WHATSAPP_PROVIDER: 'callmebot', WHATSAPP_PHONE: '5562999990000', WHATSAPP_API_KEY: '123456',
    RESUMO_SEMANAL: 'sex 17:00',
    // e-mail para um servidor que não existe: a varredura dos relatórios roda (STARTUP_TIMERS_MS) e não pode derrubar o painel
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '9', SMTP_SEGURANCA: 'nenhuma', EMAIL_FROM: 'painel@rgconnect.tech', EMAIL_TO: 'eu@rgconnect.tech',
  });
  try {
    const out = await assertStaysUp(p);
    assert.match(out, /Avisos pelo WhatsApp ativados/);
    assert.match(out, /Avisos pelo Telegram ativados/);
    assert.match(out, /Resumo semanal ativado/);
    assert.match(out, /Avisos da saúde do servidor ativados/);
    assert.match(out, /E-mail ativado \(avisos para 1 endereço/);
  } finally { await p.stop(); }
});
