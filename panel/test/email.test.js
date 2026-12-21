// E-mail (SMTP): cliente SMTP mínimo contra um servidor simulado (STARTTLS, SSL e login), avisos pelo e-mail e o relatório
// mensal enviado aos e-mails de cada loja.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { createNotifier } from '../src/notifier.js';
import { createWhatsApp, createAlerts } from '../src/whatsapp.js';
import { emailConfig, parseEmails, encodeHeader, buildMessage, smtpSend, createEmail, isEmail } from '../src/email.js';
import { previousMonth, reportEmailContent } from '../src/report-email.js';

const quieto = { error: () => {}, log: () => {} };
const SENHA_SMTP = 'senha-do-smtp-Ç9!';

// certificado próprio para o servidor simulado (o cliente confia nele só porque o teste passa a CA)
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-smtp-'));
let cert = null;
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(certDir, 'k.pem'), '-out', path.join(certDir, 'c.pem'),
    '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  cert = { key: fs.readFileSync(path.join(certDir, 'k.pem')), cert: fs.readFileSync(path.join(certDir, 'c.pem')) };
} catch { /* sem openssl: os testes de TLS são pulados */ }

/**
 * Servidor SMTP simulado. mode: 'starttls' (oferece STARTTLS), 'ssl' (TLS desde o início), 'plain' (sem TLS).
 * Guarda as mensagens recebidas; recusa login com senha diferente de SENHA_SMTP.
 */
async function fakeSmtp({ mode = 'starttls', offerStarttls = true, rejectRcpt = '' } = {}) {
  const got = { mails: [], auth: [], tlsUsed: false, commands: [] };
  const handler = (sock0) => {
    let sock = sock0;
    let secured = mode === 'ssl';
    let buf = '';
    let inData = false;
    let data = '';
    let mail = null;
    const say = (l) => sock.write(`${l}\r\n`);
    const onData = (d) => {
      buf += d.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          data += buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          mail.data = data.replace(/^\.\./gm, '.');
          got.mails.push(mail);
          say('250 OK guardado');
          continue;
        }
        const i = buf.indexOf('\r\n');
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        got.commands.push(line.startsWith('AUTH') ? 'AUTH ***' : line);
        const up = line.toUpperCase();
        if (up.startsWith('EHLO')) {
          const tlsOk = mode === 'starttls' && offerStarttls && !secured;
          sock.write(`250-simulado\r\n${tlsOk ? '250-STARTTLS\r\n' : ''}250 AUTH PLAIN\r\n`);
        } else if (up === 'STARTTLS') {
          say('220 pode começar');
          sock.removeListener('data', onData);
          const secure = new tls.TLSSocket(sock, { isServer: true, ...cert });
          secure.on('data', onData);
          secure.on('error', () => {});
          got.tlsUsed = true;
          secured = true;
          sock = secure;
        } else if (up.startsWith('AUTH PLAIN ')) {
          const [, user, pass] = Buffer.from(line.slice(11), 'base64').toString('utf8').split('\0');
          got.auth.push(user);
          say(pass === SENHA_SMTP ? '235 ok' : '535 5.7.8 Authentication credentials invalid');
        } else if (up.startsWith('MAIL FROM:')) { mail = { from: line.slice(10), to: [] }; say('250 ok'); }
        else if (up.startsWith('RCPT TO:')) {
          if (rejectRcpt && line.includes(rejectRcpt)) say('550 5.1.1 mailbox unavailable');
          else { mail.to.push(line.slice(8)); say('250 ok'); }
        } else if (up === 'DATA') { inData = true; data = ''; say('354 manda'); }
        else if (up === 'QUIT') { say('221 tchau'); sock.end(); }
        else say('502 não entendi');
      }
    };
    sock.on('data', onData);
    sock.on('error', () => {});
    say('220 simulado ESMTP');
  };
  const server = mode === 'ssl' ? tls.createServer({ ...cert }, (s) => { got.tlsUsed = true; handler(s); }) : net.createServer(handler);
  await new Promise((r) => server.listen(0, r));
  return { got, port: server.address().port, close: () => server.close() };
}

const cfgFor = (port, extra = {}) => ({ ...emailConfig({ SMTP_HOST: 'localhost', SMTP_PORT: String(port), SMTP_USER: 'avisos@rg.com.br', SMTP_PASSWORD: SENHA_SMTP, EMAIL_TO: 'eu@rg.com.br', ...extra }) });
const ca = () => ({ ca: cert.cert });

test('emailConfig: explica o que falta; senha sem criptografia é recusada', () => {
  assert.equal(emailConfig({}).problem, '');
  assert.equal(emailConfig({ SMTP_HOST: 'smtp.x' }).problem, 'EMAIL_FROM vazio ou inválido (sem SMTP_USER, informe EMAIL_FROM)');
  assert.match(emailConfig({ SMTP_HOST: 'smtp.x', SMTP_USER: 'a@b.com' }).problem, /SMTP_PASSWORD/);
  assert.match(emailConfig({ SMTP_HOST: 'smtp.x', SMTP_USER: 'a@b.com', SMTP_PASSWORD: 'x', SMTP_SEGURANCA: 'nenhuma' }).problem, /sem criptografia/);
  assert.match(emailConfig({ SMTP_HOST: 'smtp.x', EMAIL_FROM: 'a@b.com', SMTP_SEGURANCA: 'tls13' }).problem, /não existe/);
  assert.match(emailConfig({ SMTP_HOST: 'smtp.x', EMAIL_FROM: 'a@b.com', EMAIL_TO: 'eu@x.com, nao-e-email' }).problem, /EMAIL_TO/);
  const ok = emailConfig({ SMTP_HOST: 'smtp.x', SMTP_USER: 'a@b.com', SMTP_PASSWORD: 'x', EMAIL_TO: 'Eu@X.com; voce@x.com eu@x.com' });
  assert.equal(ok.problem, '');
  assert.equal(ok.port, 587);
  assert.equal(ok.from, 'a@b.com');
  assert.deepEqual(ok.to, ['eu@x.com', 'voce@x.com']);
  assert.equal(emailConfig({ SMTP_HOST: 'smtp.x', EMAIL_FROM: 'a@b.com', SMTP_SEGURANCA: 'ssl' }).port, 465);
  assert.equal(emailConfig({ SMTP_HOST: 'smtp.x', EMAIL_FROM: 'a@b.com', SMTP_SEGURANCA: 'nenhuma' }).problem, '', 'servidor local sem senha');
});

test('endereços e cabeçalhos: nada de quebra de linha nem endereço estranho', () => {
  assert.ok(isEmail('a.b+c@loja-1.com.br'));
  for (const x of ['a@b', 'a b@c.com', 'a@b.com\r\nBcc: x@y.com', '<a@b.com>', 'a@-b.com', '"a"@b.com']) assert.ok(!isEmail(x), x);
  assert.throws(() => parseEmails('a@b.com, c@d.com\nBcc:x@y.com'), /inválido/);
  assert.throws(() => parseEmails(Array.from({ length: 21 }, (_, i) => `u${i}@x.com`).join(',')), /No máximo 20/);
  assert.deepEqual(parseEmails(''), []);
  assert.equal(encodeHeader('Loja caiu'), 'Loja caiu');
  assert.equal(encodeHeader('Linha\r\nBcc: x@y.com'), 'Linha Bcc: x@y.com');
  const enc = encodeHeader('Relatório de dezembro');
  assert.match(enc, /^=\?UTF-8\?B\?/);
  assert.equal(Buffer.from(enc.slice(10, -2), 'base64').toString('utf8'), 'Relatório de dezembro');
  const m = buildMessage({ from: 'a@b.com', to: ['c@d.com'], subject: 'Oi', text: 'olá', html: '<b>olá</b>' });
  assert.match(m, /^From: RGConnect <a@b\.com>\r\n/);
  assert.match(m, /Content-Type: multipart\/alternative/);
  assert.match(m, new RegExp(Buffer.from('olá').toString('base64')));
});

test('SMTP com STARTTLS e login: a mensagem chega; ponto no começo da linha não encerra a mensagem', { skip: !cert && 'sem openssl' }, async () => {
  const srv = await fakeSmtp();
  try {
    const cfg = cfgFor(srv.port);
    const data = buildMessage({ from: cfg.from, to: ['eu@rg.com.br', 'outro@rg.com.br'], subject: 'Teste', text: 'x', html: 'x' }) + '\r\n.linha com ponto\r\n';
    await smtpSend(cfg, { to: ['eu@rg.com.br', 'outro@rg.com.br'], data, tlsOptions: ca() });
    assert.equal(srv.got.tlsUsed, true, 'ligou a criptografia antes do login');
    assert.deepEqual(srv.got.auth, ['avisos@rg.com.br']);
    assert.ok(srv.got.commands.indexOf('STARTTLS') < srv.got.commands.indexOf('AUTH ***'), 'STARTTLS antes do AUTH');
    assert.equal(srv.got.mails.length, 1);
    assert.deepEqual(srv.got.mails[0].to, ['<eu@rg.com.br>', '<outro@rg.com.br>']);
    assert.match(srv.got.mails[0].data, /\r\n\.linha com ponto/);
  } finally { srv.close(); }
});

test('SMTP: sem STARTTLS oferecido, não manda a senha; certificado não confiável também para', { skip: !cert && 'sem openssl' }, async () => {
  const semTls = await fakeSmtp({ offerStarttls: false });
  try {
    await assert.rejects(smtpSend(cfgFor(semTls.port), { to: ['eu@rg.com.br'], data: 'x', tlsOptions: ca() }), /não oferece STARTTLS/);
    assert.deepEqual(semTls.got.auth, [], 'a senha não saiu');
  } finally { semTls.close(); }
  const srv = await fakeSmtp();
  try {
    await assert.rejects(smtpSend(cfgFor(srv.port), { to: ['eu@rg.com.br'], data: 'x' }), /self-signed|certificate/i);
    assert.deepEqual(srv.got.auth, []);
  } finally { srv.close(); }
});

test('SMTP com SSL desde o início (porta 465)', { skip: !cert && 'sem openssl' }, async () => {
  const srv = await fakeSmtp({ mode: 'ssl' });
  try {
    await smtpSend(cfgFor(srv.port, { SMTP_SEGURANCA: 'ssl' }), { to: ['eu@rg.com.br'], data: 'Subject: x\r\n\r\noi', tlsOptions: ca() });
    assert.equal(srv.got.mails.length, 1);
    assert.equal(srv.got.tlsUsed, true);
  } finally { srv.close(); }
});

test('createEmail: senha errada e destinatário recusado viram falha no histórico, sem a senha', { skip: !cert && 'sem openssl' }, async () => {
  const srv = await fakeSmtp({ rejectRcpt: 'sumiu@' });
  try {
    const hist = [];
    const env = { SMTP_HOST: 'localhost', SMTP_PORT: String(srv.port), SMTP_USER: 'avisos@rg.com.br', SMTP_PASSWORD: 'errada-' + SENHA_SMTP, EMAIL_TO: 'eu@rg.com.br' };
    const ruim = createEmail({ env, log: quieto, tlsOptions: ca() });
    ruim.setListener((r) => hist.push(r));
    assert.equal(await ruim.send('🔴 <b>caixa</b> caiu'), false);
    assert.equal(hist[0].ok, false);
    assert.match(hist[0].error, /535/);
    assert.doesNotMatch(JSON.stringify(hist), /errada-/);

    const bom = createEmail({ env: { ...env, SMTP_PASSWORD: SENHA_SMTP, EMAIL_TO: 'eu@rg.com.br, sumiu@rg.com.br' }, log: quieto, tlsOptions: ca() });
    bom.setListener((r) => hist.push(r));
    assert.equal(await bom.send('🔴 <b>caixa</b> caiu'), false);
    assert.match(hist[1].error, /sumiu@rg\.com\.br/);

    const certo = createEmail({ env: { ...env, SMTP_PASSWORD: SENHA_SMTP }, log: quieto, tlsOptions: ca() });
    certo.setListener((r) => hist.push(r));
    assert.equal(await certo.send('🔴 <b>caixa</b> &lt;loja&gt; caiu\nsegunda linha', { kind: 'offline' }), true);
    assert.equal(hist[2].ok, true);
    assert.equal(hist[2].text, '[E-mail] RGConnect: 🔴 caixa <loja> caiu');
    const msg = srv.got.mails.at(-1).data;
    assert.match(msg, /Subject: =\?UTF-8\?B\?/);
    const corpo = msg.split(/\r\n\r\n/).slice(1).join('\n');
    assert.ok(corpo.length > 0);
  } finally { srv.close(); }
});

test('createAlerts: e-mail recebe os mesmos avisos do WhatsApp, ou todos com EMAIL_AVISOS=todos; sem EMAIL_TO, nenhum aviso', async () => {
  const fakeEmail = (all, to = ['eu@x.com']) => {
    const sent = [];
    return { sent, enabled: true, alertsOn: to.length > 0, all, send: async (html, o) => { sent.push(o.kind); return true; } };
  };
  const e1 = fakeEmail(false);
  const a = createAlerts({ telegram: createNotifier({}), whatsapp: createWhatsApp({}), email: e1 });
  assert.equal(a.enabled, true);
  assert.equal(a.email, true);
  assert.deepEqual(await a.sendEach('x', { kind: 'offline' }), { telegram: null, whatsapp: null, email: true });
  assert.deepEqual(await a.sendEach('x', { kind: 'pedido_entrada' }), { telegram: null, whatsapp: null, email: null });
  assert.deepEqual(e1.sent, ['offline']);
  const e2 = fakeEmail(true);
  await createAlerts({ telegram: null, whatsapp: null, email: e2 }).send('x', { kind: 'pedido_entrada' });
  assert.deepEqual(e2.sent, ['pedido_entrada']);
  const soRelatorio = fakeEmail(true, []);
  assert.equal(createAlerts({ telegram: null, whatsapp: null, email: soRelatorio }).enabled, false);
});

test('previousMonth e conteúdo do e-mail do relatório (versão do cliente)', () => {
  assert.equal(previousMonth(Date.parse('2027-01-01T11:00:00Z')), '2026-12');
  assert.equal(previousMonth(Date.parse('2027-01-01T02:00:00Z')), '2026-11', 'ainda é 31/12 em Brasília');
  assert.equal(previousMonth(Date.parse('2026-07-15T12:00:00Z')), '2026-06');
  const c = reportEmailContent({
    month: '2026-12', network: { displayName: 'Loja <Centro>' },
    availability: { pct: 99.5, drops: 2, machines: [{ name: 'caixa', pct: 99.5, drops: 2 }, { name: 'novo', pct: null, drops: 0 }] },
    help: { total: 2, resolved: 1, open: 1 }, sessions: { count: 3, seconds: 5400 },
  }, { publicUrl: 'https://vpn.x', networkId: 7 });
  assert.equal(c.subject, 'Relatório de dezembro de 2026: Loja <Centro>');
  assert.match(c.text, /Disponibilidade: 99,5%/);
  assert.match(c.text, /- novo: sem medição/);
  assert.match(c.text, /https:\/\/vpn\.x\/relatorio\?rede=7&mes=2026-12/);
  assert.match(c.html, /Loja &lt;Centro&gt;/);
  assert.doesNotMatch(c.html, /<Centro>/);
});

async function cenario() {
  let agora = Date.parse('2026-12-20T15:00:00Z');
  const enviados = [];
  const email = {
    enabled: true, alertsOn: false, all: false, to: [], problem: '',
    setListener() {},
    send: async () => true,
    sendMessage: async (m) => { enviados.push(m); return !m.to.includes('recusa@x.com'); },
  };
  const s = await startServer({}, { now: () => agora, email });
  s.avancar = (ms) => { agora += ms; };
  s.agora = (iso) => { agora = Date.parse(iso); };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: 'senha-da-rede-1' })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: 'senha-da-rede-1' })).data;
  const r = await s.req('POST', '/api/join', { network: 'loja', password: 'senha-da-rede-1', hostname: 'caixa' }, { admin: false });
  const node = s.hs._registerWithKey(r.data.authKey, 'caixa');
  const ip = node.ipAddresses.find((x) => x.includes('.'));
  await s.req('POST', '/api/app/help', { ip, text: 'texto secreto do pedido' }, { admin: false });
  return { s, loja, outra, enviados, email };
}

test('relatório por e-mail: só administrador configura; envio usa a versão do cliente', async () => {
  const { s, loja, enviados } = await cenario();
  try {
    assert.deepEqual((await s.req('GET', `/api/admin/networks/${loja.id}/report-emails`)).data, { emails: [], smtp: true, smtpProblem: null });
    assert.equal((await s.req('PUT', `/api/admin/networks/${loja.id}/report-emails`, { emails: 'x@y.com\r\nBcc: z@w.com' })).status, 400);
    assert.equal((await s.req('POST', `/api/admin/networks/${loja.id}/report/email`, {})).status, 400, 'sem e-mail cadastrado');
    const put = await s.req('PUT', `/api/admin/networks/${loja.id}/report-emails`, { emails: 'Gerente@Loja.com, dono@loja.com' });
    assert.deepEqual(put.data.emails, ['gerente@loja.com', 'dono@loja.com']);
    const env = await s.req('POST', `/api/admin/networks/${loja.id}/report/email`, { month: '2026-12' });
    assert.equal(env.status, 200, JSON.stringify(env.data));
    assert.equal(enviados.length, 1);
    assert.deepEqual(enviados[0].to, ['gerente@loja.com', 'dono@loja.com']);
    assert.equal(enviados[0].kind, 'relatorio_mensal');
    assert.match(enviados[0].subject, /dezembro de 2026: Loja/);
    assert.match(enviados[0].text, /1 pedido\(s\) de ajuda/);
    assert.doesNotMatch(enviados[0].text + enviados[0].html, /texto secreto/, 'versão do cliente: sem o texto dos pedidos');
    assert.ok((await s.req('GET', '/api/admin/audit')).data.some((x) => x.action === 'monthly_report_email'));
    assert.equal((await s.req('GET', '/api/admin/networks/999/report-emails')).status, 404);

    await s.req('POST', '/api/admin/users', { username: 'tec', password: 'senha-longa-123', role: 'tecnico' });
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'tec', password: 'senha-longa-123' }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const tec = (m, u, b) => fetch(s.base + u, { method: m, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: b ? JSON.stringify(b) : undefined });
    assert.equal((await tec('GET', `/api/admin/networks/${loja.id}/report-emails`)).status, 403);
    assert.equal((await tec('PUT', `/api/admin/networks/${loja.id}/report-emails`, { emails: 'a@b.com' })).status, 403);
    assert.equal((await tec('POST', `/api/admin/networks/${loja.id}/report/email`, {})).status, 403);
  } finally { await s.close(); }
});

test('relatório por e-mail automático: dia 1º a partir das 8h de Brasília, uma vez por mês, só redes com e-mail', async () => {
  const { s, loja, enviados } = await cenario();
  try {
    await s.req('PUT', `/api/admin/networks/${loja.id}/report-emails`, { emails: 'gerente@loja.com' });
    const sweep = () => s.parts.reportEmail.sweep();
    s.agora('2027-01-01T10:59:00Z');           // 07:59 em Brasília
    assert.deepEqual(await sweep(), []);
    s.agora('2027-01-01T11:00:00Z');           // 08:00
    const r = await sweep();
    assert.equal(r.length, 1);
    assert.equal(r[0].month, '2026-12');
    assert.equal(enviados.length, 1);
    assert.match(enviados[0].subject, /dezembro de 2026/);
    s.avancar(3600e3);
    assert.deepEqual(await sweep(), [], 'uma vez por mês');
    s.agora('2027-02-04T12:00:00Z');           // painel fora do ar até o dia 4: passou do prazo
    assert.deepEqual(await sweep(), []);
    s.agora('2027-03-02T12:00:00Z');           // dia 2: ainda manda o de fevereiro
    assert.equal((await sweep())[0].month, '2027-02');
    assert.equal(enviados.length, 2);
  } finally { await s.close(); }
});

test('teste de aviso e avisos enviados contam o e-mail', async () => {
  const sent = [];
  const email = { enabled: true, alertsOn: true, all: true, to: ['eu@x.com'], problem: '', setListener() {},
    send: async (h, o) => { sent.push(o.kind); return true; }, sendMessage: async () => true };
  const s = await startServer({}, { email });
  try {
    await s.login();
    const n = (await s.req('GET', '/api/admin/notifications')).data;
    assert.equal(n.emailAlerts, true);
    assert.equal(n.alerts, true);
    const t = await s.req('POST', '/api/admin/notifications/test');
    assert.equal(t.status, 200);
    assert.equal(t.data.email, true);
    assert.deepEqual(sent, ['teste']);
  } finally { await s.close(); }
});

test('banco antigo ganha a coluna report_emails', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-email-'));
  const db0 = openDb(dir);
  db0.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  db0.exec('ALTER TABLE networks DROP COLUMN report_emails');
  db0.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT report_emails FROM networks').get().report_emails, '');
  db.close();
});

test('docker-compose e .env.example levam as variáveis do e-mail para o painel', () => {
  const root = path.join(import.meta.dirname, '..', '..');
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  const envEx = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const v of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SEGURANCA', 'SMTP_USER', 'SMTP_PASSWORD', 'EMAIL_FROM', 'EMAIL_TO', 'EMAIL_AVISOS']) {
    assert.match(compose, new RegExp(`${v}: \\$\\{${v}:-\\}`), `${v} no docker-compose.yml`);
    assert.match(envEx, new RegExp(`^${v}=`, 'm'), `${v} no .env.example`);
  }
});
