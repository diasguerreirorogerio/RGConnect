// Certificado digital A1 vencendo: o app 1.12 manda os certificados ICP-Brasil no inventário; o painel mostra e avisa 30 dias antes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer } from './helpers.js';
import { cleanInventory, inventorySummary, expiringCerts, certDays } from '../src/inventory.js';
import { certProblems } from '../src/machine-alerts.js';

const SENHA = 'senha-da-rede-1';
const DIA = 86400e3;
const T = (n) => 'ABCDEF0123456789ABCDEF0123456789ABCDEF0'.slice(0, 39) + String(n);   // 40 caracteres hexadecimais
const cert = (n, dias, extra = {}) => ({ name: `PADARIA ${n} LTDA`, doc: '12345678000199', notAfter: new Date(Date.now() + dias * DIA + 3600e3).toISOString(), thumb: T(n), ...extra });

test('cleanInventory: só certificados com impressão digital e validade; no máximo 20; ordem de vencimento', () => {
  const inv = cleanInventory({
    os: 'Windows 11',
    certs: [
      cert(1, 200), cert(2, 10), { ...cert(3, 5), thumb: 'curta' }, { ...cert(4, 5), notAfter: 'ontem' }, cert(2, 10),
      { ...cert(5, 40), doc: '12.345.678/0001-99', name: 'LOJA\u0007 X' }, { ...cert(6, 40), doc: '123' },
    ],
  });
  assert.deepEqual(inv.certs.map((c) => c.thumb), [T(2), T(5), T(6), T(1)], 'sem inválidos e sem repetidos');
  assert.equal(inv.certs[1].doc, '12345678000199', 'CNPJ só com números');
  assert.equal(inv.certs[1].name, 'LOJA  X');
  assert.equal(inv.certs[2].doc, '', 'documento com tamanho errado fica vazio');
  const muitos = cleanInventory({ os: 'x', certs: Array.from({ length: 30 }, (_, i) => cert(i % 10, i + 1, { thumb: `${'A'.repeat(38)}${String(i).padStart(2, '0')}` })) });
  assert.equal(muitos.certs.length, 20);
  assert.deepEqual(cleanInventory({ os: 'Windows 11' }).certs, [], 'app antigo: lista vazia');
  assert.ok(cleanInventory({ certs: [cert(1, 5)] }), 'só certificado já é inventário');
});

test('vencimento: 30 dias de antecedência, vencido conta; selo da lista e texto do aviso', () => {
  const t = Date.now();
  assert.equal(certDays(new Date(t + 10 * DIA + 60e3).toISOString(), t), 10);
  assert.equal(certDays(new Date(t - 60e3).toISOString(), t), -1);
  const inv = cleanInventory({ os: 'x', certs: [cert(1, 31), cert(2, 30), cert(3, 0), cert(4, -3)] });
  assert.deepEqual(expiringCerts(inv, t).map((c) => c.thumb), [T(4), T(3), T(2)]);
  const s = inventorySummary(inv, null, t);
  assert.equal(s.certCount, 4);
  assert.deepEqual(s.certsExpiring.map((c) => c.days), [-3, 0, 30]);
  const p = certProblems(inv, t);
  assert.equal(p[0].key, `cert:${T(4)}`);
  assert.match(p[0].text, /PADARIA 4 LTDA \(12345678000199\) venceu em \d{2}\/\d{2}\/\d{4}/);
  assert.match(p[1].text, /vence hoje/);
  assert.match(p[2].text, /vence em 30 dias/);
});

async function cenario() {
  const enviados = [];
  const notifier = { enabled: true, send: async (html, o) => { enviados.push({ html, kind: o?.kind }); return true; } };
  const s = await startServer({}, { notifier });
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA, notifyOffline: true })).data;
  const entra = async (nome) => {
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const app = (body) => s.req('POST', '/api/app/inventory', body, { admin: false });
  const espera = async (n) => { for (let i = 0; i < 60 && enviados.length < n; i++) await new Promise((r) => setTimeout(r, 20)); };
  return { s, net, entra, app, enviados, espera };
}

test('pelas rotas: avisa uma vez por certificado na loja, mostra na lista e no inventário, e avisa quando some', async () => {
  const { s, net, entra, app, enviados, espera } = await cenario();
  try {
    const caixa = await entra('caixa01');
    const gerencia = await entra('gerencia');
    assert.equal((await app({ ip: caixa.ip, inventory: { os: 'Windows 11', certs: [cert(1, 12), cert(2, 300)] } })).status, 200);
    await espera(1);
    assert.equal(enviados.length, 1);
    assert.equal(enviados[0].kind, 'certificado');
    assert.match(enviados[0].html, /caixa01.*certificado digital PADARIA 1 LTDA \(12345678000199\) vence em 12 dias/);
    assert.doesNotMatch(enviados[0].html, /PADARIA 2/, 'o que vence daqui a 300 dias não avisa');

    // o mesmo certificado instalado na gerência não repete o aviso
    await app({ ip: gerencia.ip, inventory: { os: 'Windows 11', certs: [cert(1, 12)] } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(enviados.length, 1, 'mesmo certificado em outra máquina da loja: aviso único');

    const members = (await s.req('GET', `/api/admin/networks/${net.id}/members`)).data;
    const m = (Array.isArray(members) ? members : members.members).find((x) => x.name === 'caixa01');
    assert.deepEqual(m.inventory.certsExpiring.map((c) => [c.name, c.days]), [['PADARIA 1 LTDA', 12]]);
    const inv = (await s.req('GET', `/api/admin/members/${caixa.node.id}/inventory`)).data;
    assert.equal(inv.certs.length, 2);

    // app sem a lista de certificados (antigo): não dá o aviso por resolvido
    await app({ ip: caixa.ip, inventory: { os: 'Windows 11' } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(enviados.length, 1);

    // renovado: a impressão digital nova vence daqui a um ano; o aviso antigo sai como resolvido
    await app({ ip: caixa.ip, inventory: { os: 'Windows 11', certs: [cert(7, 365)] } });
    await espera(2);
    assert.match(enviados[1].html, /saiu da máquina \(renovado ou removido\)/);
  } finally { s.close(); }
});

test('certificado vencendo entra nos avisos que vão para o WhatsApp por padrão', async () => {
  const { WHATSAPP_OFFLINE_KINDS } = await import('../src/whatsapp.js');
  assert.ok(WHATSAPP_OFFLINE_KINDS.has('certificado'));
});

test('tela: selo do certificado na lista e tabela no inventário', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  assert.match(fs.readFileSync(path.join(pub, 'admin.html'), 'utf8'), /id="invCerts"/);
  const js = fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8');
  assert.match(js, /certsExpiring/);
  assert.match(js, /#invCerts/);
});
