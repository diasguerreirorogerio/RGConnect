// Motivo do acesso: a equipe informa o porquê ao baixar o .rdp; vai para o registro e para o relatório mensal da loja.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { cleanReason, REASON_MAX } from '../src/access-reasons.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';

function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined });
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
  let agora = Date.parse('2026-12-20T15:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  const outra = (await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA })).data;
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    return s.hs._registerWithKey(r.data.authKey, nome);
  };
  const caixa = await entra('loja', 'caixa');
  const vizinho = await entra('outra', 'vizinho');
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  const tec = navegador(s.base); await tec.entrar('tec', SENHA_CONTA);
  const cli = navegador(s.base); await cli.entrar('cli', SENHA_CONTA);
  return { s, loja, outra, caixa, vizinho, tec, cli };
}

test('cleanReason: uma linha, sem controle, com limites', () => {
  assert.equal(cleanReason(undefined), '');
  assert.equal(cleanReason('   '), '');
  assert.equal(cleanReason('  erro\n na\tnota  '), 'erro na nota');
  assert.equal(cleanReason('a\u202eb\u0007c'), 'a b c');
  assert.throws(() => cleanReason('ab'), /pelo menos 3/);
  assert.throws(() => cleanReason('x'.repeat(REASON_MAX + 1)), /no máximo/);
  assert.equal(cleanReason('ç'.repeat(REASON_MAX)).length, REASON_MAX, 'conta letras, não bytes');
  assert.throws(() => cleanReason(42), /texto/);
});

test('equipe precisa informar o motivo; o motivo vai para o registro e vira sugestão', async () => {
  const { s, caixa, tec } = await cenario();
  try {
    const semMotivo = await tec('GET', `/api/admin/members/${caixa.id}/rdp`);
    assert.equal(semMotivo.status, 400);
    assert.match(semMotivo.data.error, /motivo/);
    assert.equal((await tec('GET', `/api/admin/members/${caixa.id}/rdp?motivo=%20%20`)).status, 400, 'só espaços não vale');
    assert.equal((await tec('GET', `/api/admin/members/${caixa.id}/rdp?motivo=ab`)).status, 400, 'curto demais');
    assert.equal((await s.req('GET', `/api/admin/members/${caixa.id}/rdp`)).status, 400, 'administrador também informa');

    const ok = await tec('GET', `/api/admin/members/${caixa.id}/rdp?motivo=${encodeURIComponent('Erro na emissão de NFC-e\n')}`);
    assert.equal(ok.status, 200);
    assert.match(ok.data, /^full address:s:100\./);

    const audit = (await s.req('GET', '/api/admin/audit')).data.find((x) => x.action === 'rdp_download');
    assert.equal(audit.actor, 'tec');
    assert.match(JSON.stringify(audit.detail), /Erro na emissão de NFC-e/);
    assert.match(JSON.stringify(audit.detail), /caixa/);

    const sug = (await tec('GET', '/api/admin/access-reasons')).data;
    assert.equal(sug.required, true);
    assert.equal(sug.suggestions[0], 'Erro na emissão de NFC-e', 'o último motivo usado vem primeiro');
    assert.ok(sug.suggestions.includes('Problema na impressora'), 'e as sugestões padrão depois');
    const doAdmin = (await s.req('GET', '/api/admin/access-reasons')).data.suggestions;
    assert.ok(!doAdmin.includes('Erro na emissão de NFC-e'), 'cada pessoa vê os próprios motivos');
  } finally { await s.close(); }
});

test('cliente acessa as próprias máquinas sem motivo; motivo de outra rede não é gravado', async () => {
  const { s, caixa, vizinho, cli } = await cenario();
  try {
    assert.equal((await cli('GET', '/api/admin/access-reasons')).data.required, false);
    assert.equal((await cli('GET', `/api/admin/members/${caixa.id}/rdp`)).status, 200);
    assert.equal((await cli('GET', `/api/admin/members/${vizinho.id}/rdp?motivo=bisbilhotar`)).status, 404);
    const db = openDb(s.dir);
    const rows = db.prepare('SELECT * FROM access_reasons').all();
    db.close();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].node_name, 'caixa');
    assert.equal(rows[0].network, 'loja');
    assert.equal(rows[0].reason, '');
  } finally { await s.close(); }
});

test('relatório mensal: equipe vê quem e por quê; cliente vê quando, máquina e motivo, sem o nome', async () => {
  const { s, loja, outra, caixa, vizinho, tec, cli } = await cenario();
  try {
    await tec('GET', `/api/admin/members/${caixa.id}/rdp?motivo=Atualizar%20o%20sistema`);
    await s.req('GET', `/api/admin/members/${vizinho.id}/rdp?motivo=Outra%20loja`);
    s.avancar(30 * 86400e3);   // janeiro: não entra em dezembro
    await tec('GET', `/api/admin/members/${caixa.id}/rdp?motivo=Coisa%20de%20janeiro`);

    const equipe = (await s.req('GET', `/api/admin/networks/${loja.id}/report?month=2026-12`)).data;
    assert.equal(equipe.reasons.count, 1);
    assert.deepEqual(equipe.reasons.items.map((x) => [x.name, x.reason, x.by]), [['caixa', 'Atualizar o sistema', 'tec']]);
    assert.equal(equipe.reasons.items[0].at, '2026-12-20T15:00:00Z');

    const cliente = (await cli('GET', `/api/admin/networks/${loja.id}/report?month=2026-12`)).data;
    assert.equal(cliente.reasons.count, 1);
    assert.equal(cliente.reasons.items[0].reason, 'Atualizar o sistema');
    assert.equal(cliente.reasons.items[0].by, undefined, 'cliente não vê quem acessou');
    assert.doesNotMatch(JSON.stringify(cliente), /"tec"/);

    const outraRede = (await s.req('GET', `/api/admin/networks/${outra.id}/report?month=2026-12`)).data;
    assert.deepEqual(outraRede.reasons.items.map((x) => x.reason), ['Outra loja']);
    const janeiro = (await s.req('GET', `/api/admin/networks/${loja.id}/report?month=2027-01`)).data;
    assert.deepEqual(janeiro.reasons.items.map((x) => x.reason), ['Coisa de janeiro']);
  } finally { await s.close(); }
});

test('banco antigo (sem a tabela de motivos) é migrado ao abrir', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-motivo-'));
  const antigo = openDb(dir);
  antigo.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  antigo.exec('DROP TABLE access_reasons');
  antigo.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM networks').get().n, 1);
  db.prepare("INSERT INTO access_reasons (at, actor, reason) VALUES ('2026-12-20 10:00:00', 'tec', 'teste')").run();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM access_reasons').get().n, 1);
  db.close();
});

test('tela: RDP pede o motivo antes de baixar; relatório mostra os motivos', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8');
  assert.match(html, /id="dlgReason"/);
  assert.match(html, /id="rsText"[^>]*list="rsList"/);
  assert.doesNotMatch(js, /\/rdp" download/, 'nenhum link direto para o .rdp sem motivo');
  assert.match(js, /data-rdp=/);
  assert.match(js, /\?motivo=\$\{encodeURIComponent\(motivo\)\}/);
  assert.match(fs.readFileSync(path.join(pub, 'static', 'relatorio.js'), 'utf8'), /Motivos dos acessos/);
});
