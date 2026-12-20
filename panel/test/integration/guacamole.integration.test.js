// Integração com um Apache Guacamole DE VERDADE (contêiner no CI, mesma versão do docker-compose): o pacote que o painel gera
// para "Ver a tela pelo navegador" precisa ser aceito pela extensão JSON auth, valer uma vez só e vencer.
//
// Só roda com GUAC_TEST_URL (ex.: http://127.0.0.1:8085/guacamole) e GUAC_TEST_KEY (a mesma JSON_SECRET_KEY do contêiner).
// Sem guacd não há conexão RDP de verdade: o teste confere o login, não a tela.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { guacConfig, remoteLink } from '../../src/remote-desktop.js';

const URL_ = (process.env.GUAC_TEST_URL || '').replace(/\/+$/, '');
const KEY = process.env.GUAC_TEST_KEY || '';
const skip = !URL_ || !KEY ? 'defina GUAC_TEST_URL e GUAC_TEST_KEY para rodar contra um Guacamole real' : false;

/** Troca o pacote por um token de sessão, como a página do Guacamole faz ao abrir com ?data=. */
async function login(data) {
  const res = await fetch(`${URL_}/api/tokens`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ data }) });
  const body = await res.text();
  let json = null; try { json = JSON.parse(body); } catch { /* corpo que não é JSON */ }
  return { status: res.status, json };
}
const dataOf = (url) => new URL(url).searchParams.get('data');

describe('Guacamole real', { skip }, () => {
  const cfg = skip ? null : guacConfig({ GUACAMOLE_JSON_KEY: KEY, PUBLIC_URL: 'https://vpn.teste' });

  test('aceita o pacote do painel e mostra só a máquina pedida', async () => {
    const { url } = remoteLink(cfg, { actor: 'tec', ip: '100.64.0.5', name: 'caixa01' });
    assert.match(url, /^https:\/\/vpn\.teste\/guacamole\/\?data=/);
    const r = await login(dataOf(url));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.authToken);
    assert.equal(r.json.username, 'rgconnect-tec');
    const conns = await fetch(`${URL_}/api/session/data/${r.json.dataSource}/connections`, { headers: { 'Guacamole-Token': r.json.authToken } }).then((x) => x.json());
    assert.deepEqual(Object.values(conns).map((c) => c.name), ['caixa01']);
    assert.equal(Object.values(conns)[0].protocol, 'rdp');
  });

  test('o mesmo pacote não abre duas vezes', async () => {
    const data = dataOf(remoteLink(cfg, { actor: 'tec', ip: '100.64.0.6', name: 'caixa02' }).url);
    assert.equal((await login(data)).status, 200);
    assert.notEqual((await login(data)).status, 200, 'segunda vez recusada');
  });

  test('pacote vencido ou com outra chave é recusado', async () => {
    const vencido = dataOf(remoteLink(cfg, { actor: 'tec', ip: '100.64.0.7', name: 'caixa03', nowMs: Date.now() - 5 * 60e3 }).url);
    assert.notEqual((await login(vencido)).status, 200);
    const outra = guacConfig({ GUACAMOLE_JSON_KEY: 'ab'.repeat(16), PUBLIC_URL: 'https://vpn.teste' });
    const falso = dataOf(remoteLink(outra, { actor: 'tec', ip: '100.64.0.8', name: 'caixa04' }).url);
    assert.notEqual((await login(falso)).status, 200);
  });
});
