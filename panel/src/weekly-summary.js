// Resumo semanal pelo Telegram e WhatsApp: uma mensagem por semana (padrão: segunda às 8h, horário de Brasília) com o que
// pede atenção em todas as redes: máquinas offline há dias, discos quase cheios, apps desatualizados, problemas que o app
// informou e quando foi o último backup.
//
// RESUMO_SEMANAL no .env: vazio = segunda 08:00; "0" = desligado; ou "dia HH:MM" (dom, seg, ter, qua, qui, sex, sab).
// O que vem do app (disco, versão, problemas) é autodeclarado: o resumo é pista para o suporte, nunca decide acesso.

import fs from 'node:fs';
import path from 'node:path';
import { escHtml } from './notifier.js';

export const FUSO = 'America/Sao_Paulo';
export const DIAS = { dom: 0, seg: 1, ter: 2, qua: 3, qui: 4, sex: 5, sab: 6 };
const NOMES_DIA = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
export const OFFLINE_DAYS = 3;          // offline há mais que isso entra no resumo
export const BACKUP_OLD_DAYS = 2;       // backup mais velho que isso vira alerta
export const LATE_MS = 24 * 3600e3;     // painel fora do ar na hora marcada: manda até 24 h depois, senão espera a próxima
const MAX_ITENS = 10;                   // por seção (o Telegram aceita no máximo 4096 caracteres)

/** Lê RESUMO_SEMANAL. Devolve { dow, hour, minute }, null (desligado) ou { error } (valor inválido; usa o padrão). */
export function parseSchedule(value) {
  const v = String(value ?? '').trim().toLowerCase();
  const padrao = { dow: 1, hour: 8, minute: 0 };
  if (!v) return padrao;
  if (['0', 'nao', 'não', 'desligado', 'off'].includes(v)) return null;
  const m = /^(dom|seg|ter|qua|qui|sex|sab|sáb)\s+([01]?\d|2[0-3]):([0-5]\d)$/.exec(v);
  if (!m) return { ...padrao, error: `RESUMO_SEMANAL="${value}" não é válido (use, por exemplo, "seg 08:00" ou "0"). Usando segunda às 08:00.` };
  return { dow: DIAS[m[1].replace('á', 'a')], hour: Number(m[2]), minute: Number(m[3]) };
}

/** Partes de data e hora no fuso de Brasília. */
function localParts(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), dow };
}

/** Converte uma data e hora de Brasília em instante (ms). */
function fromLocal(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = localParts(guess);
  const offset = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi) - guess;
  return guess - offset;
}

/** O horário marcado mais recente que já passou (ms). */
export function lastSlot(schedule, nowMs) {
  const p = localParts(nowMs);
  const back = (p.dow - schedule.dow + 7) % 7;
  let slot = fromLocal(p.y, p.mo, p.d - back, schedule.hour, schedule.minute);
  if (slot > nowMs) slot = fromLocal(p.y, p.mo, p.d - back - 7, schedule.hour, schedule.minute);
  return slot;
}

export function describeSchedule(s) {
  return s ? `${NOMES_DIA[s.dow]} às ${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}` : 'desligado';
}

const fmtData = (ms) => new Intl.DateTimeFormat('pt-BR', { timeZone: FUSO, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  .format(new Date(ms)).replace(',', '');
const dias = (n) => (n === 1 ? '1 dia' : `${n} dias`);

/**
 * Estado do backup gravado pelo scripts/backup.sh em DATA_DIR/backup-status.json (o painel não enxerga o cron do VPS).
 * { local: epoch, externo: "ok" | "falhou" | "desligado", externoEm: epoch | null }
 */
export function readBackupStatus(dataDir) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dataDir, 'backup-status.json'), 'utf8'));
    const local = Number(j.local);
    if (!Number.isFinite(local) || local <= 0) return null;
    const externo = ['ok', 'falhou', 'desligado'].includes(j.externo) ? j.externo : 'desligado';
    const externoEm = Number(j.externoEm) > 0 ? Number(j.externoEm) * 1000 : null;
    return { local: local * 1000, externo, externoEm };
  } catch { return null; }
}

function lista(itens, fmt) {
  const shown = itens.slice(0, MAX_ITENS).map(fmt);
  if (itens.length > MAX_ITENS) shown.push(`e mais ${itens.length - MAX_ITENS}`);
  return shown.map((l) => `• ${l}`).join('\n');
}

/** Monta o resumo a partir das redes e máquinas. Devolve { html, attention } (attention = quantos itens pedem atenção). */
export function buildSummary({ networks, nowMs, backup, schedule }) {
  const all = networks.flatMap((n) => n.members.map((m) => ({ ...m, net: n.displayName })));
  const online = all.filter((m) => m.online).length;
  const offline = all.filter((m) => !m.online && m.lastSeen && nowMs - Date.parse(m.lastSeen) > OFFLINE_DAYS * 86400e3)
    .map((m) => ({ ...m, days: Math.floor((nowMs - Date.parse(m.lastSeen)) / 86400e3) }))
    .sort((a, b) => b.days - a.days);
  const disks = all.filter((m) => m.lowDisks?.length);
  const outdated = all.filter((m) => m.appOutdated);
  const sick = all.filter((m) => (m.health || []).some((h) => h.level !== 'info'));
  const latest = outdated[0]?.appLatest;

  const out = [`📋 <b>Resumo semanal do RGConnect</b> (${escHtml(fmtData(nowMs))})`,
    `${networks.length} redes, ${all.length} máquinas, ${online} online agora.`];
  let attention = 0;

  if (offline.length) {
    attention += offline.length;
    out.push('', `🔴 <b>Offline há mais de ${OFFLINE_DAYS} dias (${offline.length})</b>`,
      lista(offline, (m) => `${escHtml(m.name)} (${escHtml(m.net)}): ${dias(m.days)}`));
  }
  if (disks.length) {
    attention += disks.length;
    out.push('', `💾 <b>Disco quase cheio (${disks.length})</b>`,
      lista(disks, (m) => `${escHtml(m.name)} (${escHtml(m.net)}): ${escHtml(m.lowDisks.join(', '))}`));
  }
  if (sick.length) {
    attention += sick.length;
    out.push('', `⚠️ <b>Problema informado pelo app (${sick.length})</b>`,
      lista(sick, (m) => `${escHtml(m.name)} (${escHtml(m.net)}): ${escHtml(m.health.filter((h) => h.level !== 'info').map((h) => h.label).join(', '))}`));
  }
  if (outdated.length) {
    attention += outdated.length;
    out.push('', `⬆️ <b>App desatualizado (${outdated.length})</b>${latest ? `, versão atual ${escHtml(latest)}` : ''}`,
      lista(outdated, (m) => `${escHtml(m.name)} (${escHtml(m.net)}): ${escHtml(m.appVersion)}`));
  }

  out.push('', '🗄️ <b>Backup</b>');
  if (!backup) {
    attention += 1;
    out.push('O painel ainda não tem notícia de nenhum backup. Confira o agendamento com scripts/diagnostico.sh no VPS.');
  } else {
    const idade = Math.floor((nowMs - backup.local) / 86400e3);
    const velho = nowMs - backup.local > BACKUP_OLD_DAYS * 86400e3;
    if (velho) attention += 1;
    out.push(`${velho ? '🔴 ' : ''}Último backup no VPS: ${escHtml(fmtData(backup.local))}${idade >= 1 ? ` (há ${dias(idade)})` : ''}.`);
    if (backup.externo === 'ok') out.push(`Cópia externa: enviada${backup.externoEm ? ` em ${escHtml(fmtData(backup.externoEm))}` : ''}.`);
    else if (backup.externo === 'falhou') { attention += 1; out.push('🔴 Cópia externa: o último envio falhou.'); }
    else out.push('Cópia externa: não configurada.');
  }

  if (!attention) out.push('', '✅ Nada pedindo atenção nesta semana.');
  out.push('', `<i>Disco, versão e problemas vêm do próprio app. Próximo resumo: ${escHtml(describeSchedule(schedule))}.</i>`);
  return { html: out.join('\n'), attention };
}

export function createWeeklySummary({ db, svc, inventory, alerts, env = process.env, dataDir, now = () => Date.now(), log = console }) {
  const parsed = parseSchedule(env.RESUMO_SEMANAL);
  if (parsed?.error) log.warn(parsed.error);
  const schedule = parsed ? { dow: parsed.dow, hour: parsed.hour, minute: parsed.minute } : null;
  const getState = (k) => db.prepare('SELECT value FROM panel_state WHERE key = ?').get(k)?.value ?? null;
  const setState = (k, v) => db.prepare('INSERT INTO panel_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

  async function build() {
    const nets = await svc.overview();
    const networks = [];
    for (const n of nets) {
      const members = (await svc.members(n.id)).map((m) => ({ ...m, lowDisks: inventory.summaryForIp(m.ipv4)?.lowDisks || [] }));
      networks.push({ id: n.id, displayName: n.displayName, members });
    }
    return buildSummary({ networks, nowMs: now(), backup: readBackupStatus(dataDir), schedule });
  }

  /** Manda agora (botão do painel ou horário marcado). Devolve o resultado por canal. */
  async function sendNow() {
    const s = await build();
    const r = alerts.sendEach ? await alerts.sendEach(s.html, { kind: 'resumo_semanal' }) : { telegram: await alerts.send(s.html, { kind: 'resumo_semanal' }) };
    return { ...s, sent: r };
  }

  /** Chamado de tempos em tempos: manda se passou do horário marcado e o resumo desta semana ainda não saiu. */
  async function tick() {
    if (!schedule || !alerts?.enabled) return false;
    const t = now();
    const slot = lastSlot(schedule, t);
    if (t - slot > LATE_MS) return false;
    const last = Number(getState('resumo_semanal_slot') || 0);
    if (last >= slot) return false;
    setState('resumo_semanal_slot', slot);             // antes de mandar: uma falha não vira uma enxurrada de tentativas
    try { await sendNow(); } catch (e) { log.error(`Resumo semanal: ${e.message}`); }
    return true;
  }

  return { schedule, describe: () => describeSchedule(schedule), build, sendNow, tick };
}
