// Erros do Windows pelo log de eventos: validação do que o app manda, sem repetir, avisos (sempre, só PDV, uma vez por hora), pausa,
// resumo de 24 h, programas do PDV (só administrador) e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { parsePrograms } from '../src/windows-events.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

test('parsePrograms: limpa, tira repetidos (com e sem .exe) e recusa nome estranho', () => {
  assert.equal(parsePrograms(' NCAPDV.exe ; ncapdv\nNCAADM.exe,, '), 'NCAPDV.exe, NCAADM.exe');
  assert.throws(() => parsePrograms('C:\\pdv.exe'), /inválido/);
  assert.throws(() => parsePrograms(Array.from({ length: 21 }, (_, i) => `p${i}.exe`)), /20 programas/);
  assert.equal(parsePrograms(''), '');
});

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.agora = () => agora;
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  s.loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA, notifyOffline: true })).data;
  s.quieta = (await s.req('POST', '/api/admin/networks', { name: 'quieta', displayName: 'Quieta', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    return s.hs._registerWithKey(r.data.authKey, nome);
  };
  s.caixa = await entra('loja', 'caixa');
  s.pdv = await entra('quieta', 'pdv');
  s.ip = (n) => n.ipAddresses.find((x) => x.includes('.'));
  s.manda = async (n, events) => {
    const r = await s.req('POST', '/api/app/events', { ip: s.ip(n), events }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  };
  s.ev = (minAgo, kind, app = '', detail = '') => ({ at: new Date(agora - minAgo * MIN).toISOString(), kind, app, detail });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  return s;
}

test('grava o que vale, sem repetir; recusa tipo desconhecido, data no futuro ou velha demais', async () => {
  const s = await cenario();
  try {
    await s.manda(s.caixa, [
      s.ev(10, 'travou', 'Excel.exe', 'módulo x, código c0000005'),
      s.ev(10, 'travou', 'Excel.exe', 'módulo x, código c0000005'),
      s.ev(5, 'desligou', 'ignorado.exe', 'o Windows reiniciou'),
      { at: new Date(s.agora() + 3600e3).toISOString(), kind: 'travou', app: 'futuro.exe' },
      { at: new Date(s.agora() - 9 * 86400e3).toISOString(), kind: 'travou', app: 'velho.exe' },
      { at: 'lixo', kind: 'travou', app: 'x' },
      s.ev(1, 'virus', 'x.exe'),
      'lixo', null,
    ]);
    await s.manda(s.caixa, [s.ev(10, 'travou', 'Excel.exe', 'módulo x, código c0000005')]);   // o app leu de novo o mesmo período
    const list = (await s.req('GET', `/api/admin/members/${s.caixa.id}/events`)).data;
    assert.deepEqual(list.map((e) => [e.kind, e.app]), [['desligou', ''], ['travou', 'Excel.exe']], 'app só nos tipos de programa');
    assert.equal(list[1].label, 'programa travou');
    // IP desconhecido: responde igual e não grava
    const r = await s.req('POST', '/api/app/events', { ip: '100.64.9.9', events: [s.ev(1, 'disco')] }, { admin: false });
    assert.equal(r.status, 200);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS n FROM windows_events').get().n, 2);
  } finally { s.close(); }
});

test('avisos: desligamento, tela azul e disco sempre; programa só se for do PDV; uma vez por hora; rede sem Avisar não avisa', async () => {
  const s = await cenario();
  try {
    await s.manda(s.caixa, [s.ev(3, 'travou', 'Excel.exe')]);
    assert.equal(s.avisos.length, 0, 'programa qualquer não avisa');
    let r = await s.req('PUT', `/api/admin/networks/${s.loja.id}/pdv-programs`, { programs: 'NCAPDV.exe' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    await s.manda(s.caixa, [s.ev(2, 'travou', 'ncapdv.EXE', 'código c0000005'), s.ev(2, 'tela_azul', '', 'código 0xd1')]);
    assert.equal(s.avisos.length, 1);
    assert.equal(s.avisos[0].kind, 'erro_windows');
    assert.match(s.avisos[0].html, /caixa<\/b> \(Loja &lt;Centro&gt;\): programa travou: <b>ncapdv\.EXE<\/b> \(código c0000005\); tela azul \(código 0xd1\)/);
    s.avancar(10 * MIN);
    await s.manda(s.caixa, [s.ev(1, 'travou', 'NCAPDV.exe')]);
    assert.equal(s.avisos.length, 1, 'o mesmo problema não avisa de novo em menos de 1 hora');
    s.avancar(61 * MIN);
    await s.manda(s.caixa, [s.ev(1, 'travou', 'NCAPDV.exe')]);
    assert.equal(s.avisos.length, 2);
    await s.manda(s.pdv, [s.ev(1, 'desligou')]);
    assert.equal(s.avisos.length, 2, 'rede sem Avisar');
    // pausa
    assert.equal((await s.req('POST', `/api/admin/networks/${s.loja.id}/pause`, { hours: 2 })).status, 200);
    const antes = s.avisos.length;
    await s.manda(s.caixa, [s.ev(1, 'disco', '', 'setor defeituoso')]);
    assert.equal(s.avisos.filter((a) => a.kind === 'erro_windows').length, antes - 1, 'pausada: não avisa');

    // resumo de 24 h para o selo
    const sum = (await s.req('GET', `/api/admin/networks/${s.loja.id}/events-summary`)).data;
    assert.equal(sum[s.caixa.id].count, 6);
    assert.equal(sum[s.caixa.id].pdv, 3);
    assert.equal(sum[s.caixa.id].serious, 2);
  } finally { s.close(); }
});

test('programas do PDV: técnico vê, só administrador muda; cliente não vê os erros', async () => {
  const s = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [s.loja.id] });
    const entra = async (u) => {
      let cookie = '';
      const f = async (method, url, body) => {
        const res = await fetch(s.base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
        const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
        return { status: res.status, data: await res.json().catch(() => null) };
      };
      await f('POST', '/api/auth/login', { username: u, password: SENHA_CONTA });
      return f;
    };
    const tec = await entra('tec');
    assert.equal((await tec('GET', `/api/admin/networks/${s.loja.id}/pdv-programs`)).status, 200);
    assert.equal((await tec('PUT', `/api/admin/networks/${s.loja.id}/pdv-programs`, { programs: 'x.exe' })).status, 403);
    assert.equal((await tec('GET', `/api/admin/members/${s.caixa.id}/events`)).status, 200);
    const cli = await entra('cli');
    assert.equal((await cli('GET', `/api/admin/members/${s.caixa.id}/events`)).status, 403);
    assert.equal((await s.req('PUT', `/api/admin/networks/${s.loja.id}/pdv-programs`, { programs: 'C:\\x.exe' })).status, 400);
    assert.equal((await s.req('PUT', '/api/admin/networks/999/pdv-programs', { programs: 'x.exe' })).status, 404);
  } finally { s.close(); }
});

test('migração: banco antigo ganha a tabela e a coluna dos programas do PDV', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-ev-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('velha', 'Velha', 'x')");
  old.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT pdv_programs FROM networks').get().pdv_programs, '');
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'windows_events'").get());
});
