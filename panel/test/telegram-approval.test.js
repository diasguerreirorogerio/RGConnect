import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier } from '../src/notifier.js';
import { parseApproverIds } from '../src/telegram-approval.js';
import { startServer } from './helpers.js';

const SENHA = 'senha-da-rede-1';
const CHAT = '-100123';          // grupo da equipe
const APROVADOR = 555111;
const OUTRO = 999000;

// Telegram falso: registra as chamadas e devolve atualizações combinadas
function telegramFalso() {
  const calls = [];
  const filaUpdates = [];
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    const result = method === 'getUpdates' ? filaUpdates.splice(0) : true;
    return { ok: true, text: async () => JSON.stringify({ ok: true, result }) };
  };
  const clique = (updateId, { data, from = APROVADOR, chat = CHAT, text = '🔔 pc-novo pediu para entrar na rede loja.' }) => ({
    update_id: updateId,
    callback_query: { id: `cb${updateId}`, data, from: { id: from, username: `u${from}` }, message: { message_id: 7, chat: { id: Number(chat) }, text } },
  });
  return { calls, filaUpdates, fetchImpl, clique, of: (m) => calls.filter((c) => c.method === m) };
}

async function cenario({ approvers = String(APROVADOR), requireApproval = true } = {}) {
  const tg = telegramFalso();
  const notifier = createNotifier({ token: 'T', chatId: CHAT, fetchImpl: tg.fetchImpl });
  const s = await startServer({ TELEGRAM_APPROVER_IDS: approvers }, { notifier });
  await s.login();
  const net = (await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA, requireApproval })).data;
  const pedido = async (host = 'pc-novo') => {
    const r = await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: host }, { admin: false });
    return r.data;
  };
  return { s, tg, notifier, net, pedido };
}

test('parseApproverIds aceita só ids numéricos', () => {
  assert.deepEqual([...parseApproverIds('123, 456;789  abc -5 1.5')], ['123', '456', '789']);
  assert.equal(parseApproverIds('').size, 0);
  assert.equal(parseApproverIds(undefined).size, 0);
});

test('o aviso do pedido traz os botões quando há aprovadores; sem aprovadores, não', async () => {
  const com = await cenario();
  try {
    const p = await com.pedido();
    assert.equal(p.pending, true);
    const msg = com.tg.of('sendMessage').at(-1).body;
    assert.match(msg.text, /pc-novo.*pediu para entrar/s);
    const botoes = msg.reply_markup.inline_keyboard[0];
    assert.deepEqual(botoes.map((b) => b.callback_data), [`jr:a:${com.net.id}:${p.requestId}`, `jr:r:${com.net.id}:${p.requestId}`]);
  } finally { com.s.close(); }

  const sem = await cenario({ approvers: '' });
  try {
    await sem.pedido();
    const msg = sem.tg.of('sendMessage').at(-1).body;
    assert.equal(msg.reply_markup, undefined, 'desligado por padrão: sem botões');
    assert.match(msg.text, /Aprove em /);
  } finally { sem.s.close(); }
});

test('aprovador autorizado aprova pelo botão: pedido aprovado, auditoria e mensagem sem botões', async () => {
  const { s, tg, net, pedido } = await cenario();
  try {
    const p = await pedido();
    tg.filaUpdates.push(tg.clique(1, { data: `jr:a:${net.id}:${p.requestId}` }));
    const { approver } = s.parts;
    assert.equal(await approver.pollOnce(0), 1);
    // o cliente que aguarda recebe a chave
    const st = await fetch(`${s.base}/api/join/requests/${p.requestId}`, { headers: { 'X-Join-Token': p.token } });
    assert.equal(st.status, 200);
    assert.ok((await st.json()).authKey);
    assert.equal(tg.of('answerCallbackQuery').at(-1).body.text, 'Aprovado.');
    const ed = tg.of('editMessageText').at(-1).body;
    assert.match(ed.text, /✅ Aprovado por @u555111/);
    assert.equal(ed.reply_markup, undefined, 'a mensagem editada não tem mais botões');
    const audit = (await s.req('GET', '/api/admin/audit')).data.find((a) => a.action === 'join_approve');
    assert.equal(audit.actor, 'telegram:@u555111');
    assert.equal(JSON.parse(audit.detail).via, 'telegram');
    // a próxima consulta continua do ponto certo (offset)
    await approver.pollOnce(0);
    assert.equal(tg.of('getUpdates').at(-1).body.offset, 2);
  } finally { s.close(); }
});

test('recusar pelo botão recusa o pedido', async () => {
  const { s, tg, net, pedido } = await cenario();
  try {
    const p = await pedido();
    tg.filaUpdates.push(tg.clique(1, { data: `jr:r:${net.id}:${p.requestId}` }));
    await s.parts.approver.pollOnce(0);
    const st = await fetch(`${s.base}/api/join/requests/${p.requestId}`, { headers: { 'X-Join-Token': p.token } });
    assert.equal(st.status, 403);
    assert.match(tg.of('editMessageText').at(-1).body.text, /❌ Recusado/);
  } finally { s.close(); }
});

test('quem não está na lista de aprovadores não decide nada', async () => {
  const { s, tg, net, pedido } = await cenario();
  try {
    const p = await pedido();
    tg.filaUpdates.push(tg.clique(1, { data: `jr:a:${net.id}:${p.requestId}`, from: OUTRO }));
    await s.parts.approver.pollOnce(0);
    assert.match(tg.of('answerCallbackQuery').at(-1).body.text, /não tem permissão/);
    assert.equal(tg.of('editMessageText').length, 0, 'não mexe na mensagem');
    assert.equal(s.parts.svc.listJoinRequests(net.id).length, 1, 'o pedido continua pendente');
    const negado = (await s.req('GET', '/api/admin/audit')).data.find((a) => a.action === 'telegram_denied');
    assert.ok(negado);
  } finally { s.close(); }
});

test('clique em mensagem de outro chat é recusado, mesmo de um aprovador', async () => {
  const { s, tg, net, pedido } = await cenario();
  try {
    const p = await pedido();
    tg.filaUpdates.push(tg.clique(1, { data: `jr:a:${net.id}:${p.requestId}`, chat: '4242' }));
    await s.parts.approver.pollOnce(0);
    assert.equal(s.parts.svc.listJoinRequests(net.id).length, 1);
    assert.equal(tg.of('editMessageText').length, 0);
  } finally { s.close(); }
});

test('dados de botão inválidos ou de outra rede são ignorados ou recusados', async () => {
  const { s, tg, net, pedido } = await cenario();
  try {
    const p = await pedido();
    for (const data of ['jr:a:x:1', 'jr:z:1:1', `jr:a:${net.id}`, 'outra-coisa', `jr:a:${net.id + 99}:${p.requestId}`]) {
      tg.filaUpdates.push(tg.clique(tg.calls.length + 1, { data }));
      await s.parts.approver.pollOnce(0);
    }
    assert.equal(s.parts.svc.listJoinRequests(net.id).length, 1, 'nenhum deles aprovou o pedido');
  } finally { s.close(); }
});

test('segundo clique (já decidido) e pedido expirado respondem com aviso, sem decidir de novo', async () => {
  const { s, tg, net, pedido } = await cenario();
  try {
    const p = await pedido();
    const data = `jr:a:${net.id}:${p.requestId}`;
    tg.filaUpdates.push(tg.clique(1, { data }), tg.clique(2, { data }));
    await s.parts.approver.pollOnce(0);
    const respostas = tg.of('answerCallbackQuery').map((c) => c.body.text);
    assert.equal(respostas[0], 'Aprovado.');
    assert.match(respostas[1], /já decidido/);

    // expirado: envelhece o pedido 25 horas
    const p2 = await pedido('pc-antigo');
    s.parts.db.prepare("UPDATE join_requests SET created_at = datetime('now', '-25 hours') WHERE id = ?").run(p2.requestId);
    tg.filaUpdates.push(tg.clique(3, { data: `jr:a:${net.id}:${p2.requestId}` }));
    await s.parts.approver.pollOnce(0);
    assert.match(tg.of('answerCallbackQuery').at(-1).body.text, /expirou/);
    const st = await fetch(`${s.base}/api/join/requests/${p2.requestId}`, { headers: { 'X-Join-Token': p2.token } });
    assert.notEqual(st.status, 200, 'pedido expirado não vira entrada');
  } finally { s.close(); }
});
