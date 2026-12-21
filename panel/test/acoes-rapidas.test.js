// Ações rápidas: limpar a fila de impressão e reiniciar só os serviços cadastrados pelo administrador na rede.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { parseServices, QuickError } from '../src/quick-actions.js';

const SENHA = 'senha-da-rede-1';
const SENHA_CONTA = 'senha-longa-123';
const MIN = 60e3;

test('parseServices: só nomes de serviço do Windows, sem repetir, sem o Spooler, no máximo 10', () => {
  assert.equal(parseServices('NCAServicoPDV; MSSQL$NCA,\n ncaservicopdv , Spooler'), 'NCAServicoPDV, MSSQL$NCA');
  assert.equal(parseServices(['Servico ERP', '']), 'Servico ERP');
  assert.equal(parseServices(''), '');
  assert.throws(() => parseServices('pdv & calc.exe'), QuickError);
  assert.throws(() => parseServices('"; Stop-Computer'), QuickError);
  assert.throws(() => parseServices('-Force'), QuickError, 'não começa com hífen');
  assert.throws(() => parseServices(Array.from({ length: 11 }, (_, i) => `s${i}`)), /No máximo 10/);
});

async function cenario() {
  let agora = Date.parse('2026-12-21T15:00:00Z');
  const s = await startServer({}, { now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja', password: SENHA, quickServices: 'NCAServicoPDV, MSSQL$NCA' })).data;
  await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA, quickServices: 'ServicoDeOutraLoja' });
  const entra = async (rede, nome) => {
    const j = (await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false })).data;
    const node = s.hs._registerWithKey(j.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa01');
  const vizinha = await entra('loja', 'caixa02');
  const fora = await entra('outra', 'pdv09');
  const consulta = async (ip) => (await s.req('POST', '/api/app/wake', { ip }, { admin: false })).data.action;
  const conta = (ip, body) => s.req('POST', '/api/app/action', { ip, ...body }, { admin: false });
  await s.req('POST', '/api/admin/users', { username: 'tec', password: SENHA_CONTA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cli', password: SENHA_CONTA, role: 'cliente', networks: [loja.id] });
  const entrar = async (u) => {
    const res = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: SENHA_CONTA }) });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    return async (m, url, body) => {
      const r = await fetch(s.base + url, {
        method: m, headers: { Cookie: cookie, 'X-RGConnect': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let data; try { data = JSON.parse(text); } catch { data = text; }
      return { status: r.status, data };
    };
  };
  return { s, loja, caixa, vizinha, fora, consulta, conta, tec: await entrar('tec'), cli: await entrar('cli') };
}

test('técnico reinicia um serviço cadastrado: a máquina recebe uma vez, com a lista da rede, e o resultado vai para o registro', async () => {
  const { s, caixa, vizinha, consulta, conta, tec } = await cenario();
  try {
    const r = await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'servico', service: 'ncaservicopdv' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.service, 'NCAServicoPDV', 'usa o nome cadastrado');
    assert.equal(r.data.label, 'Reiniciar o serviço NCAServicoPDV');
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).status, 409, 'uma por vez');
    assert.equal(await consulta(vizinha.ip), null);
    assert.deepEqual(await consulta(caixa.ip), { id: r.data.id, action: 'servico', service: 'NCAServicoPDV', by: 'tec', services: ['NCAServicoPDV', 'MSSQL$NCA'] });
    assert.equal(await consulta(caixa.ip), null, 'entrega uma vez');
    await conta(vizinha.ip, { id: r.data.id, status: 'feito' });
    assert.equal((await tec('GET', `/api/admin/actions/${r.data.id}`)).data.status, 'pendente', 'outra máquina não conta pelo pedido');
    await conta(caixa.ip, { id: r.data.id, status: 'feito', detail: 'Serviço reiniciado\u0007 (Running)' });
    const st = (await tec('GET', `/api/admin/actions/${r.data.id}`)).data;
    assert.equal(st.status, 'feito');
    assert.equal(st.detail, 'Serviço reiniciado (Running)');
    const lista = (await tec('GET', `/api/admin/members/${caixa.node.id}/actions`)).data;
    assert.deepEqual(lista.services, ['NCAServicoPDV', 'MSSQL$NCA']);
    assert.equal(lista.actions[0].id, r.data.id);
    const audit = (await s.req('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((x) => x.action === 'quick_action_request' && x.actor === 'tec' && /NCAServicoPDV/.test(x.detail)));
    const res = audit.find((x) => x.action === 'quick_action_result');
    assert.equal(res.actor, 'app:caixa01');
    assert.equal(JSON.parse(res.detail).resultado, 'feito');
  } finally { s.close(); }
});

test('só os serviços da própria rede; cliente não pede; ação inválida e máquina offline recusadas', async () => {
  const { s, caixa, fora, tec, cli } = await cenario();
  try {
    const outro = await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'servico', service: 'ServicoDeOutraLoja' });
    assert.equal(outro.status, 403);
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'servico', service: 'WinDefend' })).status, 403);
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'servico' })).status, 403);
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'formatar' })).status, 400);
    assert.equal((await cli('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).status, 403);
    assert.equal((await cli('GET', `/api/admin/members/${caixa.node.id}/actions`)).status, 403);
    assert.equal((await tec('POST', `/api/admin/members/${fora.node.id}/action`, { action: 'servico', service: 'ServicoDeOutraLoja' })).status, 201);
    caixa.node.online = false;
    assert.equal((await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).status, 409);
    // só o administrador muda a lista, e nomes perigosos são recusados
    const loja = (await s.req('GET', '/api/admin/networks')).data.find((n) => n.name === 'loja');
    assert.equal(loja.quickServices, 'NCAServicoPDV, MSSQL$NCA');
    assert.equal((await tec('PATCH', `/api/admin/networks/${loja.id}`, { quickServices: 'WinDefend' })).status, 403);
    assert.equal((await s.req('PATCH', `/api/admin/networks/${loja.id}`, { quickServices: 'pdv; & calc' })).status, 400);
    assert.equal((await s.req('PATCH', `/api/admin/networks/${loja.id}`, { quickServices: 'NovoServico' })).data.quickServices, 'NovoServico');
  } finally { s.close(); }
});

test('sem preparo, sem busca ou sem resultado: o painel mostra o porquê e libera nova ação', async () => {
  const { s, caixa, consulta, conta, tec } = await cenario();
  try {
    const a1 = (await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).data;
    assert.equal(a1.label, 'Limpar a fila de impressão');
    const o = await consulta(caixa.ip);
    assert.equal(o.action, 'fila_impressao');
    assert.equal(o.service, null);
    await conta(caixa.ip, { id: a1.id, status: 'sem_preparo', detail: 'Falta clicar em Preparar na loja' });
    assert.equal((await tec('GET', `/api/admin/actions/${a1.id}`)).data.status, 'sem_preparo');
    // máquina sem o app 1.18: nunca busca
    const a2 = (await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).data;
    s.avancar(10 * MIN + 1000);
    assert.equal((await tec('GET', `/api/admin/actions/${a2.id}`)).data.status, 'vencido');
    // buscou e não contou em 15 minutos; resultado atrasado ignorado; status desconhecido vira falhou
    const a3 = (await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).data;
    await consulta(caixa.ip);
    s.avancar(15 * MIN + 1000);
    await conta(caixa.ip, { id: a3.id, status: 'feito' });
    assert.equal((await tec('GET', `/api/admin/actions/${a3.id}`)).data.status, 'sem_resultado');
    const a4 = (await tec('POST', `/api/admin/members/${caixa.node.id}/action`, { action: 'fila_impressao' })).data;
    await consulta(caixa.ip);
    await conta(caixa.ip, { id: a4.id, status: 'qualquer' });
    assert.equal((await tec('GET', `/api/admin/actions/${a4.id}`)).data.status, 'falhou');
  } finally { s.close(); }
});

test('banco antigo ganha a coluna quick_services e a tabela quick_actions sem perder as redes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-mig-'));
  const db1 = openDb(dir);
  db1.exec('ALTER TABLE networks DROP COLUMN quick_services');
  db1.exec('DROP TABLE quick_actions');
  db1.prepare("INSERT INTO networks (name, display_name, password_hash, hs_user_id) VALUES ('velha', 'Velha', 'x', '9')").run();
  db1.close();
  const db2 = openDb(dir);
  assert.equal(db2.prepare("SELECT quick_services FROM networks WHERE name = 'velha'").get().quick_services, '');
  assert.ok(db2.prepare("SELECT name FROM sqlite_master WHERE name = 'quick_actions'").get());
  db2.close();
});

test('tela: botão Ações, diálogo e campo de serviços na configuração da rede', () => {
  const pub = path.join(import.meta.dirname, '..', 'public');
  const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8');
  const js = fs.readFileSync(path.join(pub, 'static', 'admin.js'), 'utf8');
  assert.match(html, /id="dlgActions"/);
  assert.match(html, /id="nfServices"/);
  assert.match(js, /data-qa=/);
  assert.match(js, /quickServices: \$\('#nfServices'\)\.value/);
});
