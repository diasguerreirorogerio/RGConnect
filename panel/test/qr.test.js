import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';
import { totpCode } from '../src/auth.js';

const require = createRequire(import.meta.url);
const jsQR = require('jsqr');
const aqui = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(aqui, '..', 'public');
const libPath = path.join(pub, 'static', 'vendor', 'qrcode.js');
// carrega o arquivo como o navegador faz (script solto que define a variável global qrcode)
const contexto = vm.createContext({});
vm.runInContext(fs.readFileSync(libPath, 'utf8'), contexto);
const qrcode = contexto.qrcode;

// desenha a matriz do QR como imagem (RGBA) e lê de volta com um decodificador independente
function decodificar(texto, { nivel = 'M', escala = 8, margem = 4 } = {}) {
  const qr = qrcode(0, nivel);
  qr.addData(texto);
  qr.make();
  const n = qr.getModuleCount();
  const lado = (n + margem * 2) * escala;
  const px = new Uint8ClampedArray(lado * lado * 4).fill(255);
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (!qr.isDark(r, c)) continue;
      for (let y = 0; y < escala; y++) {
        for (let x = 0; x < escala; x++) {
          const i = (((r + margem) * escala + y) * lado + (c + margem) * escala + x) * 4;
          px[i] = px[i + 1] = px[i + 2] = 0;
        }
      }
    }
  }
  const res = jsQR(px, lado, lado);
  return res ? res.data : null;
}

test('o arquivo do gerador de QR é o original, sem alterações (hash)', () => {
  const leia = fs.readFileSync(path.join(pub, 'static', 'vendor', 'LEIA-ME.txt'), 'utf8');
  const hashDoc = /sha256: ([0-9a-f]{64})/.exec(leia)[1];
  const hash = crypto.createHash('sha256').update(fs.readFileSync(libPath)).digest('hex');
  assert.equal(hash, hashDoc, 'qrcode.js mudou: atualize o hash em LEIA-ME.txt se foi de propósito');
  assert.match(fs.readFileSync(libPath, 'utf8'), /Licensed under the MIT license/);
});

test('o QR gerado decodifica de volta para o mesmo link do autenticador', () => {
  const uri = 'otpauth://totp/RGConnect:joao?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=RGConnect';
  assert.equal(decodificar(uri), uri);
  // nome com acento e espaço também
  const uri2 = 'otpauth://totp/RGConnect:maria%20da%20silva?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=RGConnect';
  assert.equal(decodificar(uri2), uri2);
});

test('SVG usado no painel é um <svg> escalável', () => {
  const qr = qrcode(0, 'M');
  qr.addData('otpauth://totp/RGConnect:x?secret=GEZDGNBVGY3TQOJQ&issuer=RGConnect');
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
  assert.match(svg, /^<svg/);
  assert.match(svg, /viewBox=/);
  assert.ok(!/<script|onload|onerror/i.test(svg), 'sem nada executável dentro do SVG');
});

test('ponta a ponta: o QR do 2FA criado pelo painel, lido de volta, gera um código que o login aceita', async () => {
  const s = await startServer();
  try {
    await s.login();
    const u = (await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao-1', role: 'tecnico', totp: true })).data;
    assert.ok(u.totpUri && u.totpSecret);
    const lido = decodificar(u.totpUri);               // o que o aplicativo autenticador leria da imagem
    assert.equal(lido, u.totpUri);
    const secret = new URL(lido).searchParams.get('secret');
    assert.equal(secret, u.totpSecret);
    const r = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'joao', password: 'senha-do-joao-1', totp: totpCode(secret) }),
    });
    assert.equal(r.status, 200, 'o código calculado a partir do QR entra');
  } finally { s.close(); }
});

test('a página carrega o gerador do próprio painel, e a política de segurança continua só aceitando scripts do painel', async () => {
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  assert.ok(html.indexOf('/static/vendor/qrcode.js') > 0 && html.indexOf('/static/vendor/qrcode.js') < html.indexOf('/static/admin.js'),
    'o gerador precisa carregar antes do admin.js');
  assert.ok(!/<script[^>]+src="https?:\/\//.test(html), 'nenhum script de fora');
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/static/vendor/qrcode.js`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
    const csp = (await fetch(`${s.base}/admin`)).headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.ok(!/unsafe-inline[^;]*;?.*script-src|script-src[^;]*unsafe/.test(csp), 'scripts inline continuam proibidos');
  } finally { s.close(); }
});

test('o painel desenha o QR, avisa que ele é gerado no navegador e apaga tudo ao fechar o diálogo', () => {
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8');
  assert.match(html, /id="totpQr"/);
  assert.match(html, /gerado aqui no seu navegador/);
  assert.match(js, /window\.qrcode\(0, 'M'\)/);
  assert.match(js, /createSvgTag/);
  assert.match(js, /addEventListener\('close', clearTotp\)/);
  assert.match(js, /\$\('#totpQr'\)\.innerHTML = ''/);
});
