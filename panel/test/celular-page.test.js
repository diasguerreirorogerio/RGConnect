import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';

test('página /celular: servida, com os passos, as lojas de aplicativos oficiais e os campos do formulário', async () => {
  const s = await startServer();
  try {
    const res = await fetch(s.base + '/celular');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    const h = await res.text();
    assert.match(h, /play\.google\.com\/store\/apps\/details\?id=com\.tailscale\.ipn/);
    assert.match(h, /apps\.apple\.com\/app\/tailscale\/id1470499037/);
    assert.match(h, /Use an alternate server/);
    assert.match(h, /hskey-authreq-/);
    for (const id of ['network', 'password', 'code', 'srv', 'phoneForm']) assert.match(h, new RegExp(`id="${id}"`), id);
    assert.match(h, /id="password"[^>]*autocomplete="new-password"/, 'o navegador não preenche a senha do painel aqui');
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(h), 'sem JavaScript inline');
  } finally { s.close(); }
});

test('a página de entrada ganhou o atalho "Entrar pelo celular" e o convite vai junto', async () => {
  const s = await startServer();
  try {
    const h = await (await fetch(s.base + '/entrar')).text();
    assert.match(h, /id="phoneLink"[^>]*href="\/celular"/);
    const js = await (await fetch(s.base + '/static/entrar.js')).text();
    assert.match(js, /\$\('#phoneLink'\)\.href = `\/celular\$\{q\}`/, 'leva o ?convite= para a página do celular');
  } finally { s.close(); }
});
