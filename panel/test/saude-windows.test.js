// Saúde do Windows (app 1.11): reinício pendente, Windows sem atualizações, antivírus desligado e Tailscale antigo.
// Vêm do próprio app (autodeclarado): aparecem como selos na lista de máquinas e nunca geram aviso.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { HEALTH_CODES, cleanHealth } from '../src/service.js';
import { healthProblems, HEALTH_ALERT_CODES } from '../src/machine-alerts.js';

const SENHA = 'senha-da-rede-1';
const NOVOS = ['reinicio_pendente', 'windows_desatualizado', 'antivirus_desligado', 'tailscale_antigo'];

test('os quatro códigos novos são conhecidos, com texto em português, e nenhum entra nos avisos', () => {
  for (const c of NOVOS) {
    assert.ok(HEALTH_CODES[c], c);
    assert.equal(HEALTH_CODES[c].level, 'warn');
    assert.equal(HEALTH_CODES[c].alert, false);
    assert.ok(HEALTH_CODES[c].label.length > 3 && HEALTH_CODES[c].hint.length > 10);
    assert.ok(!HEALTH_ALERT_CODES.includes(c), `${c} não avisa`);
  }
  assert.deepEqual(cleanHealth([...NOVOS, 'inventado']), NOVOS);
  assert.deepEqual(healthProblems([...NOVOS, 'dns']).map((p) => p.key), ['saude:dns'], 'os antigos continuam avisando');
});

test('pelas rotas: o app informa, os selos aparecem na lista de máquinas e nada vai para o Telegram', async () => {
  const enviados = [];
  const notifier = { enabled: true, send: async (html) => { enviados.push(html); return true; } };
  const s = await startServer({}, { notifier });
  try {
    await s.login();
    const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA, notifyOffline: true })).data;
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
    const ip = s.hs._registerWithKey(j.authKey, 'caixa01').ipAddresses.find((x) => x.includes('.'));
    const inicio = enviados.length;
    assert.equal((await s.req('POST', '/api/app/report', { ip, version: '1.11.0', health: NOVOS }, { admin: false })).status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(enviados.length, inicio, 'nenhum aviso');
    const membros = (await s.req('GET', `/api/admin/networks/${loja.id}/members`)).data;
    const m = membros.find((x) => x.name === 'caixa01');
    assert.deepEqual(m.health.map((h) => h.code).sort(), [...NOVOS].sort());
    assert.ok(m.health.every((h) => h.level === 'warn' && h.label));
  } finally { s.close(); }
});
