// Resumo semanal pelo Telegram e WhatsApp: horário, conteúdo, estado do backup e envio uma vez por semana.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { parseSchedule, lastSlot, buildSummary, readBackupStatus, createWeeklySummary, describeSchedule } from '../src/weekly-summary.js';
import { WHATSAPP_OFFLINE_KINDS } from '../src/whatsapp.js';

const SENHA = 'senha-da-rede-1';
const SEG_8H = Date.parse('2026-12-21T11:00:00Z');          // segunda, 21/12/2026, 08:00 em Brasília
const DIA = 86400e3;
const quieto = { warn() {}, error() {}, log() {} };

test('RESUMO_SEMANAL: padrão segunda 8h, "0" desliga, "dia HH:MM", valor inválido avisa e usa o padrão', () => {
  assert.deepEqual(parseSchedule(''), { dow: 1, hour: 8, minute: 0 });
  assert.deepEqual(parseSchedule(undefined), { dow: 1, hour: 8, minute: 0 });
  assert.equal(parseSchedule('0'), null);
  assert.equal(parseSchedule('desligado'), null);
  assert.deepEqual(parseSchedule('sex 17:30'), { dow: 5, hour: 17, minute: 30 });
  assert.deepEqual(parseSchedule(' SÁB 7:05 '), { dow: 6, hour: 7, minute: 5 });
  const ruim = parseSchedule('toda segunda');
  assert.match(ruim.error, /não é válido/);
  assert.equal(ruim.dow, 1);
  assert.equal(describeSchedule({ dow: 1, hour: 8, minute: 0 }), 'segunda às 08:00');
});

test('lastSlot: o horário marcado mais recente, no fuso de Brasília', () => {
  const s = { dow: 1, hour: 8, minute: 0 };
  assert.equal(lastSlot(s, SEG_8H + 30 * 60e3), SEG_8H);
  assert.equal(lastSlot(s, SEG_8H), SEG_8H);
  assert.equal(lastSlot(s, SEG_8H - 60e3), SEG_8H - 7 * DIA);           // segunda 07:59: ainda vale a da semana passada
  assert.equal(lastSlot(s, SEG_8H + 6 * DIA), SEG_8H);                  // domingo
  assert.equal(lastSlot(s, Date.parse('2026-12-22T02:30:00Z')), SEG_8H); // segunda 23:30 em Brasília, já terça em UTC
  assert.equal(lastSlot({ dow: 5, hour: 17, minute: 30 }, SEG_8H), Date.parse('2026-12-18T20:30:00Z'));
});

const maq = (x) => ({ name: 'pc', online: true, lastSeen: new Date(SEG_8H).toISOString(), health: [], lowDisks: [], appOutdated: false, ...x });

test('buildSummary: lista o que pede atenção, com limite por seção, e diz quando está tudo bem', () => {
  const nets = [{ displayName: 'Loja <Centro>', members: [
    maq({ name: 'caixa01', online: false, lastSeen: new Date(SEG_8H - 5 * DIA).toISOString() }),
    maq({ name: 'caixa02', online: false, lastSeen: new Date(SEG_8H - DIA).toISOString() }),        // só 1 dia: não entra
    maq({ name: 'servidor', lowDisks: ['C:'], appOutdated: true, appVersion: '1.6.0', appLatest: '1.7.0',
      health: [{ level: 'warn', label: 'RDP bloqueado no firewall' }, { level: 'info', label: 'RDP desligado' }] }),
  ] }];
  const backup = { local: SEG_8H - 3 * DIA, externo: 'falhou', externoEm: null };
  const { html, attention } = buildSummary({ networks: nets, nowMs: SEG_8H, backup, schedule: { dow: 1, hour: 8, minute: 0 } });
  assert.match(html, /Resumo semanal do RGConnect/);
  assert.match(html, /1 redes, 3 máquinas, 1 online agora/);
  assert.match(html, /Offline há mais de 3 dias \(1\)[\s\S]*caixa01 \(Loja &lt;Centro&gt;\): 5 dias/);
  assert.doesNotMatch(html, /caixa02/);
  assert.match(html, /Disco quase cheio \(1\)[\s\S]*servidor .*: C:/);
  assert.match(html, /Problema informado pelo app \(1\)[\s\S]*RDP bloqueado no firewall/);
  assert.doesNotMatch(html, /RDP desligado/);
  assert.match(html, /App desatualizado \(1\)<\/b>, versão atual 1\.7\.0[\s\S]*servidor .*: 1\.6\.0/);
  assert.match(html, /🔴 Último backup no VPS: .* \(há 3 dias\)/);
  assert.match(html, /🔴 Cópia externa: o último envio falhou/);
  assert.match(html, /Próximo resumo: segunda às 08:00/);
  assert.equal(attention, 6);
  assert.ok(html.length < 4000);

  const muitas = [{ displayName: 'Rede', members: Array.from({ length: 30 }, (_, i) => maq({ name: `pc${i}`, online: false, lastSeen: new Date(SEG_8H - 10 * DIA).toISOString() })) }];
  assert.match(buildSummary({ networks: muitas, nowMs: SEG_8H, backup, schedule: null }).html, /e mais 20/);

  const tudoBem = buildSummary({ networks: [{ displayName: 'Rede', members: [maq({})] }], nowMs: SEG_8H,
    backup: { local: SEG_8H - 3600e3, externo: 'ok', externoEm: SEG_8H - 3500e3 }, schedule: null });
  assert.equal(tudoBem.attention, 0);
  assert.match(tudoBem.html, /Nada pedindo atenção/);
  assert.match(tudoBem.html, /Cópia externa: enviada em/);

  const semBackup = buildSummary({ networks: [], nowMs: SEG_8H, backup: null, schedule: null });
  assert.match(semBackup.html, /ainda não tem notícia de nenhum backup/);
  assert.equal(semBackup.attention, 1);
});

test('readBackupStatus: lê o arquivo do backup.sh e ignora arquivo ausente ou estragado', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-bk-'));
  assert.equal(readBackupStatus(dir), null);
  fs.writeFileSync(path.join(dir, 'backup-status.json'), '{"local":1766300000,"externo":"ok","externoEm":1766300100}\n');
  assert.deepEqual(readBackupStatus(dir), { local: 1766300000000, externo: 'ok', externoEm: 1766300100000 });
  fs.writeFileSync(path.join(dir, 'backup-status.json'), '{"local":1766300000,"externo":"qualquer","externoEm":0}');
  assert.deepEqual(readBackupStatus(dir), { local: 1766300000000, externo: 'desligado', externoEm: null });
  fs.writeFileSync(path.join(dir, 'backup-status.json'), 'não é json');
  assert.equal(readBackupStatus(dir), null);
});

test('tick: manda uma vez por semana, no horário ou até 24 h depois; desligado não manda', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-ws-'));
  const db = openDb(dir);
  let agora = SEG_8H - 60e3;
  const enviados = [];
  const alerts = { enabled: true, sendEach: async (html, o) => { enviados.push({ html, kind: o.kind }); return { telegram: true, whatsapp: null }; } };
  const svc = { overview: async () => [{ id: 1, displayName: 'Loja' }], members: async () => [maq({ name: 'caixa01', ipv4: '100.64.0.1' })] };
  const inventory = { summaryForIp: () => ({ lowDisks: [] }) };
  const w = createWeeklySummary({ db, svc, inventory, alerts, env: {}, dataDir: dir, now: () => agora, log: quieto });

  // primeira vez que o painel sobe, numa segunda 07:59: a da semana passada já passou de 24 h, então espera
  assert.equal(await w.tick(), false);
  agora = SEG_8H + 5 * 60e3;
  assert.equal(await w.tick(), true);
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].kind, 'resumo_semanal');
  assert.match(enviados[0].html, /caixa01|1 máquinas/);
  agora += 10 * 60e3;
  assert.equal(await w.tick(), false, 'não repete na mesma semana');
  // painel fora do ar na segunda seguinte inteira: na terça, mais de 24 h depois, não manda atrasado
  agora = SEG_8H + 7 * DIA + 25 * 3600e3;
  assert.equal(await w.tick(), false);
  // na outra segunda volta a mandar, mesmo com o painel tendo reiniciado (o estado fica no banco)
  agora = SEG_8H + 14 * DIA + 3 * 3600e3;
  const depois = createWeeklySummary({ db, svc, inventory, alerts, env: {}, dataDir: dir, now: () => agora, log: quieto });
  assert.equal(await depois.tick(), true);
  assert.equal(await depois.tick(), false);
  assert.equal(enviados.length, 2);

  const desligado = createWeeklySummary({ db, svc, inventory, alerts, env: { RESUMO_SEMANAL: '0' }, dataDir: dir, now: () => SEG_8H + 21 * DIA, log: quieto });
  assert.equal(await desligado.tick(), false);
  const semCanal = createWeeklySummary({ db, svc, inventory, alerts: { enabled: false }, env: {}, dataDir: dir, now: () => SEG_8H + 21 * DIA, log: quieto });
  assert.equal(await semCanal.tick(), false);
  assert.equal(enviados.length, 2);
});

test('o resumo vai para o WhatsApp no modo padrão (só avisos de máquina)', () => {
  assert.ok(WHATSAPP_OFFLINE_KINDS.has('resumo_semanal'));
});

test('pelo painel: administrador vê e manda o resumo; técnico não; sem canal recusa; lê o backup do DATA_DIR', async () => {
  const enviados = [];
  const notifier = { enabled: true, send: async (html, o) => { enviados.push({ html, kind: o?.kind }); return true; } };
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-wsd-'));
  fs.writeFileSync(path.join(dataDir, 'backup-status.json'), JSON.stringify({ local: Math.floor(Date.now() / 1000) - 600, externo: 'ok', externoEm: Math.floor(Date.now() / 1000) - 500 }));
  const s = await startServer({}, { notifier, dataDir });
  try {
    await s.login();
    await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja Centro', password: SENHA });
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, 'caixa01', false);
    node.lastSeen = new Date(Date.now() - 6 * DIA).toISOString();

    let r = await s.req('GET', '/api/admin/weekly-summary');
    assert.equal(r.status, 200);
    assert.equal(r.data.enabled, true);
    assert.equal(r.data.schedule, 'segunda às 08:00');
    assert.match(r.data.html, /caixa01 \(Loja Centro\): 6 dias/);
    assert.match(r.data.html, /Cópia externa: enviada/);
    assert.equal(enviados.length, 0, 'ver não manda nada');

    r = await s.req('POST', '/api/admin/weekly-summary/send', {});
    assert.equal(r.status, 200);
    assert.equal(r.data.telegram, true);
    assert.equal(enviados.length, 1);
    assert.equal(enviados[0].kind, 'resumo_semanal');
    const log = (await s.req('GET', '/api/admin/audit/search?action=weekly_summary_send')).data;
    assert.equal((log.items || log.rows || log).length, 1);

    await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao', role: 'tecnico' });
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'joao', password: 'senha-do-joao' }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const tec = await fetch(`${s.base}/api/admin/weekly-summary/send`, { method: 'POST', headers: { 'X-RGConnect': '1', Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(tec.status, 403);
    assert.equal(enviados.length, 1);
  } finally { s.close(); }

  const sem = await startServer({}, { dataDir });
  try {
    await sem.login();
    assert.equal((await sem.req('POST', '/api/admin/weekly-summary/send', {})).status, 400);
    assert.equal((await sem.req('GET', '/api/admin/weekly-summary')).data.channels, false);
  } finally { sem.close(); }
});

test('migração: banco antigo, sem a tabela de estado do painel, ganha a tabela e mantém o resto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-ws-old-'));
  const antigo = openDb(dir);
  antigo.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  antigo.exec('DROP TABLE panel_state');
  antigo.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT name FROM networks').get().name, 'loja');
  assert.deepEqual(db.prepare('PRAGMA table_info(panel_state)').all().map((c) => c.name), ['key', 'value']);
  db.close();
});
