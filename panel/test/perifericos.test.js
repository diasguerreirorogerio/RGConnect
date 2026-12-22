// Periféricos do caixa: lista do app, vigiar, aviso depois de 5 minutos (uma vez), volta, lista velha não decide, modo da consulta
// de cada minuto, permissões, máquina removida e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanDevices } from '../src/peripherals.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;
const IMPRESSORA = { kind: 'impressora', key: 'impressora:Elgin i9', name: 'Elgin i9', ok: true };
const PINPAD = { kind: 'usb', key: 'usb:USB\\VID_1753&PID_C902\\5&2A', name: 'Gertec PPC930', ok: true };
const BALANCA = { kind: 'porta_com', key: 'com:COM3', name: 'COM3', ok: true };

test('cleanDevices: só tipos conhecidos, chave com o prefixo certo, sem repetir', () => {
  const r = cleanDevices([IMPRESSORA, { ...IMPRESSORA, key: 'IMPRESSORA:elgin i9' }, { kind: 'usb', key: 'com:COM1' }, { kind: 'x', key: 'x:1' },
    { kind: 'porta_com', key: 'com:' }, 'lixo', null, { kind: 'usb', key: 'usb:abc', name: '' }]);
  assert.deepEqual(r.map((d) => d.key), ['impressora:Elgin i9', 'usb:abc']);
  assert.equal(r[1].name, 'usb:abc');
  assert.equal(cleanDevices('lixo').length, 0);
});

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  s.loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA, notifyOffline: true })).data;
  const r = await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa' }, { admin: false });
  s.caixa = s.hs._registerWithKey(r.data.authKey, 'caixa');
  const r2 = await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'gerencia' }, { admin: false });
  s.gerencia = s.hs._registerWithKey(r2.data.authKey, 'gerencia');
  s.ip = (n) => n.ipAddresses.find((x) => x.includes('.'));
  s.manda = async (devices, n = s.caixa) => {
    const res = await s.req('POST', '/api/app/peripherals', { ip: s.ip(n), devices }, { admin: false });
    assert.equal(res.status, 200, JSON.stringify(res.data));
  };
  s.modo = async (n = s.caixa) => (await s.req('POST', '/api/app/wake', { ip: s.ip(n) }, { admin: false })).data.peripherals;
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [s.loja.id] });
  return s;
}

test('vigiar: some por mais de 5 minutos avisa uma vez; voltar avisa; impressora offline conta como sumida', async () => {
  const s = await cenario();
  try {
    assert.equal(await s.modo(), 0);
    let r = await s.req('GET', `/api/admin/members/${s.caixa.id}/peripherals`);
    assert.equal(r.data.reportedAt, null);
    assert.equal(await s.modo(), 2, 'abrir a lista pede ao app que mande agora');
    await s.manda([IMPRESSORA, PINPAD, BALANCA]);
    assert.equal(await s.modo(), 0, 'pedido atendido');
    r = await s.req('GET', `/api/admin/members/${s.caixa.id}/peripherals`);
    assert.equal(r.data.devices.length, 3);
    for (const d of [PINPAD, IMPRESSORA]) {
      const w = await s.req('POST', `/api/admin/members/${s.caixa.id}/peripherals/watch`, { key: d.key });
      assert.equal(w.status, 201, JSON.stringify(w.data));
    }
    assert.equal((await s.req('POST', `/api/admin/members/${s.caixa.id}/peripherals/watch`, { key: 'usb:nao-existe' })).status, 404);
    s.avancar(3 * MIN);
    assert.equal(await s.modo(), 1, 'máquina vigiada: a cada 2 minutos');
    assert.equal(await s.modo(s.gerencia), 0);

    // o pinpad some e a impressora fica offline
    await s.manda([{ ...IMPRESSORA, ok: false }, BALANCA]);
    s.avancar(4 * MIN);
    await s.manda([{ ...IMPRESSORA, ok: false }, BALANCA]);
    await s.parts.peripherals.sweep();
    assert.equal(s.avisos.length, 0, 'menos de 5 minutos');
    s.avancar(2 * MIN);
    await s.manda([{ ...IMPRESSORA, ok: false }, BALANCA]);
    await s.parts.peripherals.sweep();
    assert.equal(s.avisos.length, 1);
    assert.equal(s.avisos[0].kind, 'periferico');
    assert.match(s.avisos[0].html, /Sumiu do caixa <b>caixa<\/b> \(Loja &lt;Centro&gt;\): <b>(Gertec PPC930|Elgin i9)<\/b>.*<b>(Gertec PPC930|Elgin i9)<\/b>/);
    s.avancar(2 * MIN);
    await s.manda([{ ...IMPRESSORA, ok: false }, BALANCA]);
    await s.parts.peripherals.sweep();
    assert.equal(s.avisos.length, 1, 'avisa uma vez só');
    r = await s.req('GET', `/api/admin/members/${s.caixa.id}/peripherals`);
    assert.ok(r.data.watched.every((w) => w.missingSince && w.alerted));

    // volta o pinpad: um aviso de volta só dele
    await s.manda([{ ...IMPRESSORA, ok: false }, PINPAD, BALANCA]);
    assert.equal(s.avisos.length, 2);
    assert.match(s.avisos[1].html, /Voltou no caixa <b>caixa<\/b>.*Gertec PPC930/);
    assert.doesNotMatch(s.avisos[1].html, /Elgin/);
  } finally { s.close(); }
});

test('lista velha não decide; volta antes de 5 minutos não avisa nada; pausa silencia; parar de vigiar', async () => {
  const s = await cenario();
  try {
    await s.manda([PINPAD]);
    await s.req('POST', `/api/admin/members/${s.caixa.id}/peripherals/watch`, { key: PINPAD.key });
    await s.manda([]);
    s.avancar(2 * MIN);
    await s.manda([PINPAD]);
    s.avancar(10 * MIN);
    await s.parts.peripherals.sweep();
    assert.equal(s.avisos.length, 0, 'voltou antes de 5 minutos');

    await s.manda([]);
    s.avancar(20 * MIN);   // a máquina parou de mandar (desligou): a última lista é velha
    await s.parts.peripherals.sweep();
    assert.equal(s.avisos.length, 0, 'lista com mais de 10 minutos não avisa');

    assert.equal((await s.req('POST', `/api/admin/networks/${s.loja.id}/pause`, { hours: 2 })).status, 200);
    await s.manda([]);
    await s.parts.peripherals.sweep();
    assert.equal(s.avisos.filter((a) => a.kind === 'periferico').length, 0, 'pausada');

    const list = (await s.req('GET', `/api/admin/members/${s.caixa.id}/peripherals`)).data;
    const id = list.watched[0].id;
    assert.equal((await s.req('DELETE', `/api/admin/members/${s.caixa.id}/peripherals/watch/${id}`)).status, 200);
    assert.equal((await s.req('GET', `/api/admin/members/${s.caixa.id}/peripherals`)).data.watched.length, 0);
    assert.equal((await s.req('DELETE', `/api/admin/members/${s.caixa.id}/peripherals/watch/${id}`)).status, 404);
  } finally { s.close(); }
});

test('técnico vigia; cliente não; máquina removida apaga a lista e os vigiados', async () => {
  const s = await cenario();
  try {
    await s.manda([PINPAD]);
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
    assert.equal((await tec('POST', `/api/admin/members/${s.caixa.id}/peripherals/watch`, { key: PINPAD.key })).status, 201);
    const cli = await entra('cli');
    assert.equal((await cli('GET', `/api/admin/members/${s.caixa.id}/peripherals`)).status, 403);
    assert.equal((await cli('POST', `/api/admin/members/${s.caixa.id}/peripherals/watch`, { key: PINPAD.key })).status, 403);
    assert.equal((await s.req('DELETE', `/api/admin/members/${s.caixa.id}`)).status, 200);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS n FROM peripheral_watch').get().n, 0);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS n FROM peripheral_snapshots').get().n, 0);
  } finally { s.close(); }
});

test('migração: banco antigo ganha as tabelas de periféricos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-pf-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  const db = openDb(dir);
  for (const t of ['peripheral_snapshots', 'peripheral_watch']) assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(t), t);
});
