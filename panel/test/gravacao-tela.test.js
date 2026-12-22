// Gravação das sessões da tela pelo navegador: parâmetros do guacd, registro, só administrador assiste, prazo de 7 dias e o tocador.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openGuacData } from '../src/remote-desktop.js';
import { recordingConfig } from '../src/recordings.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const CHAVE = '00112233445566778899aabbccddeeff';
const MOTIVO = { motivo: 'conferir o caixa' };
const DAY = 86400e3;
const root = path.join(import.meta.dirname, '..', '..');

test('recordingConfig: ligada por padrão, 0 desliga, prazo de 1 a 30 dias (padrão 7)', () => {
  assert.deepEqual(recordingConfig({}, '/d'), { enabled: true, dir: path.join('/d', 'gravacoes'), days: 7 });
  assert.equal(recordingConfig({ GUACAMOLE_GRAVAR: '0' }, '/d').enabled, false);
  assert.equal(recordingConfig({ GUACAMOLE_GRAVACOES_DIAS: '15' }).days, 15);
  assert.equal(recordingConfig({ GUACAMOLE_GRAVACOES_DIAS: '90' }).days, 7);
  assert.equal(recordingConfig({ GUACAMOLE_GRAVACOES_DIAS: 'x' }).days, 7);
});

async function cenario(env = {}) {
  let agora = Date.parse('2026-12-20T19:00:00Z');
  const s = await startServer({ GUACAMOLE_JSON_KEY: CHAVE, ...env }, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  s.agora = () => agora;
  await s.login();
  await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA });
  const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
  s.node = s.hs._registerWithKey(j.authKey, 'caixa01');
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  s.gdir = path.join(s.dir, 'gravacoes');
  // pacote que o Guacamole recebe, a partir do link de uso único
  s.abrir = async () => {
    const r = await s.req('POST', `/api/admin/members/${s.node.id}/remote`, MOTIVO);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const ida = await fetch(s.base + r.data.url, { redirect: 'manual', headers: { Cookie: s.cookie() } });
    const data = new URL(ida.headers.get('location')).searchParams.get('data');
    const p = openGuacData(data, Buffer.from(CHAVE, 'hex')).data;
    return { res: r.data, params: Object.values(p.connections)[0].parameters };
  };
  return s;
}

test('com a tela configurada, cada conexão leva os parâmetros de gravação (sem teclas) e fica registrada', async () => {
  const s = await cenario();
  try {
    assert.ok(fs.statSync(s.gdir).isDirectory(), 'o painel cria a pasta das gravações');
    const st = (await s.req('GET', '/api/admin/remote-desktop')).data;
    assert.equal(st.recording, true);
    assert.equal(st.recordingDays, 7);
    const { res, params } = await s.abrir();
    assert.equal(res.recorded, true);
    assert.equal(params['recording-path'], '/recordings');
    assert.match(params['recording-name'], /^rgc-\d{13}-[0-9a-f]{12}$/);
    assert.equal(params['recording-include-keys'], 'false');
    assert.equal(params['create-recording-path'], 'true');
    const list = (await s.req('GET', '/api/admin/recordings')).data;
    assert.equal(list.rows.length, 1);
    assert.equal(list.rows[0].name, 'caixa01');
    assert.equal(list.rows[0].actor, 'admin');
    assert.equal(list.rows[0].reason, 'conferir o caixa');
    assert.equal(list.rows[0].available, false, 'sem arquivo ainda');
    const audit = (await s.req('GET', '/api/admin/audit')).data.find((x) => x.action === 'remote_open');
    assert.match(audit.detail, /"gravacao":1/);
  } finally { s.close(); }
});

test('GUACAMOLE_GRAVAR=0 desliga: sem parâmetros e sem registro', async () => {
  const s = await cenario({ GUACAMOLE_GRAVAR: '0' });
  try {
    const { res, params } = await s.abrir();
    assert.equal(res.recorded, false);
    assert.equal(params['recording-path'], undefined);
    assert.equal((await s.req('GET', '/api/admin/recordings')).data.rows.length, 0);
    assert.equal((await s.req('GET', '/api/admin/remote-desktop')).data.recording, false);
  } finally { s.close(); }
});

test('só administrador vê a lista e assiste; assistir vai para o registro; arquivo que não existe dá 404', async () => {
  const s = await cenario();
  try {
    const { params } = await s.abrir();
    const conteudo = '4.sync,13.1734721200000;';
    fs.writeFileSync(path.join(s.gdir, params['recording-name']), conteudo);
    const list = (await s.req('GET', '/api/admin/recordings')).data;
    assert.equal(list.rows[0].available, true);
    assert.equal(list.rows[0].bytes, conteudo.length);
    const res = await fetch(`${s.base}/api/admin/recordings/${list.rows[0].id}/file`, { headers: { Cookie: s.cookie() } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), conteudo);
    const audit = (await s.req('GET', '/api/admin/audit')).data.filter((x) => x.action === 'recording_view');
    assert.equal(audit.length, 1);
    assert.match(audit[0].detail, /caixa01/);

    // técnico: nem a lista nem o arquivo
    const login = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'tec', password: SENHA_CONTA }) });
    const ck = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${s.base}/api/admin/recordings`, { headers: { Cookie: ck } })).status, 403);
    assert.equal((await fetch(`${s.base}/api/admin/recordings/${list.rows[0].id}/file`, { headers: { Cookie: ck } })).status, 403);

    assert.equal((await s.req('GET', '/api/admin/recordings/999/file')).status, 404);
    assert.equal((await s.req('GET', '/api/admin/recordings/..%2F..%2Fetc/file')).status, 404);
  } finally { s.close(); }
});

test('prazo: apaga depois de 7 dias da última escrita, inclusive arquivo sem registro com o mesmo formato de nome; não toca em outros', async () => {
  const s = await cenario();
  try {
    const a = await s.abrir();
    const fa = path.join(s.gdir, a.params['recording-name']);
    fs.writeFileSync(fa, 'x');
    s.avancar(3 * DAY);
    const b = await s.abrir();
    const fb = path.join(s.gdir, b.params['recording-name']);
    fs.writeFileSync(fb, 'y');
    const orfao = path.join(s.gdir, `rgc-${s.agora() - 30 * DAY}-${crypto.randomBytes(6).toString('hex')}`);
    const outro = path.join(s.gdir, 'nao-mexer.txt');
    fs.writeFileSync(orfao, 'z');
    fs.writeFileSync(outro, 'w');
    const mtime = (f, ms) => fs.utimesSync(f, ms / 1000, ms / 1000);
    mtime(fa, Date.parse('2026-12-20T19:30:00Z'));
    mtime(fb, Date.parse('2026-12-23T19:30:00Z'));
    mtime(orfao, s.agora() - 30 * DAY);
    mtime(outro, s.agora() - 30 * DAY);

    s.avancar(5 * DAY);   // a: 8 dias; b: 5 dias
    assert.equal(s.parts.recordings.sweep(), 2);
    assert.ok(!fs.existsSync(fa));
    assert.ok(fs.existsSync(fb));
    assert.ok(!fs.existsSync(orfao));
    assert.ok(fs.existsSync(outro));
    const rows = (await s.req('GET', '/api/admin/recordings')).data.rows;
    assert.ok(rows.find((r) => r.id === 1).deletedAt);
    assert.equal(rows.find((r) => r.id === 2).available, true);
    assert.equal((await s.req('GET', '/api/admin/recordings/1/file')).status, 404);

    // conexão longa, ainda gravando: o início passou do prazo, a última escrita não
    s.avancar(10 * DAY);
    mtime(fb, s.agora() - DAY);
    assert.equal(s.parts.recordings.sweep(), 0);
    assert.ok(fs.existsSync(fb));
  } finally { s.close(); }
});

test('tocador: página com CSP que aceita blob para imagens, e o guacamole-common-js oficial dentro do painel', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/gravacao`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /img-src 'self' data: blob:/);
    assert.match(r.headers.get('content-security-policy'), /script-src 'self';/);
    const html = await r.text();
    assert.match(html, /\/static\/vendor\/guacamole-common\.js/);
    assert.doesNotMatch(html, /<script>[^<]/, 'sem JavaScript inline');
    const outra = await fetch(`${s.base}/admin`);
    assert.doesNotMatch(outra.headers.get('content-security-policy'), /blob:/, 'só o tocador aceita blob');
  } finally { s.close(); }
  const vendor = fs.readFileSync(path.join(root, 'panel', 'public', 'static', 'vendor', 'guacamole-common.js'));
  const leia = fs.readFileSync(path.join(root, 'panel', 'public', 'static', 'vendor', 'LEIA-ME.txt'), 'utf8');
  const hash = crypto.createHash('sha256').update(vendor).digest('hex');
  assert.ok(leia.includes(hash), 'o LEIA-ME tem o sha256 do arquivo');
  assert.match(vendor.toString(), /Guacamole\.SessionRecording = function SessionRecording/);
});

test('implantação: guacd grava em data/panel/gravacoes e o painel recebe as variáveis', () => {
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /- \.\/data\/panel\/gravacoes:\/recordings/);
  assert.match(compose, /GUACAMOLE_GRAVAR: \$\{GUACAMOLE_GRAVAR:-\}/);
  assert.match(compose, /GUACAMOLE_GRAVACOES_DIAS: \$\{GUACAMOLE_GRAVACOES_DIAS:-7\}/);
  const env = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const v of ['GUACAMOLE_GRAVAR', 'GUACAMOLE_GRAVACOES_DIAS']) assert.match(env, new RegExp(`^${v}=`, 'm'));
  // as gravações não vão para o backup do VPS (nem para a cópia externa)
  assert.match(fs.readFileSync(path.join(root, 'scripts', 'backup.sh'), 'utf8'), /tar -czf "\$file" --exclude=data\/panel\/gravacoes /);
});
