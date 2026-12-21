// Print da tela sob pedido: equipe pede, a loja aceita (ou recusa) na tela, a imagem fica 7 dias e só a equipe vê.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { imageType } from '../src/screenshots.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7), Buffer.from([0xff, 0xd9])]);

test('imageType: só JPEG e PNG pelos primeiros bytes', () => {
  assert.equal(imageType(JPEG), 'image/jpeg');
  assert.equal(imageType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(imageType(Buffer.from('<svg onload=alert(1)>')), null);
  assert.equal(imageType(Buffer.alloc(0)), null);
});

async function cenario() {
  let agora = Date.parse('2026-12-20T15:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA })).data;
  const entra = async (nome) => {
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('caixa01');
  const outra = await entra('caixa02');
  const consulta = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data.screenshot;
  const responde = (ip, body) => s.req('POST', '/api/app/screenshot', { ip, ...body }, { admin: false });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  const entrar = async (u) => {
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return async (m, url) => {
      const r = await fetch(s.base + url, { method: m, headers: { Cookie: cookie, 'X-RGConnect': '1' } });
      const buf = Buffer.from(await r.arrayBuffer());
      let data; try { data = JSON.parse(buf.toString()); } catch { data = buf; }
      return { status: r.status, data, type: r.headers.get('content-type') };
    };
  };
  return { s, caixa, outra, consulta, responde, tec: await entrar('tec'), cli: await entrar('cli') };
}

test('a loja aceita: a imagem chega, só a equipe vê, e o registro guarda quem pediu e quem estava no Windows', async () => {
  const { s, caixa, outra, consulta, responde, tec, cli } = await cenario();
  try {
    const r = await tec('POST', `/api/admin/members/${caixa.node.id}/screenshot`);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/screenshot`)).status, 409, 'um pedido aberto por vez');
    assert.equal(await consulta(outra.ip), null);
    assert.deepEqual(await consulta(caixa.ip), { id: r.data.id, by: 'tec', seconds: 60 });
    assert.equal(await consulta(caixa.ip), null, 'entrega uma vez');
    // outra máquina não responde pelo pedido da caixa
    await responde(outra.ip, { id: r.data.id, ok: true, image: JPEG.toString('base64'), user: 'intruso' });
    assert.equal((await tec('GET', `/api/admin/screenshots/${r.data.id}`)).data.status, 'pendente');
    // imagem que não é JPEG/PNG é ignorada
    await responde(caixa.ip, { id: r.data.id, ok: true, image: Buffer.from('<html>').toString('base64') });
    assert.equal((await tec('GET', `/api/admin/screenshots/${r.data.id}`)).data.status, 'pendente');
    await responde(caixa.ip, { id: r.data.id, ok: true, image: JPEG.toString('base64'), user: 'CAIXA\\maria\u0007' });
    const st = (await tec('GET', `/api/admin/screenshots/${r.data.id}`)).data;
    assert.equal(st.status, 'enviado');
    assert.equal(st.windowsUser, 'CAIXA\\maria');
    const img = await tec('GET', `/api/admin/screenshots/${r.data.id}/image`);
    assert.equal(img.status, 200);
    assert.equal(img.type, 'image/jpeg');
    assert.ok(Buffer.compare(img.data, JPEG) === 0);
    assert.equal((await cli('GET', `/api/admin/screenshots/${r.data.id}/image`)).status, 403, 'cliente não vê');
    assert.equal((await cli('POST', `/api/admin/members/${caixa.node.id}/screenshot`)).status, 403, 'cliente não pede');
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'screenshot_request' && x.actor === 'tec'));
    const sent = audit.find((x) => x.action === 'screenshot_sent');
    assert.equal(sent.actor, 'app:caixa01');
    assert.match(sent.detail, /CAIXA\\\\maria/);
    assert.ok(audit.some((x) => x.action === 'screenshot_view'));
    // depois de 7 dias a imagem some (o registro do pedido fica)
    s.avancar(7 * 86400e3 + MIN);
    assert.equal((await tec('GET', `/api/admin/screenshots/${r.data.id}/image`)).status, 404);
    const lista = (await tec('GET', `/api/admin/members/${caixa.node.id}/screenshots`)).data;
    assert.equal(lista[0].status, 'enviado');
    assert.equal(lista[0].hasImage, false);
  } finally { await s.close(); }
});

test('a loja recusa ou não responde: nada de imagem; resposta tardia é ignorada', async () => {
  const { s, caixa, consulta, responde, tec } = await cenario();
  try {
    const a = await tec('POST', `/api/admin/members/${caixa.node.id}/screenshot`);
    await consulta(caixa.ip);
    await responde(caixa.ip, { id: a.data.id, ok: false, reason: 'recusou', user: 'maria' });
    assert.equal((await tec('GET', `/api/admin/screenshots/${a.data.id}`)).data.status, 'recusado');
    assert.ok((await s.req('GET', '/api/admin/audit')).data.some((x) => x.action === 'screenshot_declined'));

    const b = await tec('POST', `/api/admin/members/${caixa.node.id}/screenshot`);
    await consulta(caixa.ip);
    s.avancar(4 * MIN);
    await responde(caixa.ip, { id: b.data.id, ok: true, image: JPEG.toString('base64') });
    const st = (await tec('GET', `/api/admin/members/${caixa.node.id}/screenshots`)).data.find((x) => x.id === b.data.id);
    assert.equal(st.status, 'sem_resposta', 'passou de 3 minutos depois da entrega');
    assert.equal(st.hasImage, false);

    caixa.node.online = false;
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/screenshot`)).status, 409, 'offline');
  } finally { await s.close(); }
});

test('banco antigo ganha a tabela dos prints', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-shot-'));
  const a = openDb(dir);
  a.exec("INSERT INTO networks (name, display_name, password_hash) VALUES ('loja', 'Loja', 'x')");
  a.exec('DROP TABLE screenshot_requests');
  a.close();
  const db = openDb(dir);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM screenshot_requests').get().n, 0);
  db.close();
});

test('tela: botão Print e o diálogo', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  assert.match(fs.readFileSync(path.join(pub, 'admin.html'), 'utf8'), /id="dlgShot"/);
  assert.match(fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8'), /data-shot=/);
});
