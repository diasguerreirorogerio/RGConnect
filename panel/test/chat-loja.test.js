// Chat com a loja: a loja escreve, a equipe responde, o app busca a conversa, aviso só no começo, permissões e migração.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

async function cenario() {
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.avisos = [];
  s.parts.alerts.send = async (html, o) => { s.avisos.push({ html, kind: o?.kind }); return true; };
  Object.defineProperty(s.parts.alerts, 'enabled', { value: true, configurable: true });
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA })).data;
  await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA });
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    return s.hs._registerWithKey(r.data.authKey, nome);
  };
  s.caixa = await entra('loja', 'caixa');
  s.vizinho = await entra('outra', 'vizinho');
  s.ip = (n) => n.ipAddresses.find((x) => x.includes('.'));
  s.app = async (url, body) => s.req('POST', url, body, { admin: false });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  return s;
}

test('conversa nos dois sentidos: loja escreve, equipe responde, app busca e a consulta de cada minuto avisa a resposta', async () => {
  const s = await cenario();
  try {
    let r = await s.app('/api/app/chat', { ip: s.ip(s.caixa), text: '  A impressora\u0007 não imprime  ', user: 'LOJA\\caixa' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.message.text, 'A impressora não imprime');
    assert.equal(s.avisos.length, 1);
    assert.equal(s.avisos[0].kind, 'conversa');
    assert.match(s.avisos[0].html, /caixa.*Loja &lt;Centro&gt;/);

    // segunda linha logo depois: sem novo aviso; rápido demais: espera
    assert.equal((await s.app('/api/app/chat', { ip: s.ip(s.caixa), text: 'de novo' })).status, 429);
    s.avancar(2000);
    assert.equal((await s.app('/api/app/chat', { ip: s.ip(s.caixa), text: 'já desliguei e liguei' })).status, 200);
    assert.equal(s.avisos.length, 1, 'aviso só no começo da conversa');

    let lista = (await s.req('GET', '/api/admin/chats')).data;
    assert.equal(lista.unread, 1);
    assert.equal(lista.conversations[0].unread, 2);
    let hist = (await s.req('GET', `/api/admin/members/${s.caixa.id}/chat?read=1`)).data;
    assert.deepEqual(hist.map((m) => [m.from, m.text]), [['loja', 'A impressora não imprime'], ['loja', 'já desliguei e liguei']]);
    assert.equal(hist[0].author, 'LOJA\\caixa');
    assert.equal((await s.req('GET', '/api/admin/chats')).data.unread, 0, 'abrir marca como lido');

    assert.equal((await s.app('/api/app/wake', { ip: s.ip(s.caixa) })).data.chat, 0);
    r = await s.req('POST', `/api/admin/members/${s.caixa.id}/chat`, { text: 'Vou olhar agora pela tela' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await s.app('/api/app/wake', { ip: s.ip(s.caixa) })).data.chat, 1);
    assert.equal((await s.app('/api/app/wake', { ip: s.ip(s.vizinho) })).data.chat, 0, 'outra máquina não');

    // janela aberta: busca tudo (after=0) e depois só o novo
    r = await s.app('/api/app/chat/poll', { ip: s.ip(s.caixa), after: 0 });
    assert.deepEqual(r.data.messages.map((m) => [m.from, m.author, m.text]), [['loja', '', 'A impressora não imprime'], ['loja', '', 'já desliguei e liguei'], ['suporte', 'admin', 'Vou olhar agora pela tela']]);
    const last = r.data.messages.at(-1).id;
    assert.equal((await s.app('/api/app/wake', { ip: s.ip(s.caixa) })).data.chat, 0, 'entregue');
    assert.equal((await s.app('/api/app/chat/poll', { ip: s.ip(s.caixa), after: last })).data.messages.length, 0);
    hist = (await s.req('GET', `/api/admin/members/${s.caixa.id}/chat`)).data;
    assert.ok(hist.at(-1).deliveredAt);

    // outra máquina não vê a conversa; IP desconhecido grava nada e responde igual
    assert.equal((await s.app('/api/app/chat/poll', { ip: s.ip(s.vizinho), after: 0 })).data.messages.length, 0);
    r = await s.app('/api/app/chat', { ip: '100.64.99.99', text: 'oi' });
    assert.equal(r.status, 200);
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS n FROM chat_messages').get().n, 3);
    assert.equal((await s.app('/api/app/chat', { ip: s.ip(s.caixa), text: '   ' })).status, 400);

    // 15 minutos sem conversa: avisa de novo
    s.avancar(16 * MIN);
    await s.app('/api/app/chat', { ip: s.ip(s.caixa), text: 'voltou a travar' });
    assert.equal(s.avisos.length, 2);
  } finally { s.close(); }
});

test('técnico conversa; cliente não vê nem escreve; texto longo é cortado no limite', async () => {
  const s = await cenario();
  try {
    let cookie = '';
    const f = async (method, url, body) => {
      const res = await fetch(s.base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
      const set = res.headers.get('set-cookie'); if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    await f('POST', '/api/auth/login', { username: 'tec', password: SENHA_CONTA });
    const r = await f('POST', `/api/admin/members/${s.caixa.id}/chat`, { text: 'x'.repeat(800) });
    assert.equal(r.status, 201);
    assert.equal(r.data.text.length, 500);
    assert.equal(r.data.author, 'tec');
    cookie = '';
    await f('POST', '/api/auth/login', { username: 'cli', password: SENHA_CONTA });
    assert.equal((await f('GET', `/api/admin/members/${s.caixa.id}/chat`)).status, 403);
    assert.equal((await f('POST', `/api/admin/members/${s.caixa.id}/chat`, { text: 'oi' })).status, 403);
    assert.equal((await f('GET', '/api/admin/chats')).status, 403);
  } finally { s.close(); }
});

test('migração: banco antigo ganha a tabela do chat', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-chat-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec("CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0, max_members INTEGER NOT NULL DEFAULT 50, accepting INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))");
  old.close();
  assert.ok(openDb(dir).prepare("SELECT name FROM sqlite_master WHERE name = 'chat_messages'").get());
});
