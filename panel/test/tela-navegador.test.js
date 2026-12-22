// Ver a tela pelo navegador (Guacamole no VPS): pacote de uso único assinado e criptografado, só para administrador e técnico.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { guacConfig, sealGuacData, openGuacData, remoteLink, GUAC_LINK_MS } from '../src/remote-desktop.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const CHAVE = '00112233445566778899aabbccddeeff';
const root = path.join(import.meta.dirname, '..', '..');

test('guacConfig: chave de 32 hexadecimais; endereço padrão é PUBLIC_URL/guacamole/', () => {
  assert.equal(guacConfig({}).enabled, false);
  assert.equal(guacConfig({}).problem, '');
  assert.match(guacConfig({ GUACAMOLE_JSON_KEY: 'curta' }).problem, /32 caracteres/);
  const c = guacConfig({ GUACAMOLE_JSON_KEY: CHAVE, PUBLIC_URL: 'https://vpn.rgconnect.tech/' });
  assert.equal(c.enabled, true);
  assert.equal(c.url, 'https://vpn.rgconnect.tech/guacamole/');
  assert.equal(c.key.length, 16);
  assert.equal(guacConfig({ GUACAMOLE_JSON_KEY: CHAVE, GUACAMOLE_URL: 'https://tela.x/guacamole' }).url, 'https://tela.x/guacamole/');
});

test('formato da extensão JSON auth: HMAC-SHA256 na frente do JSON, AES-128-CBC com IV zerado, base64', () => {
  const key = Buffer.from(CHAVE, 'hex');
  const json = '{"username":"x","expires":1}';
  const sealed = sealGuacData(json, key);
  // conferência independente, passo a passo
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16));
  const plain = Buffer.concat([d.update(Buffer.from(sealed, 'base64')), d.final()]);
  assert.deepEqual(plain.subarray(0, 32), crypto.createHmac('sha256', key).update(json).digest());
  assert.equal(plain.subarray(32).toString(), json);
  assert.equal(openGuacData(sealed, key).ok, true);
});

test('remoteLink: uma conexão RDP sem senha, vence em 1 minuto; sem chave, explica', () => {
  const cfg = guacConfig({ GUACAMOLE_JSON_KEY: CHAVE, PUBLIC_URL: 'https://vpn.x' });
  const t = Date.parse('2026-12-20T19:00:00Z');
  const r = remoteLink(cfg, { actor: 'tec<script>', ip: '100.64.0.5', name: 'caixa "01"', nowMs: t });
  assert.equal(r.expires, new Date(t + GUAC_LINK_MS).toISOString());
  const data = new URL(r.url).searchParams.get('data');
  const { ok, data: p } = openGuacData(data, cfg.key);
  assert.equal(ok, true);
  assert.equal(p.username, 'rgconnect-tecscript');
  assert.equal(p.expires, t + 60e3);
  const conns = Object.entries(p.connections);
  assert.equal(conns.length, 1);
  assert.equal(conns[0][0], 'caixa 01');
  assert.equal(conns[0][1].protocol, 'rdp');
  assert.equal(conns[0][1].parameters.hostname, '100.64.0.5');
  assert.equal(conns[0][1].parameters.port, '3389');
  assert.equal(conns[0][1].parameters.password, undefined, 'nenhuma senha no pacote');
  assert.equal(conns[0][1].parameters['enable-drive'], 'false');
  assert.throws(() => remoteLink(guacConfig({}), { actor: 'a', ip: '1', name: 'n' }), /GUACAMOLE_JSON_KEY/);
});

const MOTIVO = { motivo: 'conferir o caixa' };

async function cenario(env = { GUACAMOLE_JSON_KEY: CHAVE }) {
  const s = await startServer(env);
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
  const node = s.hs._registerWithKey(j.authKey, 'caixa01');
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  const entra = async (u) => {
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return async (m, u2, body) => {
      const r = await fetch(s.base + u2, {
        method: m, redirect: 'manual',
        headers: { Cookie: cookie, 'X-RGConnect': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let data; try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data, location: r.headers.get('location') };
    };
  };
  return { s, node, tec: await entra('tec'), cli: await entra('cli') };
}

test('pelas rotas: técnico abre; cliente não; máquina offline não; tudo no registro', async () => {
  const { s, node, tec, cli } = await cenario();
  try {
    assert.equal((await tec('GET', '/api/admin/remote-desktop')).data.enabled, true);
    const r = await tec('POST', `/api/admin/members/${node.id}/remote`, MOTIVO);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.url, /^\/api\/admin\/remote\/[A-Za-z0-9_-]{20,}$/, 'link do painel, não o pacote');
    // outra pessoa não usa o link de quem pediu (e o link continua valendo para quem pediu)
    assert.equal((await s.req('GET', r.data.url)).status, 410);
    const r2 = await tec('POST', `/api/admin/members/${node.id}/remote`, MOTIVO);
    const ida = await tec('GET', r2.data.url);
    assert.equal(ida.status, 302);
    assert.match(ida.location, /^http:\/\/vpn\.x\/guacamole\/\?data=/);
    assert.equal(openGuacData(new URL(ida.location).searchParams.get('data'), Buffer.from(CHAVE, 'hex')).data.username, 'rgconnect-tec');
    assert.equal((await tec('GET', r2.data.url)).status, 410, 'uso único');
    assert.equal((await tec('GET', r.data.url)).status, 410, 'o primeiro foi gasto quando outra pessoa tentou');
    assert.equal((await cli('POST', `/api/admin/members/${node.id}/remote`, MOTIVO)).status, 403);
    assert.equal((await cli('GET', '/api/admin/remote-desktop')).status, 403);
    node.online = false;
    assert.equal((await tec('POST', `/api/admin/members/${node.id}/remote`, MOTIVO)).status, 409);
    assert.equal((await tec('POST', '/api/admin/members/999/remote', MOTIVO)).status, 404);
    const audit = (await s.req('GET', '/api/admin/audit')).data.filter((x) => x.action === 'remote_open');
    assert.equal(audit.length, 2);
    assert.equal(audit[0].actor, 'tec');
    assert.match(audit[0].detail, /caixa01/);
    assert.doesNotMatch(JSON.stringify(audit), /data=/, 'o pacote não vai para o registro');
  } finally { await s.close(); }
});

test('o link do painel vence em 1 minuto', async () => {
  let agora = Date.parse('2026-12-20T19:00:00Z');
  const s = await startServer({ GUACAMOLE_JSON_KEY: CHAVE }, { now: () => agora });
  try {
    await s.login();
    await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA });
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, 'caixa01');
    const r = await s.req('POST', `/api/admin/members/${node.id}/remote`, MOTIVO);
    agora += 61e3;
    assert.equal((await s.req('GET', r.data.url)).status, 410);
  } finally { await s.close(); }
});

test('sem GUACAMOLE_JSON_KEY: botão escondido e a rota explica', async () => {
  const { s, node, tec } = await cenario({});
  try {
    assert.equal((await tec('GET', '/api/admin/remote-desktop')).data.enabled, false);
    const r = await tec('POST', `/api/admin/members/${node.id}/remote`, MOTIVO);
    assert.equal(r.status, 503);
    assert.match(r.data.error, /GUACAMOLE_JSON_KEY/);
  } finally { await s.close(); }
});

test('implantação: compose com o perfil "tela", Guacamole só no 127.0.0.1, Caddy com /guacamole/, chave no install.sh', () => {
  const compose = fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /guacd:\n\s+image: docker\.io\/guacamole\/guacd:\$\{GUACAMOLE_VERSION:-1\.5\.5\}/);
  assert.match(compose, /JSON_SECRET_KEY: \$\{GUACAMOLE_JSON_KEY:-\}/);
  assert.match(compose, /"127\.0\.0\.1:8085:8080"/);
  assert.equal((compose.match(/profiles: \["tela"\]/g) || []).length, 2, 'guacd e guacamole só com o perfil');
  assert.doesNotMatch(compose, /4822/, 'o guacd não publica porta');
  assert.match(compose, /GUACAMOLE_JSON_KEY: \$\{GUACAMOLE_JSON_KEY:-\}/);
  assert.match(fs.readFileSync(path.join(root, 'caddy', 'Caddyfile'), 'utf8'), /handle \/guacamole\/\* \{\n\s+reverse_proxy guacamole:8080/);
  const env = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const v of ['COMPOSE_PROFILES', 'GUACAMOLE_JSON_KEY', 'GUACAMOLE_URL', 'GUACAMOLE_VERSION']) assert.match(env, new RegExp(`^${v}=`, 'm'));
  assert.match(fs.readFileSync(path.join(root, 'install.sh'), 'utf8'), /GUACAMOLE_JSON_KEY=\$\(openssl rand -hex 16\)/);
  const js = fs.readFileSync(path.join(root, 'panel', 'public', 'static', 'admin.js'), 'utf8');
  assert.match(js, /data-remote=/);
});
