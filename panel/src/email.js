// Avisos e relatórios por e-mail (SMTP), sem dependência nova: o cliente SMTP abaixo fala só o necessário do protocolo.
// Configure no .env:
//   SMTP_HOST        servidor SMTP (ex.: smtp.gmail.com, smtp.office365.com, o servidor da sua hospedagem)
//   SMTP_PORT        porta (padrão 587; 465 quando SMTP_SEGURANCA=ssl)
//   SMTP_SEGURANCA   starttls (padrão: conecta e liga a criptografia), ssl (criptografado desde o início, porta 465)
//                    ou nenhuma (só para um servidor do próprio VPS e sem senha)
//   SMTP_USER        usuário do SMTP (vazio = sem login)
//   SMTP_PASSWORD    senha do SMTP (no Gmail, uma "senha de app")
//   EMAIL_FROM       remetente (padrão: SMTP_USER)
//   EMAIL_TO         quem recebe os avisos (separe por vírgula). Vazio = e-mail só para os relatórios mensais dos clientes
//   EMAIL_AVISOS     offline (padrão: os mesmos do WhatsApp) ou todos (os mesmos avisos do Telegram)
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import os from 'node:os';
import { plainText } from './notifier.js';

export const EMAIL_SECURITY = ['starttls', 'ssl', 'nenhuma'];
const ADDRESS_RE = /^[^\s@<>",;:()[\]\\]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
export const MAX_RECIPIENTS = 20;

/** Um endereço de e-mail simples (sem nome, sem comentários, sem quebra de linha). */
export const isEmail = (s) => typeof s === 'string' && s.length <= 254 && ADDRESS_RE.test(s);

/** Lista de endereços separados por vírgula, ponto e vírgula ou espaço. Lança com a explicação se algum for inválido. */
export function parseEmails(text, { max = MAX_RECIPIENTS } = {}) {
  const list = [...new Set(String(text || '').split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const bad = list.find((x) => !isEmail(x));
  if (bad) throw Object.assign(new Error(`E-mail inválido: ${bad.slice(0, 80)}`), { status: 400 });
  if (list.length > max) throw Object.assign(new Error(`No máximo ${max} e-mails.`), { status: 400 });
  return list;
}

/** Lê a configuração do .env. problem explica por que ficou desligado (vazio = tudo certo ou não configurado). */
export function emailConfig(env = {}) {
  const host = String(env.SMTP_HOST || '').trim();
  const security = String(env.SMTP_SEGURANCA || 'starttls').trim().toLowerCase() || 'starttls';
  const port = Number(env.SMTP_PORT || (security === 'ssl' ? 465 : 587));
  const user = String(env.SMTP_USER || '').trim();
  const password = String(env.SMTP_PASSWORD || '');
  const from = String(env.EMAIL_FROM || user).trim();
  let to = [];
  let problem = '';
  if (host) {
    try { to = parseEmails(env.EMAIL_TO); } catch (e) { problem = `EMAIL_TO: ${e.message}`; }
    if (problem) { /* já explicado */ } else if (!EMAIL_SECURITY.includes(security)) problem = `SMTP_SEGURANCA "${security}" não existe (use starttls, ssl ou nenhuma)`;
    else if (!Number.isInteger(port) || port < 1 || port > 65535) problem = 'SMTP_PORT inválida';
    else if (!isEmail(from)) problem = 'EMAIL_FROM vazio ou inválido (sem SMTP_USER, informe EMAIL_FROM)';
    else if (user && !password) problem = 'SMTP_PASSWORD vazio';
    else if (security === 'nenhuma' && user) problem = 'SMTP_SEGURANCA=nenhuma com usuário e senha: a senha iria sem criptografia (use starttls ou ssl)';
  }
  return { host, port, security, user, password, from, to, problem, all: String(env.EMAIL_AVISOS || '').trim().toLowerCase() === 'todos' };
}

/** Assunto com acentos (RFC 2047), numa linha só. */
export function encodeHeader(text) {
  const t = String(text).replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  return /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${Buffer.from(t, 'utf8').toString('base64')}?=`;
}

const b64lines = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');

/** Monta a mensagem MIME (texto e HTML). */
export function buildMessage({ from, to, subject, text, html, date = new Date(), messageId }) {
  const boundary = `rgc-${crypto.randomBytes(12).toString('hex')}`;
  const domain = from.split('@')[1] || 'rgconnect';
  const head = [
    `From: RGConnect <${from}>`,
    `To: ${to.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${messageId || `${crypto.randomUUID()}@${domain}`}>`,
    'MIME-Version: 1.0',
    'Auto-Submitted: auto-generated',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type, body) => [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', b64lines(body)].join('\r\n');
  return [...head, '', part('text/plain', text), part('text/html', html || `<pre>${text}</pre>`), `--${boundary}--`, ''].join('\r\n');
}

/**
 * Conversa SMTP mínima: EHLO, STARTTLS (ou SSL desde o início), AUTH PLAIN, MAIL, RCPT, DATA, QUIT.
 * tlsOptions vai para tls.connect (os testes passam a CA do servidor simulado). Lança com a resposta do servidor.
 */
export async function smtpSend(cfg, { to, data, tlsOptions = {}, timeoutMs = 20000 }) {
  let sock = await new Promise((resolve, reject) => {
    const opts = { host: cfg.host, port: cfg.port };
    const s = cfg.security === 'ssl' ? tls.connect({ ...opts, servername: cfg.host, ...tlsOptions }) : net.connect(opts);
    s.once(cfg.security === 'ssl' ? 'secureConnect' : 'connect', () => resolve(s));
    s.once('error', reject);
    s.setTimeout(timeoutMs, () => s.destroy(new Error('O servidor de e-mail não respondeu a tempo.')));
  });
  let buf = '';
  let waiting = null;
  const onData = (d) => { buf += d.toString('utf8'); pump(); };
  const onError = (e) => { if (waiting) { const w = waiting; waiting = null; w.reject(e); } };
  function attach(s) { s.on('data', onData); s.on('error', onError); s.on('close', () => onError(new Error('O servidor de e-mail fechou a conexão.'))); }
  function pump() {
    if (!waiting) return;
    // resposta completa: última linha "NNN texto" (as anteriores são "NNN-texto")
    const lines = buf.split('\r\n');
    for (let i = 0; i < lines.length - 1; i += 1) {
      if (/^\d{3} /.test(lines[i]) || /^\d{3}$/.test(lines[i])) {
        const reply = lines.slice(0, i + 1);
        buf = lines.slice(i + 1).join('\r\n');
        const w = waiting; waiting = null;
        w.resolve({ code: Number(reply[i].slice(0, 3)), lines: reply.map((l) => l.slice(4)) });
        return;
      }
    }
  }
  const read = () => new Promise((resolve, reject) => { waiting = { resolve, reject }; pump(); });
  const expect = async (codes, what) => {
    const r = await read();
    if (!codes.includes(r.code)) throw new Error(`${what}: o servidor respondeu ${r.code} ${r.lines.join(' ').slice(0, 160)}`);
    return r;
  };
  const cmd = (line) => sock.write(`${line}\r\n`);
  const name = (os.hostname() || 'rgconnect').replace(/[^A-Za-z0-9.-]/g, '') || 'rgconnect';
  attach(sock);
  try {
    await expect([220], 'Conexão');
    cmd(`EHLO ${name}`);
    let ehlo = await expect([250], 'EHLO');
    if (cfg.security === 'starttls') {
      if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new Error('O servidor de e-mail não oferece STARTTLS (tente SMTP_SEGURANCA=ssl e a porta 465).');
      cmd('STARTTLS');
      await expect([220], 'STARTTLS');
      sock.removeAllListeners('data'); sock.removeAllListeners('error'); sock.removeAllListeners('close');
      const plain = sock;
      sock = await new Promise((resolve, reject) => {
        const s = tls.connect({ socket: plain, servername: cfg.host, ...tlsOptions });
        s.once('secureConnect', () => resolve(s));
        s.once('error', reject);
      });
      sock.setTimeout(timeoutMs, () => sock.destroy(new Error('O servidor de e-mail não respondeu a tempo.')));
      attach(sock);
      cmd(`EHLO ${name}`);
      ehlo = await expect([250], 'EHLO');
    }
    if (cfg.user) {
      cmd(`AUTH PLAIN ${Buffer.from(`\0${cfg.user}\0${cfg.password}`, 'utf8').toString('base64')}`);
      await expect([235], 'Login no servidor de e-mail (confira SMTP_USER e SMTP_PASSWORD)');
    }
    cmd(`MAIL FROM:<${cfg.from}>`);
    await expect([250], 'Remetente');
    for (const r of to) { cmd(`RCPT TO:<${r}>`); await expect([250, 251], `Destinatário ${r}`); }
    cmd('DATA');
    await expect([354], 'DATA');
    // linhas que começam com ponto ganham outro ponto (o ponto sozinho encerra a mensagem)
    sock.write(`${data.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')}\r\n.\r\n`);
    await expect([250], 'Envio');
    cmd('QUIT');
    await read().catch(() => {});
  } finally {
    sock.destroy();
  }
}

/** HTML de aviso (o mesmo do Telegram, com <b>) dentro de uma página simples de e-mail. */
export function alertHtml(html) {
  return `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1d2433">`
    + `<p>${String(html).replace(/\n/g, '<br>')}</p>`
    + '<p style="color:#6b7280;font-size:12px">Aviso automático do painel RGConnect.</p></body></html>';
}

export function createEmail({ env = {}, log = console, tlsOptions = {}, sendImpl = smtpSend } = {}) {
  const cfg = emailConfig(env);
  const enabled = !!(cfg.host && !cfg.problem);
  if (cfg.host && cfg.problem) log.error(`E-mail desligado: ${cfg.problem}.`);
  let listener = null;
  const setListener = (fn) => { listener = fn; };
  const record = (r) => { try { if (listener) listener(r); } catch (e) { log.error(`Histórico de avisos: ${e.message}`); } };
  // a senha nunca pode aparecer em mensagem de erro guardada
  const scrub = (t) => {
    let s = String(t);
    if (cfg.password) {
      s = s.split(cfg.password).join('***');
      s = s.split(Buffer.from(`\0${cfg.user}\0${cfg.password}`, 'utf8').toString('base64')).join('***');
    }
    return s;
  };

  /** Envia uma mensagem pronta. Nunca lança: retorna true/false e registra no histórico. */
  async function sendMessage({ to = cfg.to, subject, text, html, kind = 'aviso' }) {
    if (!enabled || !to.length) return false;
    const shown = `[E-mail] ${subject}`;
    try {
      const data = buildMessage({ from: cfg.from, to, subject, text, html });
      await sendImpl(cfg, { to, data, tlsOptions });
      record({ kind, ok: true, text: shown });
      return true;
    } catch (e) {
      log.error(`Falha ao enviar e-mail: ${scrub(e.message)}`);
      record({ kind, ok: false, text: shown, error: scrub(e.message).slice(0, 200) });
      return false;
    }
  }

  /** Aviso no formato do Telegram (HTML com <b>): o assunto é a primeira linha, sem marcação. */
  function send(html, { kind = 'aviso' } = {}) {
    const text = plainText(html);
    const subject = `RGConnect: ${text.split('\n')[0].slice(0, 120)}`;
    return sendMessage({ subject, text, html: alertHtml(html), kind });
  }

  return {
    enabled, alertsOn: enabled && cfg.to.length > 0, problem: cfg.problem, all: cfg.all, to: cfg.to,
    send, sendMessage, setListener,
  };
}
