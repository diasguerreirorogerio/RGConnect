// Anotações da equipe por máquina: administradores e técnicos escrevem e buscam; contas cliente não veem nem escrevem.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanNote, NOTE_MAX } from '../src/notes.js';

const SENHA = 'senha-da-rede-1';

function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  f.entrar = (username, password) => f('POST', '/api/auth/login', { username, password });
  return f;
}

async function cenario() {
  const s = await startServer();
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja-centro', displayName: 'Loja Centro', password: SENHA })).data;
  const entra = async (nome) => {
    const j = (await s.req('POST', '/api/join', { network: 'loja-centro', password: SENHA, hostname: nome }, { admin: false })).data;
    return s.hs._registerWithKey(j.authKey, nome);
  };
  const caixa = await entra('caixa01');
  const servidor = await entra('servidor');
  const membros = async (b = s.req) => (await b('GET', `/api/admin/networks/${net.id}/members`)).data;
  return { s, net, caixa, servidor, membros };
}

test('cleanNote: limpa controle, linhas vazias e espaços; limita o tamanho', () => {
  assert.equal(cleanNote('  caixa 2\r\n\r\n\r\n\r\nimpressora\tfiscal  '), 'caixa 2\n\nimpressora fiscal');
  assert.equal(cleanNote('a\u202eb\u0000c'), 'a b c');
  assert.equal(cleanNote(''), '');
  assert.equal(cleanNote(null), '');
  assert.equal(cleanNote('x'.repeat(NOTE_MAX)).length, NOTE_MAX);
  assert.throws(() => cleanNote('x'.repeat(NOTE_MAX + 1)), /no máximo 500/);
  assert.throws(() => cleanNote(42), /texto/);
});

test('administrador grava, vê na lista, busca pela anotação, edita e apaga; tudo vai para a auditoria', async () => {
  const { s, caixa, servidor, membros } = await cenario();
  try {
    let r = await s.req('PUT', `/api/admin/members/${caixa.id}/note`, { note: 'Caixa 2, impressora fiscal no USB' });
    assert.equal(r.status, 200);
    assert.equal(r.data.note, 'Caixa 2, impressora fiscal no USB');
    assert.equal(r.data.noteBy, 'admin');

    const lista = await membros();
    const c = lista.find((m) => m.name === 'caixa01');
    assert.equal(c.note, 'Caixa 2, impressora fiscal no USB');
    assert.equal(c.noteBy, 'admin');
    assert.ok(c.noteAt);
    assert.equal(lista.find((m) => m.name === 'servidor').note, '');

    // busca sem acento e sem diferenciar maiúsculas, por palavras da anotação
    r = await s.req('GET', '/api/admin/machines?q=IMPRESSORA fiscal');
    assert.deepEqual(r.data.results.map((m) => m.name), ['caixa01']);
    assert.equal(r.data.results[0].note, 'Caixa 2, impressora fiscal no USB');
    r = await s.req('GET', '/api/admin/machines?q=servidor');
    assert.deepEqual(r.data.results.map((m) => m.name), ['servidor']);

    // edita e apaga
    await s.req('PUT', `/api/admin/members/${caixa.id}/note`, { note: 'Caixa terceira' });
    assert.equal((await membros()).find((m) => m.name === 'caixa01').note, 'Caixa terceira');
    assert.equal((await s.req('GET', '/api/admin/machines?q=terceira')).data.total, 1);
    r = await s.req('PUT', `/api/admin/members/${caixa.id}/note`, { note: '   ' });
    assert.equal(r.status, 200);
    assert.equal((await membros()).find((m) => m.name === 'caixa01').note, '');
    assert.equal((await s.req('GET', '/api/admin/machines?q=terceira')).data.total, 0);

    // auditoria: quem, qual máquina e o tamanho; nunca o texto
    const log = (await s.req('GET', '/api/admin/audit/search?action=member_note')).data;
    const itens = log.items || log.rows || log;
    assert.equal(itens.length, 3);
    assert.ok(itens.every((i) => !JSON.stringify(i).includes('impressora')));
    assert.ok(JSON.stringify(itens).includes('caixa01'));

    // erros
    assert.equal((await s.req('PUT', `/api/admin/members/${caixa.id}/note`, { note: 'x'.repeat(501) })).status, 400);
    assert.equal((await s.req('PUT', '/api/admin/members/9999/note', { note: 'x' })).status, 404);
    assert.equal((await s.req('PUT', `/api/admin/members/${servidor.id}/note`, { note: 'x' }, { headers: { 'X-RGConnect': '' } })).status, 403);
  } finally { s.close(); }
});

test('técnico escreve e busca; cliente não vê a anotação nem consegue gravar', async () => {
  const { s, net, caixa, membros } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao', role: 'tecnico' });
    await s.req('POST', '/api/admin/users', { username: 'cliente1', password: 'senha-do-cliente', role: 'cliente', networks: [net.id] });
    const tec = navegador(s.base);
    assert.equal((await tec.entrar('joao', 'senha-do-joao')).status, 200);
    assert.equal((await tec('PUT', `/api/admin/members/${caixa.id}/note`, { note: 'AnyDesk do gerente' })).status, 200);
    assert.equal((await membros(tec)).find((m) => m.name === 'caixa01').note, 'AnyDesk do gerente');
    assert.equal((await tec('GET', '/api/admin/machines?q=anydesk')).data.total, 1);

    const cli = navegador(s.base);
    assert.equal((await cli.entrar('cliente1', 'senha-do-cliente')).status, 200);
    const visto = await membros(cli);
    assert.equal(visto.length, 2);
    assert.ok(visto.every((m) => !('note' in m) && !('noteBy' in m)));
    assert.equal((await cli('GET', '/api/admin/machines?q=anydesk')).data.total, 0);
    const busca = (await cli('GET', '/api/admin/machines?q=caixa01')).data;
    assert.equal(busca.total, 1);
    assert.ok(!('note' in busca.results[0]));
    assert.equal((await cli('PUT', `/api/admin/members/${caixa.id}/note`, { note: 'x' })).status, 403);
    assert.equal((await membros()).find((m) => m.name === 'caixa01').note, 'AnyDesk do gerente');
  } finally { s.close(); }
});

test('remover a máquina apaga a anotação dela', async () => {
  const { s, caixa } = await cenario();
  try {
    await s.req('PUT', `/api/admin/members/${caixa.id}/note`, { note: 'vai sair' });
    assert.equal((await s.req('DELETE', `/api/admin/members/${caixa.id}`)).status, 200);
    const n = s.parts.db.prepare('SELECT COUNT(*) AS n FROM node_notes').get().n;
    assert.equal(n, 0);
  } finally { s.close(); }
});

test('migração: banco antigo, sem a tabela de anotações, ganha a tabela e mantém o resto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-notas-'));
  // banco de uma versão anterior: todas as tabelas de hoje menos a de anotações, com uma rede cadastrada
  const antigo = openDb(dir);
  antigo.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  antigo.exec('DROP TABLE node_notes');
  antigo.close();
  assert.ok(!new DatabaseSync(path.join(dir, 'rgconnect.sqlite')).prepare("SELECT name FROM sqlite_master WHERE name = 'node_notes'").get());
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT name FROM networks').get().name, 'loja');
  const cols = db.prepare('PRAGMA table_info(node_notes)').all().map((c) => c.name);
  assert.deepEqual(cols, ['node_id', 'note', 'updated_at', 'updated_by']);
  db.close();
});

test('tela: a anotação é escapada ao desenhar (lista e busca) e o diálogo avisa para não guardar senha', () => {
  const pub = (...p) => fs.readFileSync(path.join(import.meta.dirname, '..', 'public', ...p), 'utf8');
  const js = pub('static', 'admin.js');
  const html = pub('admin.html');
  const desenhos = [...js.matchAll(/machine-note[^`]*\$\{([^}]+)\}/g)].map((m) => m[1]);
  assert.ok(desenhos.length >= 2, 'a anotação aparece na lista de máquinas e na busca');
  for (const d of desenhos) assert.match(d, /^esc\(m\.note\)$/);
  assert.match(html, /id="ntText"[^>]*maxlength="500"/);
  assert.match(html, /Não guarde senhas aqui/);
  assert.match(js, /b\('staff', `data-note="\$\{esc\(m\.id\)\}"/, 'anotação só para a equipe');
});
