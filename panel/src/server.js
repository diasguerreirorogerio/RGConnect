import express from 'express';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, audit } from './db.js';
import { createNotifier, createMonitor, escHtml } from './notifier.js';
import { createWhatsApp, createAlerts } from './whatsapp.js';
import { createEmail } from './email.js';
import { createReportEmail, ReportEmailError } from './report-email.js';
import { createApprover, parseApproverIds } from './telegram-approval.js';
import { searchAudit, auditActions, auditCsv } from './audit-search.js';
import { createNoticeLog } from './notice-log.js';
import { createUserStore, AuthError } from './users.js';
import { createHeadscale } from './headscale.js';
import { createService, UserError, normalizeHostname, cleanHealth } from './service.js';
import { createExitNodes, EXIT_DEFAULT_HOURS, EXIT_MAX_HOURS } from './exit-nodes.js';
import { createHelpDesk, HelpError } from './help-desk.js';
import { createTelegramCommands } from './telegram-commands.js';
import { createChat, ChatError } from './chat.js';
import { createWindowsEvents, EventsError } from './windows-events.js';
import { createPeripherals, PeripheralError } from './peripherals.js';
import { createScripts, ScriptError } from './scripts-lib.js';
import { createInstallers, InstallerError, MAX_INSTALLER_BYTES } from './installers.js';
import { createPgBackup, PgBackupError } from './pg-backup.js';
import { createLanDevices, LanDeviceError } from './lan-devices.js';
import { createAlertPause, PauseError } from './alert-pause.js';
import { createSessionTracker, recordPeerSessions, listSessions } from './sessions-log.js';
import { availabilityReport, availabilityCsv, currentMonth, monthOptions } from './availability.js';
import { monthlyReport } from './monthly-report.js';
import { createMetrics } from './metrics.js';
import { qualityReport } from './conn-quality.js';
import { createSpeedTests, SpeedError } from './speed-test.js';
import { createPublicIps, InternetError } from './public-ip.js';
import { createReboots, RebootError } from './reboots.js';
import { createScreenshots, ShotError } from './screenshots.js';
import { createConsents, ConsentError, CONSENT_KINDS } from './consents.js';
import { createQuickActions, QuickError } from './quick-actions.js';
import { createInventory } from './inventory.js';
import { createWeeklySummary } from './weekly-summary.js';
import { createServerHealth, createServerHealthAlerts, HEALTH_CHECK_MS } from './server-health.js';
import { createNotes } from './notes.js';
import { createGroups, GroupError } from './groups.js';
import { createSupportHours, supportHoursCsv, HoursError } from './support-hours.js';
import { createAccessReasons, cleanReason, ReasonError } from './access-reasons.js';
import { createMachineAlerts, diskProblems, healthProblems, certProblems } from './machine-alerts.js';
import { guacConfig, remoteLink, RemoteError, GUAC_LINK_MS } from './remote-desktop.js';
import { recordingConfig, createRecordings, RecordingError } from './recordings.js';
import {
  createSessionStore, parseCookies, COOKIE_NAME, createRateLimiter,
} from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

export function createApp(opts = {}) {
  const env = { ...process.env, ...opts.env };
  const required = ['HEADSCALE_URL', 'HEADSCALE_API_KEY', 'LOGIN_SERVER', 'PUBLIC_URL', 'ADMIN_PASSWORD', 'SESSION_SECRET'];
  for (const k of required) {
    if (!env[k]) throw new Error(`Variável de ambiente obrigatória ausente: ${k}`);
  }
  const adminUser = env.ADMIN_USER || 'admin';
  const totpSecret = env.ADMIN_TOTP_SECRET || '';
  const publicUrl = env.PUBLIC_URL.replace(/\/$/, '');
  const loginServer = env.LOGIN_SERVER.replace(/\/$/, '');
  const magicDomain = env.MAGIC_DNS_DOMAIN || 'rgconnect.internal';
  const secureCookie = publicUrl.startsWith('https://');

  const db = opts.db || openDb(env.DATA_DIR || './data');
  const hs = opts.hs || createHeadscale({ baseUrl: env.HEADSCALE_URL, apiKey: env.HEADSCALE_API_KEY });
  const svc = createService({ db, hs, loginServer, publicUrl, magicDomain, currentAppVersion: () => (appInfo() || {}).version || null, now: opts.now });
  const sessions = createSessionStore(db, env.SESSION_SECRET);
  const users = createUserStore(db, { ownerUser: adminUser, ownerPassword: env.ADMIN_PASSWORD, ownerTotp: totpSecret });
  const notifier = opts.notifier || createNotifier({ token: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID });
  // histórico dos avisos do Telegram (o notifier avisa cada envio, falho ou não)
  const noticeLog = createNoticeLog(db);
  if (notifier.setListener) notifier.setListener((r) => noticeLog.record(r));
  // WhatsApp (opcional): recebe os avisos de offline, ou todos com WHATSAPP_AVISOS=todos
  const whatsapp = opts.whatsapp || createWhatsApp({ env });
  if (whatsapp.setListener) whatsapp.setListener((r) => noticeLog.record(r));
  // e-mail (opcional): avisos para EMAIL_TO e o relatório mensal para os e-mails de cada loja
  const email = opts.email || createEmail({ env });
  if (email.setListener) email.setListener((r) => noticeLog.record(r));
  // todo aviso passa por aqui e vai para os canais configurados (Telegram, WhatsApp e/ou e-mail)
  const alerts = createAlerts({ telegram: notifier, whatsapp, email });
  // /offline, /ajuda e /status pelo Telegram: telegramCommands é criado mais abaixo (depende do helpDesk)
  const approver = opts.approver || createApprover({ notifier, svc, db, approverIds: parseApproverIds(env.TELEGRAM_APPROVER_IDS),
    commands: (cmd) => telegramCommands.run(cmd), now: opts.now });
  const monitor = createMonitor({ hs, db, notifier: alerts, offlineMinutes: Number(env.OFFLINE_ALERT_MINUTES || 10), now: opts.now });
  // registro de quando cada máquina ficou online (roda sempre, com ou sem Telegram)
  const sessionTracker = createSessionTracker({ db, hs });
  // inventário das máquinas (informado pelo app) e Wake-on-LAN
  const inventory = createInventory({ db, hs });
  const notes = createNotes(db);
  // grupos de lojas (etiquetas por cliente): filtro, mensagem e pausa de avisos para o grupo
  const groups = createGroups(db);
  // horas de suporte por cliente (conexões do PC de suporte + lançamentos manuais), para cobrança
  const supportHours = createSupportHours(db, { groups, now: opts.now || Date.now });
  // motivo de cada acesso aberto pelo painel (registro e relatório mensal)
  const accessReasons = createAccessReasons(db, { now: opts.now || Date.now });
  // ver a tela pelo navegador (Guacamole no VPS): só com GUACAMOLE_JSON_KEY no .env
  const guac = guacConfig(env);
  const remoteLinks = new Map();   // link de uso único -> { url do Guacamole, quem pediu, validade }
  if (guac.problem && !opts.quiet) console.error(`Tela pelo navegador desligada: ${guac.problem}.`);
  // gravação das sessões da tela pelo navegador (ligada por padrão quando a tela está configurada; GUACAMOLE_GRAVAR=0 desliga)
  const recCfg = recordingConfig(env, opts.dataDir || env.DATA_DIR || './data');
  const recordings = createRecordings({ db, cfg: { ...recCfg, enabled: recCfg.enabled && guac.enabled }, now: opts.now });
  // CPU, memória e tempo ligado (app 1.7.0+)
  const metrics = createMetrics({ db, hs, now: opts.now });
  // avisos de disco quase cheio e de problemas que o app encontrou (redes com "Avisar")
  const machineAlerts = createMachineAlerts({ db, hs, alerts, now: opts.now });
  // navegar pela internet de uma loja (exit node): só administrador liga, desliga sozinho
  const exitNodes = createExitNodes({ db, hs, now: opts.now, isClosed: (name) => svc.isNetworkClosed(name) });
  // pedido de ajuda pelo app e mensagem do suporte para a tela da loja
  const helpDesk = createHelpDesk({ db, hs, alerts, now: opts.now });
  const telegramCommands = createTelegramCommands({ db, hs, helpDesk, now: opts.now });
  // chat nos dois sentidos com a pessoa na máquina da loja (app 1.19+)
  const chat = createChat({ db, hs, alerts, now: opts.now });
  // erros do Windows e do PDV pelo log de eventos (app 1.20+)
  const winEvents = createWindowsEvents({ db, hs, alerts, now: opts.now });
  // periféricos do caixa: impressora, pinpad, balança (app 1.21+)
  const peripherals = createPeripherals({ db, hs, alerts, now: opts.now });
  // scripts PowerShell aprovados pelo administrador (app 1.22+)
  const scriptsLib = createScripts({ db, hs, now: opts.now });
  // instalar programas cadastrados pelo administrador (app 1.23+)
  const installers = createInstallers({ db, hs, dataDir: opts.dataDir || env.DATA_DIR || './data', now: opts.now });
  // backup do banco PostgreSQL da loja para o VPS pela VPN (app 1.24+); a política ganha a regra estreita de cada máquina ligada
  const pgBackup = createPgBackup({ db, hs, alerts, serverIp: env.BACKUP_SERVIDOR_IP, now: opts.now });
  svc.setExtraGrants((nodes) => pgBackup.grants(nodes));
  // aparelhos da rede local que o app da loja vigia (impressora fiscal, servidor do ERP, câmeras)
  const lanDevices = createLanDevices({ db, hs, alerts, now: opts.now });
  // pausar os avisos de uma loja por algumas horas (feriado, manutenção)
  const alertPause = createAlertPause({ db, hs, alerts, now: opts.now });
  // teste de velocidade da internet da loja, de madrugada (uma máquina por loja, app 1.14+)
  const speedTests = createSpeedTests({ db, hs, alerts, now: opts.now });
  // troca de internet da loja: o IP público de onde o app consulta o painel (só com TRUST_PROXY, atrás do Caddy)
  const publicIps = createPublicIps({ db, hs, alerts, now: opts.now });
  const reportEmail = createReportEmail({ db, svc, hs, email, publicUrl, now: opts.now || Date.now });
  // reiniciar uma máquina pelo painel (agora ou marcado), com aviso de 5 minutos na tela da loja (app 1.15+)
  const reboots = createReboots({ db, hs, alerts, now: opts.now });
  // print da tela sob pedido (a loja aceita na tela; app 1.16+)
  const screenshots = createScreenshots({ db, hs, now: opts.now });
  const consents = createConsents({ db, hs, now: opts.now });
  const quickActions = createQuickActions({ db, hs, now: opts.now });
  const serverHealth = createServerHealth({
    dataDir: opts.dataDir || env.DATA_DIR || './data', hs, env, now: opts.now, certProbe: opts.certProbe,
    appVersion: () => { try { return fs.readFileSync(path.join(ROOT, 'clients', 'windows', 'RGConnect.version'), 'utf8').trim(); } catch { return ''; } },
  });
  const healthAlerts = createServerHealthAlerts({ health: serverHealth, alerts, db, now: opts.now });
  const weekly = createWeeklySummary({ db, svc, inventory, alerts, env, dataDir: opts.dataDir || env.DATA_DIR || './data', now: opts.now });
  // 2FA obrigatório para as contas do banco (REQUIRE_2FA=1 no .env). O dono fica de fora: o 2FA dele vem do .env.
  const require2fa = String(env.REQUIRE_2FA || '') === '1';

  /** Acessos temporários vencidos: remove a máquina, registra e avisa. Roda a cada minuto. */
  async function sweepTemp() {
    const ended = await svc.sweepTempAccess();
    const motivo = { expirou: 'o tempo acabou e a máquina foi removida', removida: 'a máquina já tinha sido removida', nao_entrou: 'o convite foi usado mas a máquina não chegou a entrar' };
    for (const e of ended) {
      audit(db, { actor: 'sistema', action: 'temp_access_end', detail: { name: e.name, network: e.network, reason: e.reason } });
      if (e.reason === 'expirou') alerts.send(`⏱️ Acesso temporário de <b>${escHtml(e.name)}</b> na rede <b>${escHtml(e.network)}</b> terminou: ${motivo[e.reason]}.`, { kind: 'temp_access_end' });
    }
    return ended;
  }

  /** Saídas para a internet vencidas: tira a aprovação, registra e avisa. Roda a cada minuto. */
  async function sweepExit() {
    const ended = await exitNodes.sweep();
    for (const e of ended) {
      audit(db, { actor: 'sistema', action: 'exit_node_off', detail: { node: e.id, name: e.name, network: e.network, reason: e.reason } });
      if (e.reason === 'expirou') {
        alerts.send(`🌐 Acabou o tempo: o suporte não usa mais a internet de <b>${escHtml(e.name)}</b> (rede <b>${escHtml(e.network)}</b>).`, { kind: 'saida_internet' });
      }
      if (e.reason === 'fora_do_horario') {
        alerts.send(`🌐 A loja <b>${escHtml(e.network)}</b> saiu do horário de acesso: o suporte não usa mais a internet de <b>${escHtml(e.name)}</b>.`, { kind: 'saida_internet' });
      }
    }
    return ended;
  }

  /** Pausas de aviso vencidas: limpa, registra e avisa o que está fora. Roda a cada minuto. */
  async function sweepPause() {
    const ended = await alertPause.sweep();
    for (const e of ended) audit(db, { actor: 'sistema', action: 'alerts_resume', detail: { network: e.name, reason: 'prazo' } });
    return ended;
  }

  /** Horário de acesso: refaz a política quando uma rede entra ou sai do horário. Roda a cada minuto, antes das saídas. */
  async function sweepSchedule() {
    const changes = await svc.sweepSchedules();
    for (const c of changes) audit(db, { actor: 'sistema', action: c.closed ? 'network_closed' : 'network_opened', detail: { network: c.name } });
    return changes;
  }

  const loginLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 10 });
  const recoveryLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 10 });   // geração de códigos de recuperação, por conta
  const joinLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 20 });
  // Erros de senha por rede (soma de todos os IPs): trava palpites distribuídos na senha da rede.
  const networkGuessLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 10 });
  const reportLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 120 });
  const apiLimiter = createRateLimiter({ windowMs: 60e3, max: 300 });
  const pollLimiter = createRateLimiter({ windowMs: 60e3, max: 120 });
  const sessionsLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 60 });
  const inventoryLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 120 });
  const metricsLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 600 });
  // cada app consulta a cada minuto; uma loja inteira pode sair pelo mesmo IP público
  const wakePollLimiter = createRateLimiter({ windowMs: 60e3, max: 240 });
  const helpLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 30 });
  const chatLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 300 });   // mensagens da loja no chat, por endereço de origem
  const chatPollLimiter = createRateLimiter({ windowMs: 60e3, max: 240 });     // janela do chat aberta: uma consulta a cada 5 s por máquina
  const eventsLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 240 });  // erros do Windows: cada máquina manda a cada 15 minutos
  const installDlLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 60 });  // download de instalador pelo app (link de uso único)
  const periphLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 600 });  // periféricos: máquina vigiada manda a cada 2 minutos
  const checksLimiter = createRateLimiter({ windowMs: 60e3, max: 240 });     // resultado dos testes dos aparelhos, por endereço de origem   // pedidos de ajuda, por endereço de origem
  const totpSetupLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 10 });   // ativação do 2FA pela própria pessoa, por conta

  const app = express();
  app.locals.db = db;   // para o encerramento limpo (SIGTERM) fechar o banco
  app.locals.helpDesk = helpDesk;   // limpeza na varredura de cada minuto
  app.disable('x-powered-by');
  if (env.TRUST_PROXY) app.set('trust proxy', Number(env.TRUST_PROXY) || 1);
  else if (secureCookie && !opts.quiet) {
    console.warn('Aviso: TRUST_PROXY não definido com PUBLIC_URL https. Atrás de um proxy (Caddy), todos os acessos aparecem com o IP dele e os limites de tentativas viram globais.');
  }
  // corpo JSON pequeno em tudo, menos no inventário do app (a lista de programas passa de 32 KB), que tem o próprio limite
  const smallJson = express.json({ limit: '32kb' });
  const ownLimit = new Set(['/api/app/inventory', '/api/app/screenshot', '/api/app/peripherals', '/api/app/script']);
  app.use((req, res, next) => (ownLimit.has(req.path) ? next() : smallJson(req, res, next)));
  app.use((req, res, next) => {
    res.set('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.set('Cache-Control', 'no-store');
    // Também no próprio painel, e não só no Caddy: o Caddy do VPS de produção é o do servidor, montado à mão, e pode não ter
    // estes cabeçalhos. no-referrer importa porque os links de convite levam o código no endereço.
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
    });
    next();
  });

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  // Usado pelo HEALTHCHECK do Docker, pelo heartbeat e pelo atualizar.sh: só diz "ok" se o banco responde.
  app.get('/health', (req, res) => {
    try { db.prepare('SELECT 1').get(); } catch (e) {
      console.error(`Saúde: o banco não respondeu (${e.message})`);
      return res.status(503).type('text').send('banco indisponível');
    }
    res.type('text').send('ok');
  });

  // ---------- páginas ----------
  const page = (file) => (req, res) => res.sendFile(path.join(ROOT, 'public', file));
  app.get('/', (req, res) => res.redirect('/entrar'));
  app.get('/entrar', page('entrar.html'));
  app.get('/admin', page('admin.html'));
  app.get('/celular', page('celular.html'));
  app.get('/relatorio', page('relatorio.html'));
  // tocador das gravações da tela: o guacamole-common-js desenha imagens a partir de blobs
  app.get('/gravacao', (req, res, next) => {
    res.set('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    next();
  }, page('gravacao.html'));
  // Painel instalável (PWA): manifesto, service worker (só página "sem conexão") e a própria página offline.
  app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').sendFile(path.join(ROOT, 'public', 'manifest.webmanifest')));
  app.get('/sw.js', (req, res) => res.set({ 'Service-Worker-Allowed': '/' }).type('text/javascript').sendFile(path.join(ROOT, 'public', 'sw.js')));
  app.get('/offline.html', page('offline.html'));
  // Arquivos da interface: o navegador guarda, mas confere a cada abertura (304 quando não mudou). Assim uma atualização do
  // painel chega na hora, sem baixar tudo de novo a cada página no celular.
  app.use('/static', (req, res, next) => { res.set('Cache-Control', 'no-cache'); next(); },
    express.static(path.join(ROOT, 'public', 'static'), { cacheControl: false }));

  // Scripts de entrada (estilo Hamachi) com o endereço do painel já embutido.
  const psTemplate = fs.readFileSync(path.join(ROOT, 'clients', 'windows', 'entrar-rgconnect.ps1'), 'utf8');
  const shTemplate = fs.readFileSync(path.join(ROOT, 'clients', 'linux', 'entrar-rgconnect.sh'), 'utf8');
  // Modo silencioso (?silencioso=1, só com convite) e nome da máquina (?nome=caixa-01) para instalar vários caixas sem perguntas.
  // Tudo que entra no script passa por uma lista fechada de caracteres (o script é executado do jeito que chega).
  const fillTemplate = (tpl, invite, q = {}) => {
    const okInvite = /^[A-Z0-9]{6,16}$/.test(invite || '') ? invite : '';
    const silent = okInvite && ['1', 'sim', 'true'].includes(String(q.silencioso || '').toLowerCase()) ? '1' : '';
    let host = '';
    try { host = q.nome ? normalizeHostname(String(q.nome)) : ''; } catch { host = ''; }
    return tpl
      .replaceAll('__PANEL_URL__', publicUrl)
      .replaceAll('__LOGIN_SERVER__', loginServer)
      .replaceAll('__INVITE__', okInvite)
      .replaceAll('__SILENT__', silent)
      .replaceAll('__HOSTNAME__', host);
  };
  app.get('/entrar.ps1', (req, res) => {
    res.type('text/plain; charset=utf-8')
      .set('Content-Disposition', 'inline; filename="entrar-rgconnect.ps1"')
      .send(fillTemplate(psTemplate, String(req.query.convite || '').toUpperCase(), req.query));
  });
  // App de bandeja do Windows, com o endereço do painel (e o convite, se houver) embutido no final do exe.
  const exePath = path.join(ROOT, 'clients', 'windows', 'RGConnect.exe');
  const versionPath = path.join(ROOT, 'clients', 'windows', 'RGConnect.version');
  // Assinatura opcional da versão (scripts/assinar-app.sh). Com ela, apps que têm a chave pública embutida se atualizam sem perguntar.
  const sigPath = opts.appSigPath || path.join(ROOT, 'clients', 'windows', 'RGConnect.sig');
  function appSignature() {
    try {
      const sig = fs.readFileSync(sigPath, 'utf8').trim();
      return /^[A-Za-z0-9+/]{40,2000}={0,2}$/.test(sig) ? sig : '';
    } catch { return ''; }
  }
  let appInfoCache = null;
  function appInfo() {
    if (!fs.existsSync(exePath)) return null;
    const mtime = fs.statSync(exePath).mtimeMs;
    if (!appInfoCache || appInfoCache.mtime !== mtime) {
      const exe = fs.readFileSync(exePath);
      appInfoCache = {
        mtime,
        version: fs.existsSync(versionPath) ? fs.readFileSync(versionPath, 'utf8').trim() : '0.0.0',
        sha256: crypto.createHash('sha256').update(exe).digest('hex'),
        size: exe.length,
      };
    }
    return appInfoCache;
  }
  // Versão do app Windows publicada por este servidor (usada pela atualização automática).
  app.get('/api/public/app', (req, res) => {
    const info = appInfo();
    if (!info) return res.status(404).json({ error: 'App não disponível.' });
    const body = { version: info.version, sha256: info.sha256, size: info.size, url: '/download/RGConnect.exe' };
    const signature = appSignature();
    if (signature) body.signature = signature;
    res.json(body);
  });
  app.get('/download/RGConnect.exe', (req, res) => {
    if (!fs.existsSync(exePath)) return res.status(404).type('text').send('App ainda não disponível neste servidor.');
    const invite = String(req.query.convite || '').toUpperCase();
    const cfg = { panelUrl: publicUrl, loginServer };
    if (/^[A-Z0-9]{6,16}$/.test(invite)) cfg.invite = invite;
    const exe = fs.readFileSync(exePath);
    const trailer = Buffer.from(`\n#RGCONNECT-CONFIG#${JSON.stringify(cfg)}\n`, 'utf8');
    res.set('Content-Type', 'application/vnd.microsoft.portable-executable')
      .set('Content-Disposition', 'attachment; filename="RGConnect.exe"')
      .send(Buffer.concat([exe, trailer]));
  });

  app.get('/entrar.sh', (req, res) => {
    res.type('text/plain; charset=utf-8')
      .send(fillTemplate(shTemplate, String(req.query.convite || '').toUpperCase(), req.query));
  });

  // ---------- API pública ----------
  app.get('/api/public/info', (req, res) => {
    res.json({ loginServer, publicUrl, magicDomain });
  });

  app.get('/api/public/invite/:code', (req, res) => {
    const info = svc.inviteInfo(req.params.code);
    if (!info) return res.status(404).json({ error: 'Convite inválido ou expirado.' });
    res.json(info);
  });

  const joinHandler = (phone) => wrap(async (req, res) => {
    const lim = joinLimiter(req.ip);
    if (!lim.allowed) {
      return res.status(429).set('Retry-After', String(lim.retryAfterSec))
        .json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
    }
    const { network, password, invite, hostname, code } = req.body || {};
    const guessKey = `net:${String(network || '').trim().toLowerCase()}`;
    if (!invite) {
      const g = networkGuessLimiter.blocked(guessKey);
      if (g.blocked) {
        return res.status(429).set('Retry-After', String(g.retryAfterSec))
          .json({ error: 'Muitas senhas erradas para esta rede. Aguarde alguns minutos ou use um convite.' });
      }
    }
    try {
      const result = phone
        ? await svc.joinPhone({ network, password, invite, authId: code, ip: req.ip })
        : await svc.join({ network, password, invite, hostname, ip: req.ip });
      audit(db, {
        actor: `entrada:${result.hostname}`, action: result.pending ? 'join_request' : 'join', ip: req.ip,
        detail: { network: result.networkName, via: invite ? 'convite' : 'senha', ...(phone ? { origem: 'celular' } : {}) },
      });
      if (result.pending) {
        const kb = approver.keyboard(result.networkId, result.requestId);
        alerts.send(`🔔 ${phone ? '📱 Um celular (<b>' : '<b>'}${escHtml(result.hostname)}</b>${phone ? ')' : ''} pediu para entrar na rede <b>${escHtml(result.network)}</b>.\n` +
          (kb ? 'Aprove aqui ou em ' : 'Aprove em ') + `${publicUrl}/admin`, { kind: 'join_request', ...(kb ? { replyMarkup: kb } : {}) });
      }
      res.status(result.pending ? 202 : 200).json(result);
    } catch (e) {
      if (e instanceof UserError && e.code === 'wrong_password') networkGuessLimiter(guessKey);
      if (e instanceof UserError) {
        audit(db, { actor: 'entrada', action: 'join_failed', ip: req.ip, detail: { network, invite: !!invite, error: e.message, ...(phone ? { origem: 'celular' } : {}) } });
      }
      throw e;
    }
  });
  app.post('/api/join', joinHandler(false));
  app.post('/api/join/phone', joinHandler(true));

  // O app Windows informa a própria versão e a saúde da máquina (aparecem na lista de máquinas). Responde sempre igual, para não
  // revelar quais IPs da VPN existem. Autodeclarado: só exibição.
  app.post('/api/app/report', wrap(async (req, res) => {
    const lim = reportLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, version, health } = req.body || {};
    const known = await svc.recordAppVersion(ip, version, health);
    const codes = cleanHealth(health);
    // sem `health` (app antigo) não há o que comparar: nada muda nos avisos
    if (known && codes) machineAlerts.evaluate(ip, 'saude:', healthProblems(codes)).catch(() => {});
    res.json({ ok: true });
  }));

  // O app Windows informa as conexões que fez com outras máquinas (para quem, quando e por quanto tempo). Autodeclarado: aparece
  // no registro de sessões marcado como "informado pelo app", nunca decide acesso. Responde sempre igual.
  app.post('/api/app/sessions', wrap(async (req, res) => {
    const lim = sessionsLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    await recordPeerSessions(db, hs, req.body || {});
    res.json({ ok: true });
  }));

  // O app Windows informa o inventário da máquina (a cada 6 horas). Autodeclarado: só exibição e o MAC do Wake-on-LAN.
  // Responde sempre igual, para não revelar quais IPs da VPN existem.
  app.post('/api/app/inventory', express.json({ limit: '256kb' }), wrap(async (req, res) => {
    const lim = inventoryLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, inventory: inv } = req.body || {};
    if (await inventory.record(ip, inv)) {
      const saved = inventory.forIp(ip);
      machineAlerts.evaluate(ip, 'disco:', diskProblems(saved))
        // certificados digitais: só o app 1.12+ manda a lista; sem ela (app antigo), nada muda nos avisos de certificado
        .then(() => (Array.isArray(inv?.certs) ? machineAlerts.evaluate(ip, 'cert:', certProblems(saved, opts.now ? opts.now() : Date.now())) : null))
        .catch(() => {});
    }
    res.json({ ok: true });
  }));

  // O app informa CPU, memória e tempo ligado (a cada 5 minutos). Autodeclarado: só exibição. Responde sempre igual.
  app.post('/api/app/metrics', wrap(async (req, res) => {
    const lim = metricsLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, metrics: m } = req.body || {};
    await metrics.record(ip, m);
    res.json({ ok: true });
  }));

  // O app pergunta, a cada minuto, se há uma máquina da rede dele para ligar (Wake-on-LAN).
  app.post('/api/app/wake', wrap(async (req, res) => {
    const lim = wakePollLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const ip = (req.body || {}).ip;
    // de onde a consulta veio (IP público da loja): só atrás do proxy; nunca atrapalha a resposta
    if (env.TRUST_PROXY) await publicIps.seen(ip, req.ip);
    // exitUntil: até quando o suporte pode usar a internet desta máquina (o app anuncia a saída e mostra na bandeja)
    // messages: mensagens do suporte para a tela desta máquina (entregues uma vez)
    // checks: aparelhos da rede local que esta máquina deve testar (só a máquina escolhida da loja recebe)
    res.json({
      ok: true, wake: await inventory.ordersFor(ip), exitUntil: await exitNodes.forIp(ip), messages: helpDesk.takeMessages(ip),
      checks: await lanDevices.checksFor(ip),
      // speedTest: esta máquina deve medir a velocidade da internet agora (o painel escolhe uma por loja)
      speedTest: await speedTests.dueFor(ip),
      // reboot: reiniciar esta máquina (o app mostra a contagem de 5 minutos), ou null
      reboot: await reboots.orderFor(ip),
      // screenshot: pedido de print da tela (a loja precisa aceitar), ou null
      screenshot: await screenshots.orderFor(ip),
      // consent: a equipe pede para acessar esta máquina; a loja precisa clicar em Permitir (redes com a opção ligada), ou null
      consent: await consents.orderFor(ip),
      // action: ação rápida (limpar a fila de impressão ou reiniciar um serviço cadastrado), ou null
      action: await quickActions.orderFor(ip),
      // chat: quantas respostas da equipe esta máquina ainda não viu (o app abre a janela da conversa)
      chat: chat.pendingForIp(ip),
      // peripherals: 2 = mande a lista de periféricos agora, 1 = máquina com aparelho vigiado (a cada 2 minutos), 0 = normal
      peripherals: await peripherals.modeFor(ip),
      // script: script aprovado para rodar nesta máquina (texto, SHA-256, administrador, autorização da loja), ou null
      script: await scriptsLib.orderFor(ip),
      // install: programa para instalar nesta máquina (link de download de uso deste pedido, SHA-256, parâmetros), ou null
      install: await installers.orderFor(ip, publicUrl),
      // pgBackup: backup do banco desta máquina (banco, usuário, porta, horário e o IP do VPS na VPN; sem senha), ou null
      pgBackup: await pgBackup.configFor(ip),
    });
  }));

  // Resultado dos testes dos aparelhos da rede local. Autodeclarado: só exibe e avisa. Responde sempre igual.
  app.post('/api/app/checks', wrap(async (req, res) => {
    const lim = checksLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, results } = req.body || {};
    await lanDevices.report(ip, results);
    res.json({ ok: true });
  }));

  // Resposta do print: a imagem (até 3 MB, JPEG ou PNG) ou a recusa da loja. Só vale para o pedido entregue a este IP. Responde sempre igual.
  app.post('/api/app/screenshot', express.json({ limit: '5mb' }), wrap(async (req, res) => {
    const lim = checksLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const r = screenshots.answer((req.body || {}).ip, req.body);
    if (r) audit(db, { actor: `app:${r.name}`, action: r.status === 'enviado' ? 'screenshot_sent' : 'screenshot_declined', ip: req.ip,
      detail: { id: r.id, name: r.name, pedidoPor: r.by, usuarioWindows: r.windowsUser || '', resposta: r.status } });
    res.json({ ok: true });
  }));

  // Resposta da loja ao pedido de acesso (Permitir, Negar ou sem resposta), com o usuário do Windows. Só vale para o pedido entregue
  // a este IP. Responde sempre igual.
  app.post('/api/app/consent', wrap(async (req, res) => {
    const lim = checksLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const r = consents.answer((req.body || {}).ip, req.body);
    if (r) {
      const action = { permitido: 'consent_allowed', negado: 'consent_denied' }[r.status] || 'consent_no_answer';
      audit(db, { actor: `app:${r.name}`, action, ip: req.ip,
        detail: { id: r.id, name: r.name, network: r.network, acesso: r.kind, pedidoPor: r.by, usuarioWindows: r.windowsUser || '', resposta: r.status } });
    }
    res.json({ ok: true });
  }));

  // Resultado da ação rápida contado pelo app (feito, falhou ou sem_preparo). Só vale para o pedido entregue a este IP. Responde sempre igual.
  app.post('/api/app/action', wrap(async (req, res) => {
    const lim = checksLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const r = quickActions.report((req.body || {}).ip, req.body);
    if (r) audit(db, { actor: `app:${r.name}`, action: 'quick_action_result', ip: req.ip,
      detail: { id: r.id, name: r.name, network: r.network, acao: r.label, pedidoPor: r.by, resultado: r.status, detalhe: r.detail || '' } });
    res.json({ ok: true });
  }));

  // O app conta o que aconteceu com o reinício: adiado (uma vez) ou reiniciando. Só vale do IP da máquina do pedido. Responde sempre igual.
  app.post('/api/app/reboot', wrap(async (req, res) => {
    const lim = checksLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, id, event } = req.body || {};
    await reboots.report(ip, { id, event });
    res.json({ ok: true });
  }));

  // Resultado do teste de velocidade. Só vale da máquina a quem o painel pediu. Autodeclarado: só exibe e avisa. Responde sempre igual.
  app.post('/api/app/speed', wrap(async (req, res) => {
    const lim = checksLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, down, up } = req.body || {};
    await speedTests.report(ip, { down, up });
    res.json({ ok: true });
  }));

  // A loja pede ajuda pelo app. Informado pelo app: só avisa a equipe (Telegram, WhatsApp e o painel), nunca decide nada.
  // chat com a loja: a máquina escreve e, com a janela aberta, busca a conversa a cada 5 segundos. Autodeclarado (IP da VPN que o app informa).
  const chatErr = (res, e) => { if (!(e instanceof ChatError)) throw e; res.status(e.status).json({ error: e.message }); };
  app.post('/api/app/chat', wrap(async (req, res) => {
    if (!chatLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitas mensagens. Aguarde um pouco.' });
    const { ip, text, user } = req.body || {};
    try { res.json(await chat.storeSays(ip, text, user)); } catch (e) { chatErr(res, e); }
  }));
  app.post('/api/app/chat/poll', wrap(async (req, res) => {
    if (!chatPollLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const { ip, after } = req.body || {};
    res.json({ ok: true, messages: await chat.forApp(ip, after) });
  }));

  // Erros do Windows lidos do log de eventos (app 1.20+). Autodeclarado: só exibe e avisa. Responde sempre igual.
  app.post('/api/app/events', wrap(async (req, res) => {
    if (!eventsLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitos envios. Aguarde um pouco.' });
    const { ip, events } = req.body || {};
    await winEvents.record(ip, events);
    res.json({ ok: true });
  }));

  // Periféricos ligados na máquina (app 1.21+). Autodeclarado: só exibe e avisa. Responde sempre igual.
  app.post('/api/app/peripherals', express.json({ limit: '64kb' }), wrap(async (req, res) => {
    if (!periphLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitos envios. Aguarde um pouco.' });
    const { ip, devices } = req.body || {};
    await peripherals.report(ip, devices);
    res.json({ ok: true });
  }));

  // Resultado de um script aprovado (app 1.22+): a saída vem do app (autodeclarada). Responde sempre igual.
  app.post('/api/app/script', express.json({ limit: '200kb' }), wrap(async (req, res) => {
    if (!periphLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitos envios. Aguarde um pouco.' });
    scriptsLib.report((req.body || {}).ip, req.body);
    res.json({ ok: true });
  }));

  // Download do instalador pelo app (app 1.23+): só com o link do pedido entregue (token aleatório, 45 minutos).
  app.get('/api/app/installer/:id', (req, res) => {
    if (!installDlLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitos downloads. Aguarde um pouco.' });
    let f;
    try { f = installers.fileForToken(req.params.id, String(req.query.t || '')); } catch (e) {
      if (e instanceof InstallerError) return res.status(e.status).json({ error: e.message });
      throw e;
    }
    res.set('Content-Disposition', 'attachment; filename="instalador"');
    res.type('application/octet-stream').sendFile(path.resolve(f.path), { dotfiles: 'deny' });
  });

  // Resultado do backup do banco da loja (app 1.24+): autodeclarado. Responde sempre igual.
  app.post('/api/app/pgbackup', wrap(async (req, res) => {
    if (!periphLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitos envios. Aguarde um pouco.' });
    await pgBackup.report((req.body || {}).ip, req.body);
    res.json({ ok: true });
  }));

  // Resultado de uma instalação (app 1.23+): autodeclarado. Responde sempre igual.
  app.post('/api/app/install', wrap(async (req, res) => {
    if (!periphLimiter(req.ip).allowed) return res.status(429).json({ error: 'Muitos envios. Aguarde um pouco.' });
    installers.report((req.body || {}).ip, req.body);
    res.json({ ok: true });
  }));

  app.post('/api/app/help', wrap(async (req, res) => {
    const lim = helpLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitos pedidos. Aguarde um pouco.' });
    const { ip, text } = req.body || {};
    try {
      res.json(await helpDesk.request(ip, text).then(() => ({ ok: true })));
    } catch (e) {
      if (!(e instanceof HelpError)) throw e;
      if (e.retryAfterSec) res.set('Retry-After', String(e.retryAfterSec));
      res.status(e.status).json({ error: e.message });
    }
  }));

  // Cliente aguardando aprovação consulta aqui (a cada poucos segundos).
  app.get('/api/join/requests/:id', wrap(async (req, res) => {
    const lim = pollLimiter(req.ip);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas consultas. Aguarde um pouco.' });
    const token = req.get('X-Join-Token') || String(req.query.token || '');
    const r = await svc.joinRequestStatus(req.params.id, token);
    if (!r.pending) {
      audit(db, { actor: `entrada:${r.hostname}`, action: 'join', ip: req.ip, detail: { network: r.networkName, via: 'aprovação' } });
    }
    res.status(r.pending ? 202 : 200).json(r);
  }));

  // ---------- autenticação do administrador ----------
  app.post('/api/auth/login', (req, res) => {
    const lim = loginLimiter(req.ip);
    if (!lim.allowed) {
      return res.status(429).set('Retry-After', String(lim.retryAfterSec))
        .json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
    }
    const { username, password, totp } = req.body || {};
    let who;
    try {
      who = users.authenticate(username, password, totp);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      if (!(e.needTotp && !totp)) audit(db, { actor: String(username || '?').slice(0, 40), action: 'login_failed', ip: req.ip });
      return res.status(e.status).json({ error: e.message, needTotp: !!e.needTotp });
    }
    const { token, maxAge } = sessions.create(who.username);
    res.cookie(COOKIE_NAME, token, { httpOnly: true, secure: secureCookie, sameSite: 'strict', maxAge, path: '/' });
    audit(db, { actor: who.username, action: 'login', ip: req.ip });
    const body = { ok: true, role: who.role };
    if (who.recoveryLeft !== undefined) {
      // entrou sem o celular: fica no registro e vai para o Telegram (se não foi a própria pessoa, é o aviso que importa)
      audit(db, { actor: who.username, action: 'login_recovery', ip: req.ip, detail: { remaining: who.recoveryLeft } });
      alerts.send(`🔑 <b>${escHtml(who.username)}</b> entrou no painel com um <b>código de recuperação</b> do 2FA (restam ${who.recoveryLeft}). ` +
        'Se não foi essa pessoa, troque as senhas e o 2FA agora.', { kind: 'login_recovery' });
      Object.assign(body, { recoveryUsed: true, recoveryLeft: who.recoveryLeft });
    }
    res.json(body);
  });

  app.get('/api/auth/config', (req, res) => res.json({ totpRequired: false }));

  function requireAdmin(req, res, next) {
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
    const s = sessions.get(token);
    if (!s) return res.status(401).json({ error: 'Sessão expirada. Entre novamente.' });
    // Proteção extra contra CSRF: o painel sempre envia este cabeçalho.
    if (req.method !== 'GET' && req.get('X-RGConnect') !== '1') {
      return res.status(403).json({ error: 'Requisição recusada.' });
    }
    const role = users.roleOf(s.username);
    if (!role) {
      sessions.destroy(token);
      return res.status(401).json({ error: 'Conta desativada ou removida.' });
    }
    const lim = apiLimiter(s.id);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas requisições.' });
    req.admin = { ...s, role };
    req.sessionToken = token;
    // redes visíveis: null = todas; conta "cliente" vê só as dela
    req.scope = role === 'cliente' ? users.networksOf(s.username) || [] : null;
    if (require2fa && s.username !== adminUser && !users.hasTotp(s.username) && !allowed(NO_2FA_ROUTES, req)) {
      return res.status(403).json({ error: 'Ative o 2FA da sua conta para continuar.', need2fa: true });
    }
    if (role === 'cliente' && !allowed(CLIENT_ROUTES, req)) {
      return res.status(403).json({ error: 'Sua conta só pode consultar as próprias máquinas.' });
    }
    next();
  }

  // O que cada situação pode acessar (caminhos dentro de /api/admin). Lista de liberados: rota nova fica fechada por padrão.
  const allowed = (list, req) => list.some(([m, p]) => m === req.method && (typeof p === 'string' ? req.path === p : p.test(req.path)));
  const NO_2FA_ROUTES = [
    ['POST', '/logout'], ['GET', '/me'], ['POST', '/me/password'], ['POST', '/me/2fa'], ['POST', '/me/2fa/confirm'],
  ];
  const CLIENT_ROUTES = [
    ...NO_2FA_ROUTES, ['GET', '/me/recovery-codes'], ['POST', '/me/recovery-codes'],
    ['GET', '/networks'], ['GET', /^\/networks\/\d+\/members$/], ['GET', /^\/members\/[^/]+\/rdp$/], ['GET', '/access-reasons'],
    ['GET', '/machines'], ['GET', '/sessions'], ['GET', '/notifications'], ['GET', '/availability'], ['GET', '/availability.csv'],
    ['GET', /^\/networks\/\d+\/report$/], ['GET', /^\/networks\/\d+\/quality$/],
  ];
  const inScope = (req, networkId) => !req.scope || req.scope.includes(Number(networkId));

  // Ações que só o papel "admin" pode fazer (técnicos só consultam, usam RDP, aprovam pedidos e criam convites).
  const adminOnly = (req, res, next) => (req.admin.role === 'admin'
    ? next()
    : res.status(403).json({ error: 'Só administradores podem fazer isso.' }));

  const admin = express.Router();
  admin.use(requireAdmin);
  const log = (req, action, detail) => audit(db, { actor: req.admin.username, action, detail, ip: req.ip });

  admin.post('/logout', (req, res) => {
    sessions.destroy(req.sessionToken);
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });
  admin.get('/me', (req, res) => {
    const rec = users.recoveryStatus(req.admin.username);
    res.json({
      username: req.admin.username, role: req.admin.role, owner: req.admin.username === adminUser, loginServer, publicUrl, magicDomain,
      twoFactor: rec.twoFactor, recoveryLeft: rec.twoFactor ? rec.remaining : null,
      require2fa, need2fa: require2fa && req.admin.username !== adminUser && !rec.twoFactor,
    });
  });
  // 2FA ativado pela própria pessoa: 1) senha (e o código atual, se já tinha) gera o segredo; 2) um código do aplicativo confirma
  admin.post('/me/2fa', (req, res) => {
    const lim = totpSetupLimiter(req.admin.username);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const { password, code } = req.body || {};
    res.set('Cache-Control', 'no-store').json(users.startTotpSetup(req.admin.username, password, code));
  });
  admin.post('/me/2fa/confirm', (req, res) => {
    const lim = totpSetupLimiter(req.admin.username);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
    users.confirmTotpSetup(req.admin.username, (req.body || {}).code, req.admin.id);
    log(req, 'totp_enable_self');
    alerts.send(`🔐 <b>${escHtml(req.admin.username)}</b> ativou (ou trocou) o 2FA da própria conta no painel.`, { kind: 'totp_enable_self' });
    res.json({ ok: true });
  });
  // códigos de recuperação do 2FA (da própria conta)
  admin.get('/me/recovery-codes', (req, res) => res.json(users.recoveryStatus(req.admin.username)));
  admin.post('/me/recovery-codes', (req, res) => {
    const lim = recoveryLimiter(req.admin.username);
    if (!lim.allowed) return res.status(429).json({ error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const codes = users.createRecoveryCodes(req.admin.username, (req.body || {}).password);
    log(req, 'recovery_codes_generate');
    res.set('Cache-Control', 'no-store').json({ codes });
  });
  admin.post('/me/password', (req, res) => {
    const { current, password } = req.body || {};
    users.changeOwnPassword(req.admin.username, current, password, req.admin.id);
    log(req, 'password_change');
    res.json({ ok: true });
  });

  // contas do painel
  admin.get('/users', adminOnly, (req, res) => res.json(users.list()));
  // redes de uma conta cliente: só ids que existem
  const checkNets = (body) => {
    if (!Array.isArray(body.networks)) return;
    const known = new Set(db.prepare('SELECT id FROM networks').all().map((r) => r.id));
    if (body.networks.some((id) => !known.has(Number(id)))) throw new UserError('Uma das redes escolhidas não existe.');
  };
  admin.post('/users', adminOnly, (req, res) => {
    checkNets(req.body || {});
    const u = users.create(req.body || {});
    log(req, 'user_create', { username: u.username, role: u.role, totp: u.totp, ...(u.role === 'cliente' ? { networks: u.networks } : {}) });
    res.status(201).json(u);
  });
  admin.patch('/users/:id', adminOnly, (req, res) => {
    checkNets(req.body || {});
    const u = users.update(req.params.id, req.body || {}, { actor: req.admin.username, sessionId: req.admin.id });
    const { password, ...rest } = req.body || {};
    log(req, 'user_update', { username: u.username, ...rest, passwordChanged: !!password });
    res.json(u);
  });
  admin.delete('/users/:id', adminOnly, (req, res) => {
    const u = users.remove(req.params.id, { actor: req.admin.username });
    log(req, 'user_delete', { username: u.username });
    res.json({ ok: true });
  });

  admin.get('/networks', wrap(async (req, res) => {
    const list = (await svc.overview()).filter((n) => inScope(req, n.id));
    // grupos de cada rede: só para a equipe (são da organização do suporte)
    if (req.admin.role === 'cliente') return res.json(list);
    const g = groups.byNetwork();
    res.json(list.map((n) => ({ ...n, groups: g.get(n.id) || [] })));
  }));
  admin.post('/networks', adminOnly, wrap(async (req, res) => {
    const n = await svc.createNetwork(req.body || {});
    log(req, 'network_create', { name: n.name, support: n.isSupport });
    res.status(201).json(n);
  }));
  admin.patch('/networks/:id', adminOnly, wrap(async (req, res) => {
    const n = await svc.updateNetwork(Number(req.params.id), req.body || {});
    const { password, ...rest } = req.body || {};
    log(req, 'network_update', { name: n.name, ...rest, passwordChanged: !!password });
    res.json(n);
  }));
  // horário de acesso: abrir fora do horário por 1 a 24 horas, ou encerrar a exceção
  const brasilia = (iso) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  admin.post('/networks/:id/open', adminOnly, wrap(async (req, res) => {
    const n = await svc.openNetwork(Number(req.params.id), (req.body || {}).hours);
    log(req, 'network_open_override', { network: n.name, hours: n.hours, until: n.until });
    alerts.send(`🔓 <b>${escHtml(req.admin.username)}</b> abriu a loja <b>${escHtml(n.displayName)}</b> fora do horário de acesso até ${escHtml(brasilia(n.until))} (Brasília).`, { kind: 'horario_acesso' });
    res.json(n);
  }));
  admin.delete('/networks/:id/open', adminOnly, wrap(async (req, res) => {
    const n = await svc.closeNetworkOverride(Number(req.params.id));
    log(req, 'network_open_override_end', { network: n.name });
    alerts.send(`🔒 <b>${escHtml(req.admin.username)}</b> encerrou o acesso fora do horário da loja <b>${escHtml(n.displayName)}</b>.`, { kind: 'horario_acesso' });
    res.json(n);
  }));
  // pausar os avisos de uma loja: administrador e técnico, de 1 hora a 7 dias
  const pauseErr = (e) => { if (e instanceof PauseError) throw new UserError(e.message, e.status); throw e; };
  admin.post('/networks/:id/pause', wrap(async (req, res) => {
    let r;
    try { r = alertPause.pause(Number(req.params.id), (req.body || {}).hours); } catch (e) { pauseErr(e); }
    log(req, 'alerts_pause', { network: r.name, hours: r.hours, until: r.until });
    alerts.send(`🔕 <b>${escHtml(req.admin.username)}</b> pausou os avisos da loja <b>${escHtml(r.displayName)}</b> até ${escHtml(r.untilText)} (Brasília). `
      + 'Pedidos de ajuda e de entrada continuam avisando.', { kind: 'pausa_avisos' });
    res.json(r);
  }));
  admin.delete('/networks/:id/pause', wrap(async (req, res) => {
    let r;
    try { r = await alertPause.resume(Number(req.params.id), req.admin.username); } catch (e) { pauseErr(e); }
    log(req, 'alerts_resume', { network: r.name });
    res.json(r);
  }));
  admin.delete('/networks/:id', adminOnly, wrap(async (req, res) => {
    const r = await svc.deleteNetwork(Number(req.params.id));
    lanDevices.removeAllFor(Number(req.params.id));
    groups.forgetNetwork(Number(req.params.id));
    log(req, 'network_delete', { id: req.params.id, ...r });
    res.json(r);
  }));

  // ligações entre redes (quem inicia conexões para quem)
  admin.get('/access-map', adminOnly, wrap(async (req, res) => res.json(await svc.accessMap())));
  admin.get('/server-health', adminOnly, wrap(async (req, res) => res.json(await serverHealth.collect())));
  admin.get('/links', adminOnly, wrap(async (req, res) => res.json(await svc.listLinks())));
  admin.post('/links', adminOnly, wrap(async (req, res) => {
    const r = await svc.createLinks(req.body || {}, req.admin.username);
    for (const l of r.links) {
      log(req, 'link_create', { from: l.from.name, to: l.to.name, ...(l.machines ? { machines: l.machines.map((m) => m.name) } : {}) });
      alerts.send(`🔗 ${escHtml(req.admin.username)} liberou ${l.machines ? `só ${l.machines.map((m) => escHtml(m.name)).join(', ')} da rede` : 'a rede'} <b>${escHtml(l.from.displayName)}</b> para iniciar conexões na rede <b>${escHtml(l.to.displayName)}</b>.`, { kind: 'link_create' });
    }
    res.status(201).json(r);
  }));
  admin.delete('/links/:id', adminOnly, wrap(async (req, res) => {
    const l = await svc.deleteLink(Number(req.params.id));
    log(req, 'link_delete', { from: l.from.name, to: l.to.name });
    alerts.send(`🔗 ${escHtml(req.admin.username)} removeu a ligação de <b>${escHtml(l.from.displayName)}</b> para <b>${escHtml(l.to.displayName)}</b>.`, { kind: 'link_delete' });
    res.json(l);
  }));

  // anotações: só a equipe (contas cliente têm req.scope) vê e busca por elas
  admin.get('/machines', wrap(async (req, res) => res.json(await svc.searchMachines(String(req.query.q || '').slice(0, 100),
    { networks: req.scope, notes: req.scope ? null : notes.all() }))));
  admin.get('/networks/:id/members', wrap(async (req, res) => {
    if (!inScope(req, req.params.id)) throw new UserError('Rede não encontrada.', 404);
    const all = req.scope ? null : notes.all();
    const exits = req.scope ? new Map() : exitNodes.all();
    const rebootsOpen = req.scope ? new Map() : reboots.pendingByNode();
    res.json((await svc.members(Number(req.params.id))).map((m) => ({
      ...m, inventory: inventory.summaryForIp(m.ipv4), metrics: metrics.forIp(m.ipv4),
      ...(req.scope ? {} : { reboot: rebootsOpen.get(String(m.id)) || null }),
      ...(all ? { note: all.get(String(m.id))?.note || '', noteBy: all.get(String(m.id))?.noteBy || '', noteAt: all.get(String(m.id))?.noteAt || null } : {}),
      ...(req.scope ? {} : { exitUntil: exits.get(String(m.id))?.until || null, exitBy: exits.get(String(m.id))?.by || null }),
    })));
  }));
  // anotação livre da equipe sobre a máquina (administradores e técnicos; contas cliente não chegam aqui)
  admin.put('/members/:nodeId/note', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    const net = (await svc.overview()).find((n) => n.name === node.user?.name);
    if (!net) throw new UserError('Máquina não encontrada.', 404);
    let saved;
    try { saved = notes.set(node.id, (req.body || {}).note, req.admin.username); } catch (e) { throw new UserError(e.message, e.status || 400); }
    log(req, 'member_note', { node: String(node.id), name: node.givenName || node.name, network: net.name, chars: saved ? [...saved.note].length : 0 });
    res.json(saved || { note: '', noteBy: '', noteAt: null });
  }));
  // inventário completo de uma máquina (equipe; contas cliente não)
  admin.get('/members/:nodeId/inventory', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    const net = (await svc.overview()).find((n) => n.name === node.user?.name);
    if (!net || !inScope(req, net.id)) throw new UserError('Máquina não encontrada.', 404);
    const ip = (node.ipAddresses || []).find((x) => /^\d{1,3}(\.\d{1,3}){3}$/.test(x));
    const inv = inventory.forIp(ip);
    if (!inv) throw new UserError('Esta máquina ainda não informou o inventário (precisa do app RGConnect 1.6 ou mais novo, ligado).', 404);
    res.json({ name: node.givenName || node.name, ...inv });
  }));
  // Wake-on-LAN: pede às máquinas ligadas da mesma rede que acordem esta (equipe; contas cliente não)
  admin.post('/members/:nodeId/wake', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    const net = (await svc.overview()).find((n) => n.name === node.user?.name);
    if (!net || !inScope(req, net.id)) throw new UserError('Máquina não encontrada.', 404);
    let r;
    try { r = await inventory.wake(node, req.admin.username); } catch (e) { throw new UserError(e.message, e.status || 400); }
    log(req, 'member_wake', { node: String(node.id), name: node.givenName || node.name, network: net.name, relays: r.relays.length });
    res.json(r);
  }));
  admin.patch('/members/:nodeId', adminOnly, wrap(async (req, res) => {
    const m = await svc.renameMember(req.params.nodeId, (req.body || {}).name);
    log(req, 'member_rename', { node: req.params.nodeId, name: m.name });
    res.json(m);
  }));
  admin.delete('/members/:nodeId', adminOnly, wrap(async (req, res) => {
    const m = await svc.removeMember(req.params.nodeId);
    notes.remove(req.params.nodeId);
    peripherals.forget(req.params.nodeId);
    // o IP pode ser dado a outra máquina depois: a regra do backup sai da política na hora
    if (pgBackup.forget(req.params.nodeId)) await svc.syncPolicy().catch((e) => console.error(`Política: ${e.message}`));
    log(req, 'member_remove', { node: req.params.nodeId, name: m.name, network: m.network });
    res.json(m);
  }));
  // revogar a chave de uma máquina (computador perdido): só ela para de conectar
  admin.post('/members/:nodeId/revoke', adminOnly, wrap(async (req, res) => {
    const m = await svc.revokeMember(req.params.nodeId);
    log(req, 'member_revoke', { node: req.params.nodeId, name: m.name, network: m.network });
    alerts.send(`🔒 ${escHtml(req.admin.username)} revogou a chave da máquina <b>${escHtml(m.name)}</b> (rede <b>${escHtml(m.network)}</b>). Ela não conecta mais até entrar de novo.`, { kind: 'member_revoke' });
    res.json(m);
  }));
  // navegar pela internet de uma loja: liberar por algumas horas e desligar (só administrador)
  const exitErr = (e) => { if (e.status && !(e instanceof UserError)) throw new UserError(e.message, e.status); throw e; };
  admin.post('/members/:nodeId/exit', adminOnly, wrap(async (req, res) => {
    const r = await exitNodes.enable(req.params.nodeId, (req.body || {}).hours, req.admin.username).catch(exitErr);
    const hours = (req.body || {}).hours ?? EXIT_DEFAULT_HOURS;
    log(req, 'exit_node_on', { node: r.id, name: r.name, network: r.network, hours, until: r.until });
    const fim = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(r.until));
    alerts.send(`🌐 ${escHtml(req.admin.username)} ${r.extended ? 'mudou o fim da' : 'liberou a'} navegação pela internet de <b>${escHtml(r.name)}</b> (rede <b>${escHtml(r.network)}</b>) para o suporte, até ${escHtml(fim)} (Brasília).`, { kind: 'saida_internet' });
    res.json({ ...r, maxHours: EXIT_MAX_HOURS });
  }));
  admin.delete('/members/:nodeId/exit', adminOnly, wrap(async (req, res) => {
    const r = await exitNodes.disable(req.params.nodeId).catch(exitErr);
    log(req, 'exit_node_off', { node: r.id, name: r.name, network: r.network, reason: 'desligado' });
    alerts.send(`🌐 ${escHtml(req.admin.username)} desligou a navegação pela internet de <b>${escHtml(r.name)}</b> (rede <b>${escHtml(r.network)}</b>).`, { kind: 'saida_internet' });
    res.json(r);
  }));
  // aparelhos da rede local vigiados pelo app da loja: a equipe vê, só administrador cadastra e remove
  const lanErr = (e) => { if (e instanceof LanDeviceError) throw new UserError(e.message, e.status); throw e; };
  const netOr404 = async (id) => {
    const net = (await svc.overview()).find((n) => n.id === Number(id));
    if (!net) throw new UserError('Rede não encontrada.', 404);
    return net;
  };
  admin.get('/networks/:id/devices', wrap(async (req, res) => {
    await netOr404(req.params.id);
    res.json(lanDevices.list(Number(req.params.id)));
  }));
  admin.post('/networks/:id/devices', adminOnly, wrap(async (req, res) => {
    await netOr404(req.params.id);
    let r;
    try { r = lanDevices.add(Number(req.params.id), req.body || {}, req.admin.username); } catch (e) { lanErr(e); }
    log(req, 'lan_device_add', r);
    res.status(201).json(r);
  }));
  admin.delete('/networks/:id/devices/:devId', adminOnly, wrap(async (req, res) => {
    const net = await netOr404(req.params.id);
    let r;
    try { r = lanDevices.remove(Number(req.params.id), req.params.devId); } catch (e) { lanErr(e); }
    log(req, 'lan_device_remove', { ...r, network: net.name });
    res.json({ ok: true });
  }));
  // pedidos de ajuda que as lojas fizeram pelo app (equipe; contas cliente não)
  const helpErr = (e) => { if (e instanceof HelpError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/help', wrap(async (req, res) => res.json({ open: helpDesk.openCount(), requests: helpDesk.list() })));
  admin.post('/help/:id/done', wrap(async (req, res) => {
    let r;
    try { r = helpDesk.markDone(req.params.id, req.admin.username); } catch (e) { helpErr(e); }
    log(req, 'help_done', { id: r.id, name: r.name, network: r.network });
    res.json({ ok: true, open: helpDesk.openCount() });
  }));
  // mensagem do suporte para a tela de uma máquina (equipe; contas cliente não)
  admin.get('/members/:nodeId/messages', wrap(async (req, res) => res.json(helpDesk.messagesFor(String(req.params.nodeId)))));
  admin.post('/members/:nodeId/message', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    const net = (await svc.overview()).find((n) => n.name === node.user?.name);
    if (!net) throw new UserError('Máquina não encontrada.', 404);
    let r;
    try { r = helpDesk.sendMessage(node, (req.body || {}).text, req.admin.username); } catch (e) { helpErr(e); }
    log(req, 'machine_message', { node: String(node.id), name: node.givenName || node.name, network: net.name, chars: [...r.text].length });
    res.json(r);
  }));
  // erros do Windows: equipe vê; programas do PDV da rede (que avisam quando travam) só o administrador muda
  const eventsErr = (e) => { if (e instanceof EventsError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/members/:nodeId/events', (req, res) => res.json(winEvents.list(String(req.params.nodeId), { days: req.query.days })));
  admin.get('/networks/:id/events-summary', wrap(async (req, res) => {
    const net = (await svc.overview()).find((n) => n.id === Number(req.params.id));
    if (!net) throw new UserError('Rede não encontrada.', 404);
    res.json(winEvents.summary(net.name));
  }));
  admin.get('/networks/:id/pdv-programs', (req, res) => {
    let v;
    try { v = winEvents.getPrograms(req.params.id); } catch (e) { eventsErr(e); }
    res.json({ programs: v });
  });
  admin.put('/networks/:id/pdv-programs', adminOnly, (req, res) => {
    let v;
    try { v = winEvents.setPrograms(req.params.id, (req.body || {}).programs); } catch (e) { eventsErr(e); }
    log(req, 'pdv_programs_set', { network: req.params.id, programs: v });
    res.json({ programs: v });
  });
  // scripts aprovados: só o administrador cadastra, muda e apaga; equipe roda (técnico numa máquina por vez); contas cliente não
  const scriptErr = (e) => { if (e instanceof ScriptError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/scripts', (req, res) => res.json(scriptsLib.list()));
  admin.post('/scripts', adminOnly, (req, res) => {
    let r;
    try { r = scriptsLib.create(req.body || {}, req.admin.username); } catch (e) { scriptErr(e); }
    log(req, 'script_create', { id: r.id, name: r.name, version: r.version, admin: r.admin, sha256: r.sha256 });
    res.status(201).json(r);
  });
  admin.put('/scripts/:id', adminOnly, (req, res) => {
    let r;
    try { r = scriptsLib.update(req.params.id, req.body || {}, req.admin.username); } catch (e) { scriptErr(e); }
    log(req, 'script_update', { id: r.id, name: r.name, version: r.version, admin: r.admin, sha256: r.sha256 });
    res.json(r);
  });
  admin.delete('/scripts/:id', adminOnly, (req, res) => {
    let r;
    try { r = scriptsLib.remove(req.params.id); } catch (e) { scriptErr(e); }
    log(req, 'script_delete', r);
    res.json(r);
  });
  admin.get('/scripts/:id/versions', adminOnly, (req, res) => {
    try { res.json(scriptsLib.versions(req.params.id)); } catch (e) { scriptErr(e); }
  });
  admin.post('/scripts/:id/run', wrap(async (req, res) => {
    const nodes = Array.isArray((req.body || {}).nodes) ? req.body.nodes : [];
    if (req.admin.role !== 'admin' && nodes.length !== 1) throw new UserError('Técnico roda um script numa máquina por vez. Em várias de uma vez, só administradores.', 403);
    let r;
    try { r = await scriptsLib.run(req.params.id, nodes, req.admin.username); } catch (e) { scriptErr(e); }
    log(req, 'script_run', { script: r.script.name, version: r.script.version, machines: r.created.map((x) => x.name), skipped: r.skipped.length });
    res.status(201).json(r);
  }));
  admin.get('/script-runs', (req, res) => res.json(scriptsLib.runs({ scriptId: req.query.script, nodeId: req.query.node, limit: req.query.limit })));
  // instaladores: só o administrador cadastra (envia o arquivo), muda os parâmetros e apaga; equipe manda instalar (técnico em
  // máquinas de uma loja por vez); contas cliente não veem
  const instErr = (e) => { if (e instanceof InstallerError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/installers', (req, res) => res.json(installers.list()));
  admin.post('/installers', adminOnly, wrap(async (req, res) => {
    const declared = Number(req.get('content-length') || 0);
    if (declared > MAX_INSTALLER_BYTES) throw new UserError('O arquivo passa de 300 MB.', 413);
    if (!req.is('application/octet-stream')) throw new UserError('Envie o arquivo do instalador.', 415);
    let r;
    try {
      r = await installers.upload(req, { name: req.query.name, fileName: req.query.file, args: req.query.args, actor: req.admin.username, declaredBytes: declared });
    } catch (e) { instErr(e); }
    log(req, 'installer_upload', { id: r.id, name: r.name, file: r.fileName, bytes: r.bytes, sha256: r.sha256, args: r.args });
    res.status(201).json(r);
  }));
  admin.put('/installers/:id', adminOnly, (req, res) => {
    let r;
    try { r = installers.setArgs(req.params.id, (req.body || {}).args); } catch (e) { instErr(e); }
    log(req, 'installer_args', { id: r.id, name: r.name, args: r.args });
    res.json(r);
  });
  admin.delete('/installers/:id', adminOnly, (req, res) => {
    let r;
    try { r = installers.remove(req.params.id); } catch (e) { instErr(e); }
    log(req, 'installer_delete', r);
    res.json(r);
  });
  admin.post('/installers/:id/install', wrap(async (req, res) => {
    let r;
    try {
      r = await installers.install(req.params.id, (req.body || {}).nodes, { actor: req.admin.username, oneStore: req.admin.role !== 'admin' });
    } catch (e) { instErr(e); }
    log(req, 'installer_install', { installer: r.installer.name, machines: r.created.map((x) => x.name), skipped: r.skipped.length });
    res.status(201).json(r);
  }));
  // backup do banco da loja: equipe vê; só o administrador liga, muda e desliga (contas cliente não veem)
  const pgErr = (e) => { if (e instanceof PgBackupError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/pg-backups', (req, res) => res.json({ serverReady: pgBackup.serverReady, machines: pgBackup.list() }));
  admin.get('/members/:nodeId/pg-backup', (req, res) => res.json(pgBackup.forNode(String(req.params.nodeId))));
  admin.put('/members/:nodeId/pg-backup', adminOnly, wrap(async (req, res) => {
    if (!pgBackup.serverReady) throw new UserError('Defina BACKUP_SERVIDOR_IP no .env (o IP do VPS na VPN) e reinicie o painel antes de ligar.', 409);
    const node = await svc.findNode(req.params.nodeId);
    let r;
    try { r = pgBackup.configure(node, req.body || {}, req.admin.username); } catch (e) { pgErr(e); }
    if (r.policyChanged) await svc.syncPolicy();
    log(req, 'pg_backup_set', { node: r.config.name, network: r.config.network, db: r.config.db, user: r.config.user, port: r.config.port, hour: r.config.hour, enabled: r.config.enabled });
    res.json(r.config);
  }));
  admin.delete('/members/:nodeId/pg-backup', adminOnly, wrap(async (req, res) => {
    try { pgBackup.remove(String(req.params.nodeId)); } catch (e) { pgErr(e); }
    await svc.syncPolicy();
    log(req, 'pg_backup_off', { node: String(req.params.nodeId) });
    res.json({ ok: true });
  }));
  admin.get('/install-runs', (req, res) => res.json(installers.runs({ installerId: req.query.installer, nodeId: req.query.node, limit: req.query.limit })));
  // periféricos do caixa: equipe vê e marca o que vigiar (contas cliente não)
  const periphErr = (e) => { if (e instanceof PeripheralError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/members/:nodeId/peripherals', (req, res) => res.json(peripherals.forNode(String(req.params.nodeId))));
  admin.post('/members/:nodeId/peripherals/watch', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    let r;
    try { r = peripherals.watch(String(node.id), (req.body || {}).key, req.admin.username); } catch (e) { periphErr(e); }
    log(req, 'peripheral_watch', { node: String(node.id), name: node.givenName || node.name, device: r.name, kind: r.kind });
    res.status(201).json(r);
  }));
  admin.delete('/members/:nodeId/peripherals/watch/:id', (req, res) => {
    let r;
    try { r = peripherals.unwatch(String(req.params.nodeId), req.params.id); } catch (e) { periphErr(e); }
    log(req, 'peripheral_unwatch', { node: String(req.params.nodeId), device: r.name });
    res.json(r);
  });
  // chat com a loja: equipe vê e responde (contas cliente não)
  const chatAdminErr = (e) => { if (e instanceof ChatError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/chats', (req, res) => res.json({ unread: chat.unreadCount(), conversations: chat.conversations() }));
  admin.get('/members/:nodeId/chat', wrap(async (req, res) => {
    res.json(chat.history(String(req.params.nodeId), { markRead: req.query.read === '1' }));
  }));
  admin.post('/members/:nodeId/chat', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    let m;
    try { m = chat.staffSays(node, (req.body || {}).text, req.admin.username); } catch (e) { chatAdminErr(e); }
    log(req, 'chat_reply', { node: String(node.id), name: node.givenName || node.name, network: node.user?.name || '', chars: [...m.text].length });
    res.status(201).json(m);
  }));
  // a mesma mensagem para várias máquinas: uma loja inteira (equipe) ou todas as lojas (só administrador; a rede de suporte fica de fora)
  const bulkLimiter = createRateLimiter({ windowMs: 15 * 60e3, max: 10 });
  const bulkGuard = (req) => { if (!bulkLimiter(`bulk:${req.admin.username}`).allowed) throw new UserError('Muitos envios seguidos. Espere alguns minutos.', 429); };
  admin.post('/networks/:id/message', wrap(async (req, res) => {
    const net = (await svc.overview()).find((n) => n.id === Number(req.params.id));
    if (!net) throw new UserError('Rede não encontrada.', 404);
    bulkGuard(req);
    const nodes = (await hs.listNodes()).filter((x) => x.user?.name === net.name);
    let r;
    try { r = helpDesk.sendBulk(nodes, (req.body || {}).text, req.admin.username); } catch (e) { helpErr(e); }
    log(req, 'machine_message_bulk', { scope: 'rede', network: net.name, machines: r.count, online: r.online, chars: [...r.text].length });
    res.json(r);
  }));
  admin.post('/messages/all', adminOnly, wrap(async (req, res) => {
    bulkGuard(req);
    const lojas = new Set((await svc.overview()).filter((n) => !n.isSupport).map((n) => n.name));
    const nodes = (await hs.listNodes()).filter((x) => lojas.has(x.user?.name));
    let r;
    try { r = helpDesk.sendBulk(nodes, (req.body || {}).text, req.admin.username); } catch (e) { helpErr(e); }
    log(req, 'machine_message_bulk', { scope: 'todas', networks: lojas.size, machines: r.count, online: r.online, chars: [...r.text].length });
    res.json({ ...r, networks: lojas.size });
  }));

  // grupos de lojas: equipe vê; só o administrador cria, muda, apaga e manda mensagem ou pausa para o grupo inteiro
  const groupErr = (e) => { if (e instanceof GroupError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/groups', (req, res) => res.json(groups.list()));
  admin.post('/groups', adminOnly, (req, res) => {
    let g;
    try { g = groups.create(req.body || {}); } catch (e) { groupErr(e); }
    log(req, 'group_create', { id: g.id, name: g.name, networks: g.networkNames });
    res.status(201).json(g);
  });
  admin.put('/groups/:id', adminOnly, (req, res) => {
    let g;
    try { g = groups.update(req.params.id, req.body || {}); } catch (e) { groupErr(e); }
    log(req, 'group_update', { id: g.id, name: g.name, networks: g.networkNames });
    res.json(g);
  });
  admin.delete('/groups/:id', adminOnly, (req, res) => {
    let g;
    try { g = groups.remove(req.params.id); } catch (e) { groupErr(e); }
    log(req, 'group_delete', g);
    res.json(g);
  });
  // horas de suporte por cliente: equipe vê e lança; valor por hora e total em reais só para o administrador
  const hoursErr = (e) => {
    if (e instanceof HoursError || e instanceof GroupError) throw new UserError(e.message, e.status);
    if (e.status) throw new UserError(e.message, e.status);
    throw e;
  };
  const hoursFor = (req) => {
    const t = opts.now ? opts.now() : Date.now();
    const month = req.query.month ? String(req.query.month).slice(0, 7) : currentMonth(t);
    try { return supportHours.report({ month, showValues: req.admin.role === 'admin', groupId: req.query.group ? Number(req.query.group) : null }); } catch (e) { return hoursErr(e); }
  };
  admin.get('/support-hours', (req, res) => res.json({ ...hoursFor(req), months: monthOptions(opts.now ? opts.now() : Date.now()), values: req.admin.role === 'admin' }));
  admin.get('/support-hours.csv', (req, res) => {
    const r = hoursFor(req);
    log(req, 'support_hours_export', { month: r.month, clients: r.clients.length });
    res.type('text/csv; charset=utf-8').set('Content-Disposition', `attachment; filename="horas-de-suporte-${r.month}.csv"`)
      .send(supportHoursCsv(r, { showValues: req.admin.role === 'admin' }));
  });
  admin.post('/support-hours/entries', (req, res) => {
    let r;
    try { r = supportHours.addEntry({ ...(req.body || {}), actor: req.admin.username }); } catch (e) { hoursErr(e); }
    log(req, 'support_entry_add', r);
    res.status(201).json(r);
  });
  admin.delete('/support-hours/entries/:id', (req, res) => {
    let r;
    try { r = supportHours.removeEntry(req.params.id, { actor: req.admin.username, isAdmin: req.admin.role === 'admin' }); } catch (e) { hoursErr(e); }
    log(req, 'support_entry_delete', r);
    res.json(r);
  });
  admin.put('/groups/:id/rate', adminOnly, (req, res) => {
    let cents;
    try { cents = supportHours.setRate(req.params.id, (req.body || {}).rate); } catch (e) { hoursErr(e); }
    log(req, 'group_rate', { id: Number(req.params.id), cents });
    res.json({ rateCents: cents });
  });
  admin.post('/groups/:id/message', adminOnly, wrap(async (req, res) => {
    let g;
    try { g = groups.get(req.params.id); } catch (e) { groupErr(e); }
    if (!g.networks.length) throw new UserError('O grupo não tem lojas.');
    bulkGuard(req);
    const lojas = new Set(g.networkNames);
    const nodes = (await hs.listNodes()).filter((x) => lojas.has(x.user?.name));
    let r;
    try { r = helpDesk.sendBulk(nodes, (req.body || {}).text, req.admin.username); } catch (e) { helpErr(e); }
    log(req, 'machine_message_bulk', { scope: 'grupo', group: g.name, networks: lojas.size, machines: r.count, online: r.online, chars: [...r.text].length });
    res.json({ ...r, networks: lojas.size });
  }));
  admin.post('/groups/:id/pause', adminOnly, wrap(async (req, res) => {
    let g;
    try { g = groups.get(req.params.id); } catch (e) { groupErr(e); }
    if (!g.networks.length) throw new UserError('O grupo não tem lojas.');
    const done = [];
    for (const id of g.networks) {
      try { done.push(alertPause.pause(id, (req.body || {}).hours)); } catch (e) { pauseErr(e); }
    }
    log(req, 'alerts_pause', { group: g.name, networks: done.map((r) => r.name), hours: done[0].hours, until: done[0].until });
    alerts.send(`🔕 <b>${escHtml(req.admin.username)}</b> pausou os avisos das ${done.length} lojas do grupo <b>${escHtml(g.name)}</b> até ${escHtml(done[0].untilText)} (Brasília). `
      + 'Pedidos de ajuda e de entrada continuam avisando.', { kind: 'pausa_avisos' });
    res.json({ networks: done.length, until: done[0].until });
  }));
  admin.delete('/groups/:id/pause', adminOnly, wrap(async (req, res) => {
    let g;
    try { g = groups.get(req.params.id); } catch (e) { groupErr(e); }
    const resumed = [];
    for (const id of g.networks) {
      try { resumed.push((await alertPause.resume(id, req.admin.username)).name); } catch (e) { if (!(e instanceof PauseError)) throw e; }
    }
    log(req, 'alerts_resume', { group: g.name, networks: resumed });
    res.json({ networks: resumed.length });
  }));
  // acesso temporário: encerrar agora (quem pode criar convites pode encerrar) ou mudar o fim (só administrador)
  admin.post('/members/:nodeId/temp/end', wrap(async (req, res) => {
    const m = await svc.endTempAccess(req.params.nodeId, req.admin.username);
    log(req, 'temp_access_end', { node: req.params.nodeId, name: m.name, network: m.network, reason: 'encerrado' });
    res.json(m);
  }));
  admin.post('/members/:nodeId/temp/extend', adminOnly, wrap(async (req, res) => {
    const m = await svc.extendTempAccess(req.params.nodeId, (req.body || {}).hours);
    log(req, 'temp_access_extend', { node: req.params.nodeId, name: m.name, until: m.tempUntil });
    res.json(m);
  }));

  // registro de sessões: períodos online (do Headscale) e conexões entre máquinas (informadas pelo app)
  admin.get('/sessions', (req, res) => {
    const names = req.scope ? db.prepare(`SELECT name FROM networks WHERE id IN (${req.scope.map(() => '?').join(',') || 'NULL'})`).all(...req.scope).map((r) => r.name) : null;
    res.json(listSessions(db, { days: req.query.days, networks: names, node: req.query.node ? String(req.query.node).slice(0, 40) : null }));
  });

  // disponibilidade por loja (mês no horário de Brasília); contas cliente veem só as redes delas
  const availabilityFor = async (req) => {
    const t = Date.now();
    const month = req.query.month ? String(req.query.month).slice(0, 7) : currentMonth(t);
    let nets = (await svc.overview()).filter((n) => inScope(req, n.id));
    if (req.query.network) {
      nets = nets.filter((n) => String(n.id) === String(req.query.network));
      if (!nets.length) throw new UserError('Rede não encontrada.', 404);
    }
    try {
      return availabilityReport(db, { networks: nets, nodes: await hs.listNodes(), month, nowMs: t });
    } catch (e) { if (e.status) throw new UserError(e.message, e.status); throw e; }
  };
  admin.get('/availability', wrap(async (req, res) => res.json({ ...(await availabilityFor(req)), months: monthOptions(Date.now()) })));
  admin.get('/availability.csv', wrap(async (req, res) => {
    const r = await availabilityFor(req);
    log(req, 'availability_export', { month: r.month, networks: r.networks.map((n) => n.name) });
    res.type('text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="disponibilidade-${r.month}.csv"`)
      .send(availabilityCsv(r));
  }));

  // relatório mensal de uma loja (para imprimir ou salvar em PDF): equipe vê o detalhe; conta cliente, só as redes dela e só números
  admin.get('/networks/:id/report', wrap(async (req, res) => {
    const t = opts.now ? opts.now() : Date.now();
    if (!inScope(req, req.params.id)) throw new UserError('Rede não encontrada.', 404);
    const net = (await svc.overview()).find((n) => n.id === Number(req.params.id));
    if (!net) throw new UserError('Rede não encontrada.', 404);
    const month = req.query.month ? String(req.query.month).slice(0, 7) : currentMonth(t);
    let r;
    try {
      r = monthlyReport(db, { network: net, nodes: await hs.listNodes(), month, nowMs: t, staff: req.admin.role !== 'cliente' });
    } catch (e) { if (e.status) throw new UserError(e.message, e.status); throw e; }
    log(req, 'monthly_report', { network: net.name, month: r.month });
    res.json({ ...r, months: monthOptions(t), generatedBy: req.admin.username });
  }));

  // qualidade da conexão de uma loja: latência, relé (app 1.13+) e quedas, nos últimos 1, 7 ou 30 dias
  admin.get('/networks/:id/quality', wrap(async (req, res) => {
    if (!inScope(req, req.params.id)) throw new UserError('Rede não encontrada.', 404);
    const net = (await svc.overview()).find((n) => n.id === Number(req.params.id));
    if (!net) throw new UserError('Rede não encontrada.', 404);
    const r = qualityReport(db, { network: net, nodes: await hs.listNodes(), days: req.query.days, nowMs: opts.now ? opts.now() : Date.now() });
    res.json({ ...r, speedTest: !!net.speedTest, speed: speedTests.history(net.name, r.days), internet: publicIps.report(net.name, { days: r.days }) });
  }));
  // nome de uma internet da loja ("Fibra", "4G"), para os avisos de troca: equipe (não cliente)
  admin.put('/networks/:id/internet-label', wrap(async (req, res) => {
    const net = (await svc.overview()).find((n) => n.id === Number(req.params.id));
    if (!net) throw new UserError('Rede não encontrada.', 404);
    let label;
    try { label = publicIps.setLabel(net.name, (req.body || {}).key, (req.body || {}).label); } catch (e) {
      if (e instanceof InternetError) throw new UserError(e.message, e.status);
      throw e;
    }
    log(req, 'internet_label', { network: net.name, key: String((req.body || {}).key || '').slice(0, 60), label });
    res.json({ ok: true, label });
  }));
  // pede um teste de velocidade agora (a máquina escolhida da loja recebe na próxima consulta, até 1 minuto)
  admin.post('/networks/:id/speed-test', wrap(async (req, res) => {
    let r;
    try { r = speedTests.requestNow(req.params.id); } catch (e) { if (e instanceof SpeedError) throw new UserError(e.message, e.status); throw e; }
    log(req, 'speed_test_now', { network: r.name });
    res.json({ ok: true });
  }));

  // relatório mensal por e-mail para o cliente: só administradores configuram e mandam na hora
  const reportEmailErr = (e) => { if (e instanceof ReportEmailError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/networks/:id/report-emails', adminOnly, wrap(async (req, res) => {
    let emails;
    try { emails = reportEmail.get(req.params.id); } catch (e) { reportEmailErr(e); }
    res.json({ emails, smtp: !!email.enabled, smtpProblem: email.problem || null });
  }));
  admin.put('/networks/:id/report-emails', adminOnly, wrap(async (req, res) => {
    let emails;
    try { emails = reportEmail.set(req.params.id, String((req.body || {}).emails ?? '')); } catch (e) { reportEmailErr(e); }
    log(req, 'report_emails_set', { network: req.params.id, count: emails.length });
    res.json({ emails });
  }));
  admin.post('/networks/:id/report/email', adminOnly, wrap(async (req, res) => {
    const t = opts.now ? opts.now() : Date.now();
    const month = (req.body || {}).month ? String(req.body.month).slice(0, 7) : currentMonth(t);
    let r;
    try { r = await reportEmail.sendFor(req.params.id, month); } catch (e) {
      if (e.status && !(e instanceof ReportEmailError)) throw new UserError(e.message, e.status);
      reportEmailErr(e);
    }
    log(req, 'monthly_report_email', { network: r.network, month: r.month, to: r.to.length, sent: r.sent });
    if (!r.sent) throw new UserError('O servidor de e-mail recusou a mensagem. O motivo está em Avisos enviados.', 502);
    res.json({ ok: true, to: r.to, month: r.month });
  }));

  // limpeza de máquinas offline há muito tempo (primeiro lista, depois o administrador escolhe o que remover)
  admin.get('/networks/:id/stale', adminOnly, wrap(async (req, res) => {
    res.json(await svc.staleMembers(Number(req.params.id), req.query.days));
  }));
  admin.post('/networks/:id/stale/remove', adminOnly, wrap(async (req, res) => {
    const { days, ids } = req.body || {};
    const r = await svc.cleanupStale(Number(req.params.id), days, ids);
    let pgGone = false;
    for (const m of r.removed) { notes.remove(m.id); peripherals.forget(m.id); pgGone = pgBackup.forget(m.id) || pgGone; }
    if (pgGone) await svc.syncPolicy().catch((e) => console.error(`Política: ${e.message}`));
    log(req, 'stale_cleanup', { network: req.params.id, days, removed: r.removed.map((m) => m.name), skipped: r.skipped.length });
    res.json(r);
  }));

  // Motivos já usados por esta pessoa e sugestões, para a caixa "Motivo do acesso".
  admin.get('/access-reasons', (req, res) => {
    res.json({ suggestions: accessReasons.suggestions(req.admin.username), required: req.admin.role !== 'cliente' });
  });

  // Autorização da loja antes do acesso (redes com a opção ligada): administrador e técnico pedem; a loja clica em Permitir na máquina.
  const consentErr = (e) => { if (e instanceof ConsentError) throw new UserError(e.message, e.status); throw e; };
  const useConsent = (id, what) => { try { return consents.use(id, what); } catch (e) { return consentErr(e); } };
  const consentLog = (c) => (c ? { autorizacao: c.id, ...(c.status === 'pulado' ? { pulado: c.skipReason } : { usuarioWindows: c.windowsUser || '' }) } : {});
  const reasonFrom = (v) => {
    try { return cleanReason(v === undefined ? undefined : String(v)); } catch (e) {
      if (e instanceof ReasonError) throw new UserError(e.message, e.status);
      throw e;
    }
  };
  admin.post('/members/:nodeId/consent', wrap(async (req, res) => {
    const b = req.body || {};
    const reason = reasonFrom(b.motivo);
    if (!reason) throw new UserError('Informe o motivo do acesso.', 400);
    let r;
    try { r = await consents.request(req.params.nodeId, { kind: b.kind, actor: req.admin.username, reason }); } catch (e) { consentErr(e); }
    if (!r.required) return res.json(r);
    log(req, 'consent_request', { id: r.id, node: req.params.nodeId, name: r.name, network: r.network, acesso: r.kind, motivo: reason });
    res.status(201).json(r);
  }));
  admin.get('/consents/:id', (req, res) => { try { res.json(consents.get(req.params.id)); } catch (e) { consentErr(e); } });
  // Emergência: só o administrador pula o aceite, com o motivo; vai para o registro e para o Telegram/WhatsApp.
  admin.post('/members/:nodeId/consent/skip', adminOnly, wrap(async (req, res) => {
    const b = req.body || {};
    const reason = reasonFrom(b.motivo);
    if (!reason) throw new UserError('Informe o motivo do acesso.', 400);
    let r;
    try { r = await consents.skip(req.params.nodeId, { kind: b.kind, actor: req.admin.username, reason, skipReason: b.skipReason }); } catch (e) { consentErr(e); }
    log(req, 'consent_skip', { id: r.id, node: req.params.nodeId, name: r.name, network: r.network, acesso: r.kind, motivo: reason, pulado: r.skipReason });
    alerts.send(`⚠️ <b>${escHtml(req.admin.username)}</b> pulou a autorização da loja para abrir a ${escHtml(CONSENT_KINDS[r.kind])} de <b>${escHtml(r.name)}</b> (rede <b>${escHtml(r.network)}</b>). Motivo: ${escHtml(r.skipReason)}`, { kind: 'autorizacao_pulada' });
    res.status(201).json(r);
  }));

  // Área de Trabalho Remota: a equipe informa o motivo (?motivo=...), que vai para o registro e para o relatório mensal da loja.
  // A conta cliente acessa as próprias máquinas sem precisar de motivo.
  admin.get('/members/:nodeId/rdp', wrap(async (req, res) => {
    let reason;
    try { reason = cleanReason(req.query.motivo === undefined ? undefined : String(req.query.motivo)); } catch (e) {
      if (e instanceof ReasonError) throw new UserError(e.message, e.status);
      throw e;
    }
    if (!reason && req.admin.role !== 'cliente') throw new UserError('Informe o motivo do acesso.', 400);
    const f = await svc.rdpFile(req.params.nodeId, { networks: req.scope });
    let consent = null;
    if (req.admin.role !== 'cliente' && consents.requiredFor(f.network)) {
      consent = useConsent(req.query.consent, { nodeId: req.params.nodeId, kind: 'rdp', actor: req.admin.username });
    }
    accessReasons.record({ actor: req.admin.username, kind: 'rdp', nodeId: req.params.nodeId, nodeName: f.name, network: f.network, reason });
    log(req, 'rdp_download', { node: req.params.nodeId, name: f.name, ...(reason ? { motivo: reason } : {}), ...consentLog(consent) });
    res.type('application/x-rdp')
      .set('Content-Disposition', `attachment; filename="${f.filename.replace(/[^a-z0-9.-]/gi, '_')}"`)
      .send(f.content);
  }));
  // Print da tela: administrador e técnico pedem e veem (cliente não). A imagem fica 7 dias.
  const shotErr = (e) => { if (e instanceof ShotError) throw new UserError(e.message, e.status); throw e; };
  admin.post('/members/:nodeId/screenshot', wrap(async (req, res) => {
    let r;
    try { r = await screenshots.request(req.params.nodeId, req.admin.username); } catch (e) { shotErr(e); }
    log(req, 'screenshot_request', { id: r.id, node: req.params.nodeId, name: r.name });
    res.status(201).json(r);
  }));
  admin.get('/members/:nodeId/screenshots', (req, res) => res.json(screenshots.list(req.params.nodeId)));
  admin.get('/screenshots/:id', (req, res) => { try { res.json(screenshots.get(req.params.id)); } catch (e) { shotErr(e); } });
  admin.get('/screenshots/:id/image', (req, res) => {
    let img;
    try { img = screenshots.image(req.params.id); } catch (e) { shotErr(e); }
    log(req, 'screenshot_view', { id: Number(req.params.id) });
    res.type(img.mime).set('Content-Disposition', `inline; filename="print-${Number(req.params.id)}.${img.mime === 'image/png' ? 'png' : 'jpg'}"`).send(img.data);
  });

  // Ações rápidas: administrador e técnico (cliente não). Só a fila de impressão e os serviços cadastrados na rede.
  const quickErr = (e) => { if (e instanceof QuickError) throw new UserError(e.message, e.status); throw e; };
  admin.post('/members/:nodeId/action', wrap(async (req, res) => {
    const b = req.body || {};
    let r;
    try { r = await quickActions.request(req.params.nodeId, { action: b.action, service: b.service, actor: req.admin.username }); } catch (e) { quickErr(e); }
    log(req, 'quick_action_request', { id: r.id, node: req.params.nodeId, name: r.name, network: r.network, acao: r.label });
    res.status(201).json(r);
  }));
  admin.get('/members/:nodeId/actions', wrap(async (req, res) => {
    const node = await svc.findNode(req.params.nodeId);
    res.json({ services: quickActions.servicesOf(node.user?.name || ''), actions: quickActions.list(req.params.nodeId) });
  }));
  admin.get('/actions/:id', (req, res) => { try { res.json(quickActions.get(req.params.id)); } catch (e) { quickErr(e); } });

  // Reiniciar pelo painel: administrador e técnico (cliente não). Corpo { at } vazio = agora; ou um horário até 7 dias à frente.
  const rebootErr = (e) => { if (e instanceof RebootError) throw new UserError(e.message, e.status); throw e; };
  admin.post('/members/:nodeId/reboot', wrap(async (req, res) => {
    let r;
    try { r = await reboots.request(req.params.nodeId, { at: (req.body || {}).at, actor: req.admin.username }); } catch (e) { rebootErr(e); }
    log(req, 'reboot_request', { node: req.params.nodeId, name: r.name, at: r.at });
    res.status(201).json(r);
  }));
  admin.delete('/reboots/:id', wrap(async (req, res) => {
    let r;
    try { r = reboots.cancel(req.params.id, req.admin.username); } catch (e) { rebootErr(e); }
    log(req, 'reboot_cancel', { id: r.id, name: r.name, delivered: r.wasDelivered });
    res.json(r);
  }));
  // Ver a tela pelo navegador: administrador e técnico. Devolve o endereço do Guacamole com um pacote de uso único que vale 1 minuto.
  admin.get('/remote-desktop', (req, res) => res.json({ enabled: guac.enabled && req.admin.role !== 'cliente', problem: guac.problem || null,
    recording: recordings.enabled, recordingDays: recordings.days }));
  // gravações da tela pelo navegador: só administradores veem a lista e assistem (cada vez vai para o registro)
  const recErr = (e) => { if (e instanceof RecordingError) throw new UserError(e.message, e.status); throw e; };
  admin.get('/recordings', adminOnly, (req, res) => res.json({ enabled: recordings.enabled, days: recordings.days, rows: recordings.list({ limit: req.query.limit }) }));
  admin.get('/recordings/:id/file', adminOnly, (req, res) => {
    let f;
    try { f = recordings.file(req.params.id); } catch (e) { recErr(e); }
    log(req, 'recording_view', { id: f.row.id, name: f.row.name, network: f.row.network, by: f.row.actor });
    res.type('application/octet-stream').sendFile(path.resolve(f.path), { dotfiles: 'deny' });
  });
  admin.post('/members/:nodeId/remote', wrap(async (req, res) => {
    const b = req.body || {};
    const reason = reasonFrom(b.motivo);
    if (!reason) throw new UserError('Informe o motivo do acesso.', 400);
    const node = await svc.findNode(req.params.nodeId);
    const ip = (node.ipAddresses || []).find((a) => a.includes('.'));
    const name = node.givenName || node.name;
    if (!ip) throw new UserError('A máquina não tem IP na rede.', 404);
    if (!node.online) throw new UserError('A máquina está offline: ligue-a (ou use Ligar) e tente de novo.', 409);
    const t = opts.now ? opts.now() : Date.now();
    const recordingName = recordings.enabled ? recordings.newName() : '';
    let r;
    try { r = remoteLink(guac, { actor: req.admin.username, ip, name, recordingName, nowMs: t }); } catch (e) {
      if (e instanceof RemoteError) throw new UserError(e.message, e.status);
      throw e;
    }
    const network = node.user?.name || '';
    const consent = consents.requiredFor(network)
      ? useConsent(b.consent, { nodeId: req.params.nodeId, kind: 'tela', actor: req.admin.username }) : null;
    accessReasons.record({ actor: req.admin.username, kind: 'tela', nodeId: req.params.nodeId, nodeName: name, network, reason });
    const recordingId = recordingName ? recordings.record({ name: recordingName, actor: req.admin.username, nodeId: req.params.nodeId, nodeName: name, network, reason }) : null;
    // O Guacamole aceita o mesmo pacote mais de uma vez enquanto ele vale (1 minuto): por isso o painel entrega um link próprio, de
    // uso único e só para quem pediu, que redireciona para o Guacamole.
    for (const [k, v] of remoteLinks) if (v.exp < t) remoteLinks.delete(k);
    const nonce = crypto.randomBytes(18).toString('base64url');
    remoteLinks.set(nonce, { url: r.url, actor: req.admin.username, exp: t + GUAC_LINK_MS });
    log(req, 'remote_open', { node: req.params.nodeId, name, network, motivo: reason, ...consentLog(consent), ...(recordingId ? { gravacao: recordingId } : {}) });
    res.json({ url: `/api/admin/remote/${nonce}`, expires: r.expires, recorded: !!recordingId });
  }));
  admin.get('/remote/:nonce', (req, res) => {
    const v = remoteLinks.get(String(req.params.nonce));
    remoteLinks.delete(String(req.params.nonce));
    const t = opts.now ? opts.now() : Date.now();
    if (!v || v.exp < t || v.actor !== req.admin.username) {
      return res.status(410).type('text/plain; charset=utf-8').send('Este link já foi usado ou venceu. Volte ao painel e clique em Tela de novo.');
    }
    res.redirect(302, v.url);
  });
  admin.get('/members/:nodeId/routes', wrap(async (req, res) => res.json(await svc.memberRoutes(req.params.nodeId))));
  admin.post('/members/:nodeId/routes', adminOnly, wrap(async (req, res) => {
    const r = await svc.addSubnet(req.params.nodeId, req.body || {});
    log(req, 'route_add', { node: req.params.nodeId, route: r.route.route, cidr: r.route.cidr, mode: r.route.mode });
    res.status(201).json(r);
  }));
  admin.patch('/members/:nodeId/routes', adminOnly, wrap(async (req, res) => {
    const { route, approved } = req.body || {};
    const r = await svc.setRouteApproval(req.params.nodeId, String(route || ''), !!approved);
    log(req, approved ? 'route_approve' : 'route_remove', { node: req.params.nodeId, route });
    res.json(r);
  }));

  admin.get('/networks/:id/requests', (req, res) => res.json(svc.listJoinRequests(Number(req.params.id))));
  admin.post('/networks/:id/requests/:reqId', (req, res) => {
    const approve = !!(req.body || {}).approve;
    const r = svc.decideJoinRequest(Number(req.params.id), Number(req.params.reqId), approve, req.admin.username);
    log(req, approve ? 'join_approve' : 'join_reject', { network: req.params.id, hostname: r.hostname });
    res.json(r);
  });

  admin.get('/networks/:id/invites', (req, res) => res.json(svc.listInvites(Number(req.params.id))));
  admin.post('/networks/:id/invites', (req, res) => {
    const inv = svc.createInvite(Number(req.params.id), req.body || {});
    log(req, 'invite_create', { network: req.params.id, maxUses: inv.maxUses, expiresAt: inv.expiresAt, ...(inv.accessHours ? { accessHours: inv.accessHours } : {}) });
    res.status(201).json(inv);
  });
  admin.delete('/networks/:id/invites/:inviteId', (req, res) => {
    svc.deleteInvite(Number(req.params.id), Number(req.params.inviteId));
    log(req, 'invite_delete', { network: req.params.id, invite: req.params.inviteId });
    res.json({ ok: true });
  });
  admin.get('/networks/:id/keys', adminOnly, wrap(async (req, res) => res.json(await svc.listDirectKeys(Number(req.params.id)))));
  admin.delete('/networks/:id/keys/:keyId', adminOnly, wrap(async (req, res) => {
    const k = await svc.revokeDirectKey(Number(req.params.id), req.params.keyId);
    log(req, 'key_revoke', { network: req.params.id, key: k.id, reusable: k.reusable });
    res.json({ ok: true });
  }));
  admin.post('/networks/:id/keys', adminOnly, wrap(async (req, res) => {
    const k = await svc.createDirectKey(Number(req.params.id), req.body || {});
    log(req, 'key_create', { network: req.params.id, reusable: k.reusable, expiresAt: k.expiresAt });
    res.status(201).json(k);
  }));

  admin.get('/policy', adminOnly, wrap(async (req, res) => res.type('application/json').send(await svc.getPolicyPreview())));
  admin.post('/policy/sync', adminOnly, wrap(async (req, res) => {
    await svc.startupSync();
    log(req, 'policy_sync');
    res.json({ ok: true });
  }));
  admin.get('/notifications', (req, res) => res.json({
    telegram: notifier.enabled, telegramApproval: approver.enabled,
    whatsapp: !!whatsapp.enabled, whatsappProvider: whatsapp.provider || null, whatsappProblem: whatsapp.problem || null,
    whatsappAll: !!(whatsapp.enabled && whatsapp.all), alerts: alerts.enabled,
    email: !!email.enabled, emailAlerts: !!email.alertsOn, emailProblem: email.problem || null, emailAll: !!(email.alertsOn && email.all),
    telegramHealth: alerts.enabled ? noticeLog.health() : null, offlineMinutes: Number(env.OFFLINE_ALERT_MINUTES || 10),
  }));
  admin.get('/notifications/history', adminOnly, (req, res) => res.json({
    telegram: notifier.enabled, whatsapp: !!whatsapp.enabled, email: !!email.alertsOn, health: noticeLog.health(), rows: noticeLog.list(req.query.limit),
  }));
  admin.post('/notifications/test', adminOnly, wrap(async (req, res) => {
    if (!alerts.enabled) throw new UserError('Nenhum canal de aviso configurado no .env (Telegram, WhatsApp ou e-mail).');
    const r = await alerts.sendEach(`🧪 Teste de aviso do RGConnect (${escHtml(publicUrl)})`, { kind: 'teste' });
    const falhou = [r.telegram === false && 'o Telegram (confira o token e o chat id)', r.whatsapp === false && 'o WhatsApp (confira WHATSAPP_PHONE e WHATSAPP_API_KEY)',
      r.email === false && 'o e-mail (confira SMTP_HOST, SMTP_USER e SMTP_PASSWORD)'].filter(Boolean);
    if (falhou.length) {
      const foi = [r.telegram && 'Telegram', r.whatsapp && 'WhatsApp', r.email && 'e-mail'].filter(Boolean);
      throw new UserError(`${foi.length ? `Enviado pelo ${foi.join(' e ')}, mas ` : ''}${falhou.join(' e ')} recusou a mensagem. O motivo está em Avisos enviados.`, 502);
    }
    res.json({ ok: true, telegram: r.telegram === true, whatsapp: r.whatsapp === true, email: r.email === true });
  }));

  // resumo semanal: ver como está agora e mandar na hora (o envio automático é no horário de RESUMO_SEMANAL)
  admin.get('/weekly-summary', adminOnly, wrap(async (req, res) => {
    const s = await weekly.build();
    res.json({ html: s.html, attention: s.attention, schedule: weekly.describe(), enabled: !!weekly.schedule, channels: alerts.enabled });
  }));
  admin.post('/weekly-summary/send', adminOnly, wrap(async (req, res) => {
    if (!alerts.enabled) throw new UserError('Nenhum canal de aviso configurado no .env (Telegram, WhatsApp ou e-mail).');
    const r = await weekly.sendNow();
    log(req, 'weekly_summary_send', { attention: r.attention, telegram: r.sent.telegram, whatsapp: r.sent.whatsapp });
    if (r.sent.telegram !== true && r.sent.whatsapp !== true && r.sent.email !== true) throw new UserError('O resumo não foi aceito por nenhum canal. O motivo está em Avisos enviados.', 502);
    res.json({ ok: true, telegram: r.sent.telegram === true, whatsapp: r.sent.whatsapp === true, email: r.sent.email === true });
  }));

  admin.get('/audit', adminOnly, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 200, 1000);
    res.json(db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit));
  });

  // busca (filtros, paginação) e exportação em CSV do registro de atividades
  const auditFilters = (q) => ({
    action: q.action, actor: q.actor, q: q.q, from: q.from, to: q.to, limit: q.limit, offset: q.offset,
  });
  admin.get('/audit/search', adminOnly, (req, res) => res.json(searchAudit(db, auditFilters(req.query))));
  admin.get('/audit/actions', adminOnly, (req, res) => res.json(auditActions(db)));
  admin.get('/audit/export.csv', adminOnly, (req, res) => {
    const { csv, count } = auditCsv(db, auditFilters(req.query));
    log(req, 'audit_export', { rows: count });
    res.type('text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="rgconnect-atividades-${new Date().toISOString().slice(0, 10)}.csv"`)
      .send(csv);
  });

  app.use('/api/admin', admin);

  app.use('/api', (req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));
  // fora da API: página em português, em vez da página em inglês do Express
  app.use((req, res) => res.status(404).sendFile(path.join(ROOT, 'public', 'nao-encontrada.html')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof UserError || err instanceof AuthError) return res.status(err.status).json({ error: err.message, ...(err.needTotp ? { needTotp: true } : {}) });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'JSON inválido.' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'Dados grandes demais.' });
    console.error(err);
    if (err?.message?.startsWith('Headscale:')) {
      return res.status(502).json({ error: `Erro ao falar com o Headscale: ${err.message.replace(/^Headscale:\s*/, '')}` });
    }
    res.status(500).json({ error: 'Erro interno.' });
  });

  return { app, svc, db, monitor, notifier, whatsapp, email, reportEmail, reboots, screenshots, consents, quickActions, publicIps, recordings, chat, peripherals, scriptsLib, installers, pgBackup, alerts, approver, noticeLog, sessionTracker, sweepTemp, sweepExit, sweepSchedule, sweepPause, alertPause, exitNodes, inventory, machineAlerts, weekly, helpDesk, healthAlerts };
}

// Execução direta: node src/server.js
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { app, svc, monitor, notifier, whatsapp, email, reportEmail, reboots, screenshots, consents, quickActions, publicIps, recordings, chat, peripherals, scriptsLib, installers, pgBackup, alerts, approver, sessionTracker, sweepTemp, sweepExit, sweepSchedule, sweepPause, weekly, healthAlerts } = createApp();
  const port = Number(process.env.PORT || 3000);

  const sync = async (attempt = 1) => {
    try {
      await svc.startupSync();
      console.log('Redes e política sincronizadas com o Headscale.');
    } catch (e) {
      const wait = Math.min(60, attempt * 5);
      console.error(`Falha ao sincronizar com o Headscale (${e.message}). Nova tentativa em ${wait}s.`);
      setTimeout(() => sync(attempt + 1), wait * 1000);
    }
  };

  const server = app.listen(port, () => {
    console.log(`RGConnect painel ouvindo na porta ${port}`);
    sync();
    // sempre, com ou sem Telegram: registro de sessões e fim dos acessos temporários
    sessionTracker.start(60000);
    // Primeira execução das tarefas periódicas. STARTUP_TIMERS_MS existe só para o teste de subida (test/subida.test.js)
    // rodar todas elas logo, em vez de esperar 15 s, 30 s ou 1 minuto: o #53 passou no CI e caía na primeira varredura.
    const first = (ms) => (Number(process.env.STARTUP_TIMERS_MS) > 0 ? Number(process.env.STARTUP_TIMERS_MS) : ms);
    // Um erro aqui nunca derruba o painel: vai para o log e a próxima volta tenta de novo.
    const guarded = (label, fn) => () => {
      try { Promise.resolve(fn()).catch((e) => console.error(`${label}: ${e.message}`)); } catch (e) { console.error(`${label}: ${e.message}`); }
    };
    const sweep = guarded('Varredura', () => {
      sweepTemp().catch((e) => console.error(`Acesso temporário: ${e.message}`));
      sweepPause().catch((e) => console.error(`Pausa de avisos: ${e.message}`));
      try { reboots.sweep(); } catch (e) { console.error(`Reinícios: ${e.message}`); }
      try { screenshots.sweep(); } catch (e) { console.error(`Prints: ${e.message}`); }
      try { quickActions.sweep(); consents.sweep(); } catch (e) { console.error(`Ações rápidas: ${e.message}`); }
      publicIps.sweep().catch((e) => console.error(`Troca de internet: ${e.message}`));
      try { chat.sweep(); } catch (e) { console.error(`Conversas: ${e.message}`); }
      try { app.locals.helpDesk?.sweep(); } catch (e) { console.error(`Pedidos de ajuda: ${e.message}`); }
      peripherals.sweep().catch((e) => console.error(`Periféricos: ${e.message}`));
      try { scriptsLib.sweep(); } catch (e) { console.error(`Scripts: ${e.message}`); }
      try { installers.sweep(); } catch (e) { console.error(`Instalações: ${e.message}`); }
      pgBackup.sweep().catch((e) => console.error(`Backup do banco: ${e.message}`));
      return sweepSchedule().catch((e) => console.error(`Horário de acesso: ${e.message}`))
        .finally(() => sweepExit().catch((e) => console.error(`Saída para a internet: ${e.message}`)));
    });
    setTimeout(sweep, first(15e3)).unref();
    setInterval(sweep, 60e3).unref();
    if (recordings.enabled) {
      console.log(`Gravação da tela pelo navegador ligada (guarda ${recordings.days} dias).`);
      const recSweep = guarded('Gravações', () => recordings.sweep());
      setTimeout(recSweep, first(120e3)).unref();
      setInterval(recSweep, 3600e3).unref();
    }
    if (alerts.enabled) monitor.start(60000);
    // saúde do servidor (backup, monitoramento, disco, Headscale, certificados): avisa sozinho quando algo fica vermelho
    if (alerts.enabled) {
      console.log('Avisos da saúde do servidor ativados (confere a cada 15 minutos).');
      const healthTick = guarded('Saúde do servidor', () => healthAlerts.check());
      setTimeout(healthTick, first(5 * 60e3)).unref();
      setInterval(healthTick, HEALTH_CHECK_MS).unref();
    }
    if (alerts.enabled && weekly.schedule) {
      console.log(`Resumo semanal ativado: ${weekly.describe()} (horário de Brasília).`);
      const tick = guarded('Resumo semanal', () => weekly.tick());
      setTimeout(tick, first(60e3)).unref();
      setInterval(tick, 5 * 60e3).unref();
    }
    if (email.enabled) {
      console.log(`E-mail ativado${email.alertsOn ? ` (avisos para ${email.to.length} endereço(s), ${email.all ? 'todos os avisos' : 'os mesmos do WhatsApp'})` : ' (só relatórios mensais)'}.`);
      // relatório mensal para os e-mails de cada loja: todo dia 1º a partir das 8h de Brasília
      const reports = guarded('Relatório por e-mail', () => reportEmail.sweep());
      setTimeout(reports, first(90e3)).unref();
      setInterval(reports, 10 * 60e3).unref();
    }
    if (whatsapp.enabled) console.log(`Avisos pelo WhatsApp ativados (${whatsapp.provider}, ${whatsapp.all ? 'todos os avisos' : 'só máquinas e redes offline'}).`);
    if (notifier.enabled) {
      console.log('Avisos pelo Telegram ativados.');
      // confere o token e a rede do Telegram de tempos em tempos (sem mandar mensagem), para notar que parou mesmo sem eventos
      const check = guarded('Telegram', () => notifier.check());
      setTimeout(check, first(30e3)).unref();
      setInterval(check, 6 * 3600e3).unref();
      if (approver.enabled) { console.log('Aprovação de pedidos e comandos (/offline, /ajuda, /status) pelo Telegram ativados.'); approver.start(); }
    }
  });

  // Encerramento limpo. No contêiner o Node é o processo 1 e, sem isto, ignora o SIGTERM do "docker compose stop/up": o Docker
  // espera 10 s e mata o painel. Isso alongava cada atualização e cada backup (que para o painel) e cortava o banco no meio.
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    console.log(`Recebido ${signal}: encerrando o painel.`);
    const force = setTimeout(() => { console.error('Encerramento demorou mais de 5 s: saindo assim mesmo.'); process.exit(0); }, 5000);
    force.unref();
    server.close(() => {
      try { app.locals.db?.close(); } catch (e) { console.error(`Ao fechar o banco: ${e.message}`); }
      clearTimeout(force);
      process.exit(0);
    });
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
