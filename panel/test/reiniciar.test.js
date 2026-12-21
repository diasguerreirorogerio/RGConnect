// Reiniciar pelo painel: agora ou marcado (até 7 dias), aviso de 5 minutos na loja, adiar uma vez, registro e avisos.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

async function cenario() {
  let agora = Date.parse('2026-12-20T15:00:00Z');
  const enviados = [];
  const notifier = { enabled: true, send: async (html, o) => { enviados.push({ html, kind: o?.kind }); return true; } };
  const s = await startServer({}, { now: () => agora, notifier });
  s.avancar = (ms) => { agora += ms; };
  s.agora = () => agora;
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  const entra = async (nome) => {
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('caixa01');
  const outra = await entra('caixa02');
  const consulta = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data.reboot;
  const conta = (ip, id, event) => s.req('POST', '/api/app/reboot', { ip, id, event }, { admin: false });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  const entrar = async (u) => {
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return async (m, url, body) => {
      const r = await fetch(s.base + url, { method: m, headers: { Cookie: cookie, 'X-RGConnect': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, data: await r.json() };
    };
  };
  return { s, loja, caixa, outra, consulta, conta, enviados, tec: await entrar('tec'), cli: await entrar('cli') };
}

test('reiniciar agora: técnico pede, só a máquina certa recebe uma vez, adia uma vez, depois reinicia', async () => {
  const { s, loja, caixa, outra, consulta, conta, enviados, tec } = await cenario();
  try {
    const r = await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, {});
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.status, 'pendente');
    assert.match(enviados.at(-1).html, /<b>tec<\/b> pediu para reiniciar <b>caixa01<\/b> \(Loja\) agora/);
    assert.equal(await consulta(outra.ip), null, 'outra máquina não recebe');
    const o = await consulta(caixa.ip);
    assert.deepEqual(o, { id: r.data.id, by: 'tec', seconds: 300, canPostpone: true });
    assert.equal(await consulta(caixa.ip), null, 'entrega uma vez');

    // lista de membros mostra o pedido
    const ms = (await s.req('GET', `/api/admin/networks/${loja.id}/members`)).data;
    assert.ok(ms.find((m) => m.name === 'caixa01').reboot.deliveredAt);

    // adiar: volta em 15 minutos, sem o "adiar"
    await conta(outra.ip, r.data.id, 'adiado');
    assert.notEqual(enviados.at(-1).html.includes('adiou'), true, 'outra máquina não adia o pedido dos outros');
    await conta(caixa.ip, r.data.id, 'adiado');
    assert.match(enviados.at(-1).html, /adiou o reinício de <b>caixa01<\/b> por 15 minutos/);
    assert.equal(await consulta(caixa.ip), null);
    s.avancar(15 * MIN);
    const de2 = await consulta(caixa.ip);
    assert.equal(de2.canPostpone, false);
    await conta(caixa.ip, r.data.id, 'adiado');
    assert.equal(await consulta(caixa.ip), null, 'não adia de novo');
    await conta(caixa.ip, r.data.id, 'reiniciando');
    assert.match(enviados.at(-1).html, /<b>caixa01<\/b> está reiniciando agora/);
    const db = openDb(s.dir);
    const row = db.prepare('SELECT * FROM reboot_requests WHERE id = ?').get(r.data.id);
    db.close();
    assert.equal(row.status, 'reiniciando');
    assert.ok(row.rebooting_at);
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'reboot_request' && x.actor === 'tec'));
  } finally { await s.close(); }
});

test('marcado: entrega só na hora; até 7 dias; horário passado recusado; cancelar', async () => {
  const { s, caixa, consulta, tec } = await cenario();
  try {
    const em = (ms) => new Date(s.agora() + ms).toISOString();
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, { at: em(8 * 86400e3) })).status, 400);
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, { at: em(-10 * MIN) })).status, 400);
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, { at: 'amanhã' })).status, 400);
    const r = await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, { at: em(2 * 3600e3) });
    assert.equal(r.status, 201);
    assert.equal(await consulta(caixa.ip), null, 'antes da hora');
    s.avancar(2 * 3600e3);
    assert.equal((await consulta(caixa.ip)).id, r.data.id);
    // um novo pedido substitui o aberto
    const r2 = await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, { at: em(3600e3) });
    const c = await tec('DELETE', `/api/admin/reboots/${r2.data.id}`);
    assert.equal(c.status, 200);
    assert.equal((await tec('DELETE', `/api/admin/reboots/${r2.data.id}`)).status, 404);
    s.avancar(2 * 3600e3);
    assert.equal(await consulta(caixa.ip), null, 'cancelado não chega');
  } finally { await s.close(); }
});

test('máquina desligada: o pedido espera até 1 hora depois do horário e vence', async () => {
  const { s, caixa, consulta, enviados, tec } = await cenario();
  try {
    caixa.node.online = false;
    await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, {});
    assert.equal(await consulta(caixa.ip), null, 'offline não recebe');
    s.avancar(30 * MIN);
    caixa.node.online = true;
    assert.ok(await consulta(caixa.ip), 'ligou dentro de 1 hora: recebe');
    caixa.node.online = false;
    await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, {});
    s.avancar(61 * MIN);
    const vencidos = s.parts.reboots.sweep();
    assert.equal(vencidos.length, 1);
    assert.match(enviados.at(-1).html, /venceu: a máquina não estava ligada/);
    caixa.node.online = true;
    assert.equal(await consulta(caixa.ip), null);
  } finally { await s.close(); }
});

test('cliente não reinicia nem vê os pedidos', async () => {
  const { s, loja, caixa, tec, cli } = await cenario();
  try {
    assert.equal((await cli('POST', `/api/admin/members/${caixa.node.id}/reboot`, {})).status, 403);
    const r = await tec('POST', `/api/admin/members/${caixa.node.id}/reboot`, {});
    assert.equal((await cli('DELETE', `/api/admin/reboots/${r.data.id}`)).status, 403);
    const ms = (await cli('GET', `/api/admin/networks/${loja.id}/members`)).data;
    assert.equal(ms.find((m) => m.name === 'caixa01').reboot, undefined);
    assert.equal((await tec('POST', '/api/admin/members/999/reboot', {})).status, 404);
  } finally { await s.close(); }
});

test('banco antigo ganha a tabela de reinícios', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-rb-'));
  const a = openDb(dir);
  a.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  a.exec('DROP TABLE reboot_requests');
  a.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reboot_requests').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM networks').get().n, 1);
  db.close();
});

test('tela: botão Reiniciar e o diálogo', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  assert.match(fs.readFileSync(path.join(pub, 'admin.html'), 'utf8'), /id="dlgReboot"/);
  const js = fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8');
  assert.match(js, /data-reboot=/);
  assert.match(js, /data-reboot-cancel=/);
});
