import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(here, '..', 'public');
const PAGINAS = ['admin.html', 'entrar.html', 'celular.html'];

// dimensões de um PNG lidas do cabeçalho (sem depender de biblioteca)
function pngInfo(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'assinatura PNG');
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}

test('manifesto: servido com o tipo certo, campos de instalação e ícones reais do tamanho declarado', async () => {
  const s = await startServer();
  try {
    const res = await fetch(s.base + '/manifest.webmanifest');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/manifest\+json/);
    const m = await res.json();
    assert.equal(m.name, 'RGConnect');
    assert.equal(m.start_url, '/admin');
    assert.equal(m.scope, '/');
    assert.equal(m.display, 'standalone');
    assert.match(m.theme_color, /^#[0-9a-f]{6}$/i);
    assert.match(m.background_color, /^#[0-9a-f]{6}$/i);
    assert.ok(m.icons.some((i) => i.sizes === '192x192' && i.purpose === 'any'), 'ícone 192 (exigido para instalar)');
    assert.ok(m.icons.some((i) => i.sizes === '512x512' && i.purpose === 'any'), 'ícone 512 (exigido para instalar)');
    assert.ok(m.icons.some((i) => i.purpose === 'maskable'), 'ícone maskable (recortado pelo Android)');
    for (const i of m.icons) {
      const r = await fetch(s.base + i.src);
      assert.equal(r.status, 200, i.src);
      assert.match(r.headers.get('content-type'), /image\/png/);
      const { w, h } = pngInfo(Buffer.from(await r.arrayBuffer()));
      assert.equal(`${w}x${h}`, i.sizes, `${i.src} tem as dimensões declaradas`);
    }
    // ícone do iPhone (180x180, sem transparência)
    const ap = await fetch(s.base + '/static/icons/apple-touch-icon.png');
    assert.equal(ap.status, 200);
    assert.deepEqual(pngInfo(Buffer.from(await ap.arrayBuffer())), { w: 180, h: 180 });
  } finally { s.close(); }
});

test('as três páginas ligam o manifesto, a cor do tema, o ícone do iPhone e o pwa.js (sem JavaScript inline: CSP)', () => {
  for (const f of PAGINAS) {
    const h = fs.readFileSync(path.join(PUB, f), 'utf8');
    assert.match(h, /<link rel="manifest" href="\/manifest\.webmanifest">/, f);
    assert.match(h, /<meta name="theme-color"/, f);
    assert.match(h, /<link rel="apple-touch-icon" href="\/static\/icons\/apple-touch-icon\.png">/, f);
    assert.match(h, /<meta name="apple-mobile-web-app-capable" content="yes">/, f);
    assert.match(h, /<script src="\/static\/pwa\.js"><\/script>/, f);
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(h), `${f} não pode ter <script> inline (CSP script-src 'self')`);
    assert.ok(!/\son(click|load|submit|change)=/.test(h), `${f} não pode ter manipulador inline`);
  }
  assert.match(fs.readFileSync(path.join(PUB, 'admin.html'), 'utf8'), /id="btnInstall"/, 'botão "Instalar app" no painel');
});

test('sw.js e offline.html: servidos com os cabeçalhos certos; a página offline é autônoma (sem script nem recursos de fora)', async () => {
  const s = await startServer();
  try {
    const sw = await fetch(s.base + '/sw.js');
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get('content-type'), /javascript/);
    assert.equal(sw.headers.get('service-worker-allowed'), '/');
    assert.match(sw.headers.get('cache-control') || '', /no-store|no-cache|max-age=0/, 'o navegador precisa poder pegar o service worker novo');
    const off = await fetch(s.base + '/offline.html');
    assert.equal(off.status, 200);
    const html = await off.text();
    assert.ok(!/<script/i.test(html), 'sem JavaScript');
    assert.ok(!/(src|href)="https?:/i.test(html), 'sem recurso externo');
    assert.ok(!/\/api\//.test(html), 'não consulta a API');
    const pwa = await fetch(s.base + '/static/pwa.js');
    assert.equal(pwa.status, 200);
  } finally { s.close(); }
});

// ---- o service worker de verdade, executado num ambiente simulado ----
function carregarSw() {
  const ouvintes = {};
  const guardados = [];                       // tudo que o SW pediu para guardar no cache
  const apagados = [];
  const respostaOffline = { offline: true };
  const cache = { addAll: async (urls) => { guardados.push(...urls); }, put: async (u) => { guardados.push('PUT ' + u); } };
  const sandbox = {
    URL, Promise, console,
    self: {
      location: { origin: 'https://vpn.exemplo.tech' },
      addEventListener: (n, f) => { ouvintes[n] = f; },
      skipWaiting: () => 'skip',
      clients: { claim: async () => 'claim' },
    },
    caches: {
      open: async () => cache,
      keys: async () => ['rgconnect-offline-v1', 'rgconnect-antigo-v0', 'outro-site'],
      delete: async (k) => { apagados.push(k); return true; },
      match: async (u) => (u === '/offline.html' ? respostaOffline : undefined),
    },
    fetch: async () => { throw new Error('fetch não configurado'); },
  };
  vm.runInNewContext(fs.readFileSync(path.join(PUB, 'sw.js'), 'utf8'), sandbox);
  return { ouvintes, guardados, apagados, respostaOffline, sandbox };
}
async function disparar(sw, tipo, evento) {
  let promessa; let resposta; let respondeu = false;
  evento.waitUntil = (p) => { promessa = p; };
  evento.respondWith = (p) => { respondeu = true; resposta = p; };
  sw.ouvintes[tipo](evento);
  if (promessa) await promessa;
  return { respondeu, resposta: respondeu ? await resposta : undefined };
}
const nav = (url, extra = {}) => ({ request: { url: 'https://vpn.exemplo.tech' + url, mode: 'navigate', method: 'GET', ...extra } });

test('service worker: ao instalar guarda só a página offline e o ícone; ao ativar apaga caches antigos', async () => {
  const sw = carregarSw();
  await disparar(sw, 'install', {});
  assert.deepEqual(sw.guardados, ['/offline.html', '/static/icons/icon-192.png']);
  await disparar(sw, 'activate', {});
  assert.deepEqual(sw.apagados.sort(), ['outro-site', 'rgconnect-antigo-v0'], 'só o cache atual fica');
});

test('service worker: nada do painel passa por ele nem é guardado (API, scripts, POST, outro site, downloads)', async () => {
  const sw = carregarSw();
  sw.sandbox.fetch = async () => { throw new Error('não devia ser chamado'); };
  const casos = [
    ['script', { url: 'https://vpn.exemplo.tech/static/admin.js', mode: 'no-cors', method: 'GET' }],
    ['chamada da API', { url: 'https://vpn.exemplo.tech/api/admin/networks', mode: 'cors', method: 'GET' }],
    ['envio de formulário (POST)', { url: 'https://vpn.exemplo.tech/admin', mode: 'navigate', method: 'POST' }],
    ['outro site', { url: 'https://outro.exemplo.net/admin', mode: 'navigate', method: 'GET' }],
    ['exportação CSV (navegação para a API)', { url: 'https://vpn.exemplo.tech/api/admin/audit/export.csv', mode: 'navigate', method: 'GET' }],
    ['download do exe', { url: 'https://vpn.exemplo.tech/download/RGConnect.exe', mode: 'navigate', method: 'GET' }],
  ];
  for (const [nome, request] of casos) {
    const r = await disparar(sw, 'fetch', { request });
    assert.equal(r.respondeu, false, `${nome}: o service worker não deve interceptar`);
  }
  assert.deepEqual(sw.guardados, [], 'nenhum dado foi parar no cache');
});

test('service worker: abrir uma página usa a rede; sem rede mostra a página offline; nunca guarda a resposta', async () => {
  const sw = carregarSw();
  const doServidor = { ok: true, html: '<html>painel</html>' };
  sw.sandbox.fetch = async () => doServidor;
  let r = await disparar(sw, 'fetch', nav('/admin'));
  assert.equal(r.respondeu, true);
  assert.equal(r.resposta, doServidor, 'com rede, é a resposta do servidor, sem tocar nela');
  assert.deepEqual(sw.guardados, [], 'a página do painel (com dados da sessão) não vai para o cache');

  sw.sandbox.fetch = async () => { throw new TypeError('Failed to fetch'); };
  r = await disparar(sw, 'fetch', nav('/admin'));
  assert.equal(r.resposta, sw.respostaOffline, 'sem rede: a página offline');
  r = await disparar(sw, 'fetch', nav('/entrar'));
  assert.equal(r.resposta, sw.respostaOffline);
  assert.deepEqual(sw.guardados, []);
});

test('service worker: o código não tem como guardar o que vem da rede (sem cache.put nem addAll fora da instalação)', () => {
  const src = fs.readFileSync(path.join(PUB, 'sw.js'), 'utf8');
  assert.ok(!/\.put\(/.test(src), 'sem cache.put');
  assert.equal((src.match(/addAll\(/g) || []).length, 1, 'um único addAll, na instalação');
  assert.ok(!/\/api\//.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '').replace(/startsWith\('\/api\/'\)/, '')), 'a API só aparece para ser ignorada');
});
