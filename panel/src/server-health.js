// Saúde do servidor, para a tela "Administração > Saúde do servidor": junta o que o painel consegue ver de dentro do
// contêiner, sem precisar de alguém no VPS. Cada item volta como { key, label, level, value, detail }, com level:
// ok (tudo certo), warn (atenção), bad (resolver) ou info (só informação / não deu para conferir).
//
// O que o painel não enxerga sozinho (o cron do VPS) chega por arquivos que os scripts gravam na pasta de dados:
//   backup-status.json     scripts/backup.sh      (último backup e a cópia externa)
//   heartbeat-status.json  scripts/heartbeat.sh   (última conferência do monitoramento e o que falhou)
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { readBackupStatus } from './weekly-summary.js';
import { escHtml } from './notifier.js';

const HOUR = 3600e3;
const BACKUP_MAX_HOURS = 30; // o backup roda uma vez por dia
const HEARTBEAT_MAX_MINUTES = 20; // o heartbeat roda a cada 5 minutos
const CERT_CACHE_MS = 6 * HOUR;

/** Estado gravado pelo scripts/heartbeat.sh: { em: epoch, ok: bool, problemas: [texto] }. */
export function readHeartbeatStatus(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, 'heartbeat-status.json'), 'utf8'));
    const em = Number(j.em);
    if (!Number.isFinite(em) || em <= 0) return null;
    const problemas = Array.isArray(j.problemas) ? j.problemas.map((p) => String(p).slice(0, 200)).slice(0, 10) : [];
    return { em: em * 1000, ok: j.ok === true, problemas };
  } catch { return null; }
}

/** Data de vencimento do certificado servido em host:443 (ms), ou lança. */
export function probeCert(host, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port: 443, servername: host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = sock.getPeerCertificate();
      const authorized = sock.authorized;
      sock.end();
      const to = Date.parse(cert?.valid_to || '');
      if (!Number.isFinite(to)) reject(new Error('certificado sem data de vencimento'));
      else resolve({ validTo: to, authorized, error: authorized ? '' : String(sock.authorizationError || '') });
    });
    sock.on('timeout', () => { sock.destroy(); reject(new Error('sem resposta')); });
    sock.on('error', (e) => reject(e));
  });
}

const fmtBytes = (n) => {
  if (!Number.isFinite(n)) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
};
const ago = (ms) => {
  const m = Math.round(ms / 60e3);
  if (m < 60) return `há ${m} min`;
  const h = Math.round(m / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.round(h / 24)} dias`;
};
const hostOf = (url) => { try { const u = new URL(url); return u.protocol === 'https:' ? u.hostname : ''; } catch { return ''; } };

export function createServerHealth({ dataDir, hs, env = {}, now = () => Date.now(), certProbe = probeCert, appVersion = () => '', startedAt = Date.now() }) {
  const certCache = new Map(); // host -> { at, result | error }

  async function cert(host) {
    const c = certCache.get(host);
    if (c && now() - c.at < CERT_CACHE_MS) return c;
    let entry;
    try { entry = { at: now(), result: await certProbe(host) }; } catch (e) { entry = { at: now(), error: e.message || String(e) }; }
    certCache.set(host, entry);
    return entry;
  }

  function backupItem() {
    const b = readBackupStatus(dataDir);
    if (!b) return { key: 'backup', label: 'Backup', level: 'warn', value: 'nenhum registrado', detail: 'O painel não viu nenhum backup. Configure com sudo ./scripts/backup-configurar.sh no VPS.' };
    const age = now() - b.local;
    const old = age > BACKUP_MAX_HOURS * HOUR;
    let level = old ? 'bad' : 'ok';
    let detail = old ? `O backup diário parou: o último foi ${ago(age)}. Confira o agendamento (sudo ./scripts/diagnostico.sh).` : '';
    if (b.externo === 'falhou') { level = 'bad'; detail = (detail ? `${detail} ` : '') + 'O último envio para fora do VPS falhou (o backup local existe).'; }
    else if (b.externo === 'desligado' && level === 'ok') { level = 'warn'; detail = 'Sem cópia fora do VPS: se o servidor morrer, o backup vai junto. Configure o BACKUP_REMOTE.'; }
    const ext = b.externo === 'ok' ? `cópia externa ok${b.externoEm ? ` ${ago(now() - b.externoEm)}` : ''}` : b.externo === 'falhou' ? 'cópia externa falhou' : 'sem cópia externa';
    return { key: 'backup', label: 'Backup', level, value: `${ago(age)} · ${ext}`, detail };
  }

  function heartbeatItem() {
    const h = readHeartbeatStatus(dataDir);
    if (!h) return { key: 'heartbeat', label: 'Monitoramento', level: 'warn', value: 'não configurado', detail: 'Sem o heartbeat, ninguém avisa se o VPS inteiro cair. Configure com sudo ./scripts/monitor-configurar.sh.' };
    const age = now() - h.em;
    if (age > HEARTBEAT_MAX_MINUTES * 60e3) return { key: 'heartbeat', label: 'Monitoramento', level: 'bad', value: `parou ${ago(age)}`, detail: 'O heartbeat roda a cada 5 minutos e não roda mais. Confira o agendamento (sudo ./scripts/diagnostico.sh).' };
    if (!h.ok) return { key: 'heartbeat', label: 'Monitoramento', level: 'bad', value: `falhou ${ago(age)}`, detail: h.problemas.join('; ') || 'Uma das conferências falhou.' };
    return { key: 'heartbeat', label: 'Monitoramento', level: 'ok', value: `tudo certo ${ago(age)}`, detail: '' };
  }

  function diskItem() {
    try {
      const s = fs.statfsSync(dataDir);
      const total = s.blocks * s.bsize;
      const free = s.bavail * s.bsize;
      const used = total > 0 ? Math.round(((total - free) / total) * 100) : 0;
      const level = used >= 90 ? 'bad' : used >= 80 ? 'warn' : 'ok';
      return { key: 'disk', label: 'Disco', level, value: `${used}% usado · ${fmtBytes(free)} livres de ${fmtBytes(total)}`,
        detail: level === 'ok' ? '' : 'Pouco espaço: backups antigos, gravações e imagens do Docker são os suspeitos de sempre.' };
    } catch (e) { return { key: 'disk', label: 'Disco', level: 'info', value: 'não deu para medir', detail: e.message }; }
  }

  function dbItem() {
    let size = 0;
    let found = false;
    for (const f of ['rgconnect.sqlite', 'rgconnect.sqlite-wal']) {
      try { size += fs.statSync(path.join(dataDir, f)).size; found = true; } catch { /* sem o arquivo */ }
    }
    return { key: 'db', label: 'Banco do painel', level: 'info', value: found ? fmtBytes(size) : 'não encontrado', detail: '' };
  }

  async function headscaleItem() {
    try {
      const h = await hs.health();
      const ok = h?.databaseConnectivity !== false;
      let version = '';
      try { version = String((await hs.version())?.version || ''); } catch { /* versões antigas não respondem /version */ }
      return { key: 'headscale', label: 'Headscale', level: ok ? 'ok' : 'bad', value: `${ok ? 'no ar' : 'sem banco'}${version ? ` · ${version}` : ''}`,
        detail: ok ? '' : 'O Headscale respondeu, mas sem acesso ao banco dele.' };
    } catch (e) {
      return { key: 'headscale', label: 'Headscale', level: 'bad', value: 'fora do ar', detail: e.message };
    }
  }

  async function certItems() {
    const hosts = [...new Set([hostOf(env.PUBLIC_URL || ''), hostOf(env.LOGIN_SERVER || '')].filter(Boolean))];
    if (!hosts.length) return [{ key: 'cert', label: 'Certificados', level: 'info', value: 'sem HTTPS configurado', detail: '' }];
    return Promise.all(hosts.map(async (host) => {
      const c = await cert(host);
      const label = `Certificado ${host}`;
      if (c.error) return { key: `cert:${host}`, label, level: 'info', value: 'não deu para conferir daqui', detail: `${c.error}. Alguns VPS não alcançam o próprio endereço público.` };
      const days = Math.floor((c.result.validTo - now()) / 86400e3);
      let level = days < 7 ? 'bad' : days < 20 ? 'warn' : 'ok';
      let detail = level === 'ok' ? '' : 'O Caddy renova sozinho uns 30 dias antes. Se chegou aqui, a renovação está falhando: veja o log do Caddy (portas 80/443 e DNS).';
      if (!c.result.authorized) { level = 'bad'; detail = `O navegador não confia neste certificado (${c.result.error || 'motivo desconhecido'}).`; }
      return { key: `cert:${host}`, label, level, value: days < 0 ? 'vencido' : `vence em ${days} dia${days === 1 ? '' : 's'}`, detail };
    }));
  }

  function versionsItem() {
    let panel = '';
    try { panel = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { /* sem package.json */ }
    const app = appVersion();
    return { key: 'versions', label: 'Versões', level: 'info',
      value: [`painel ${panel || '?'}`, `Node ${process.versions.node}`, app ? `app Windows ${app}` : ''].filter(Boolean).join(' · '),
      detail: `Painel ligado ${ago(now() - startedAt)}.` };
  }

  async function collect() {
    const [hsItem, certs] = await Promise.all([headscaleItem(), certItems()]);
    const items = [hsItem, backupItem(), heartbeatItem(), diskItem(), ...certs, dbItem(), versionsItem()];
    const worst = items.some((i) => i.level === 'bad') ? 'bad' : items.some((i) => i.level === 'warn') ? 'warn' : 'ok';
    return { checkedAt: new Date(now()).toISOString(), worst, items };
  }

  return { collect };
}

// ---------- avisos (Telegram, WhatsApp e e-mail) ----------
// O painel confere a saúde sozinho de tempos em tempos e avisa quando um item fica vermelho (ou um certificado entra na
// faixa amarela: a renovação automática já devia ter acontecido). Para não avisar de um tropeço (ex.: o Headscale
// reiniciando durante o atualizar.sh), o problema precisa aparecer em duas conferências seguidas. Depois: lembrete uma vez
// por dia enquanto continuar, e um aviso curto quando resolver. O estado fica no banco (panel_state), para uma
// reinicialização do painel não repetir nem esquecer avisos.
export const HEALTH_CHECK_MS = 15 * 60e3;
export const HEALTH_REMIND_MS = 24 * HOUR;
const STATE_KEY = 'saude_servidor_avisos';

export const alertWorthy = (i) => i.level === 'bad' || (i.key.startsWith('cert:') && i.level === 'warn');

export function createServerHealthAlerts({ health, alerts, db, now = () => Date.now(), log = console }) {
  const load = () => {
    try { return JSON.parse(db.prepare('SELECT value FROM panel_state WHERE key = ?').get(STATE_KEY)?.value || '{}'); } catch { return {}; }
  };
  const save = (st) => db.prepare('INSERT INTO panel_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(STATE_KEY, JSON.stringify(st));

  /** Uma conferência. Devolve o texto enviado (ou null). Sem nenhum canal ligado, não faz nada. */
  async function check() {
    if (!alerts?.enabled) return null;
    const r = await health.collect();
    const t = now();
    const st = load(); // key -> { seen: vezes seguidas, notifiedAt, label }
    const next = {};
    const fresh = []; const remind = []; const gone = [];
    for (const i of r.items.filter(alertWorthy)) {
      const prev = st[i.key] || { seen: 0, notifiedAt: 0 };
      const cur = { seen: prev.seen + 1, notifiedAt: prev.notifiedAt || 0, label: i.label };
      if (!cur.notifiedAt && cur.seen >= 2) { fresh.push(i); cur.notifiedAt = t; }
      else if (cur.notifiedAt && t - cur.notifiedAt >= HEALTH_REMIND_MS) { remind.push(i); cur.notifiedAt = t; }
      next[i.key] = cur;
    }
    for (const [key, prev] of Object.entries(st)) if (!next[key] && prev.notifiedAt) gone.push(prev.label || key);
    save(next); // antes de mandar: uma falha no envio não vira uma enxurrada de tentativas

    const line = (i) => `<b>${escHtml(i.label)}</b>: ${escHtml(i.value)}${i.detail ? `. ${escHtml(i.detail)}` : ''}`;
    const parts = [];
    if (fresh.length) parts.push(`⚠️ <b>Servidor RGConnect</b> precisa de atenção:\n${fresh.map(line).join('\n')}`);
    if (remind.length) parts.push(`⏰ <b>Servidor RGConnect</b>, continua há mais de um dia:\n${remind.map(line).join('\n')}`);
    if (gone.length) parts.push(`✅ <b>Servidor RGConnect</b> voltou ao normal: ${gone.map(escHtml).join(', ')}`);
    if (!parts.length) return null;
    const html = `${parts.join('\n\n')}\n\nDetalhes em Administração > Saúde do servidor.`;
    try { await alerts.send(html, { kind: 'saude_servidor' }); } catch (e) { log.error(`Aviso da saúde do servidor: ${e.message}`); }
    return html;
  }

  return { check };
}
