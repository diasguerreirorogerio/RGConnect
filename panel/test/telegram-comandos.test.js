// Consultar pelo Telegram: /offline, /ajuda, /status e /comandos respondem só a quem aprova, só no chat dos avisos, e só leem.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotifier } from '../src/notifier.js';
import { parseCommand } from '../src/telegram-commands.js';
import { startServer } from './helpers.js';

const SENHA = 'senha-da-rede-1';
const CHAT = '-100123';
const APROVADOR = 555111;
const OUTRO = 999000;

function telegramFalso() {
  const calls = [];
  const fila = [];
  const fetchImpl = async (url, init) => {
    const method = url.split('/').pop();
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    const result = method === 'getUpdates' ? fila.splice(0) : { message_id: calls.length };
    return { ok: true, text: async () => JSON.stringify({ ok: true, result }) };
  };
  let id = 1;
  const escreve = (text, { from = APROVADOR, chat = CHAT } = {}) => fila.push({
    update_id: id++, message: { message_id: 40 + id, text, chat: { id: Number(chat) }, from: { id: from, username: `u${from}` } },
  });
  return { calls, fila, fetchImpl, escreve, respostas: () => calls.filter((c) => c.method === 'sendMessage') };
}

async function cenario({ approvers = String(APROVADOR) } = {}) {
  const tg = telegramFalso();
  const notifier = createNotifier({ token: 'T', chatId: CHAT, fetchImpl: tg.fetchImpl });
  let agora = Date.parse('2026-12-24T12:00:00Z');
  const s = await startServer({ TELEGRAM_APPROVER_IDS: approvers }, { notifier, now: () => agora });
  s.avancar = (ms) => { agora += ms; };
  await s.login();
  const loja = (await s.req('POST', '/api/admin/networks', { name: 'loja', displayName: 'Loja <Centro>', password: SENHA })).data;
  await s.req('POST', '/api/admin/networks', { name: 'outra', displayName: 'Outra', password: SENHA });
  await s.req('POST', '/api/admin/networks', { name: 'tecnicos', displayName: 'Técnicos', password: SENHA, isSupport: true });
  const entra = async (rede, nome) => {
    const r = await s.req('POST', '/api/join', { network: rede, password: SENHA, hostname: nome }, { admin: false });
    const node = s.hs._registerWithKey(r.data.authKey, nome);
    return { node, ip: node.ipAddresses.find((x) => x.includes('.')) };
  };
  const caixa = await entra('loja', 'caixa');
  const gerencia = await entra('loja', 'gerencia');
  const vizinho = await entra('outra', 'vizinho');
  const ap = s.parts.approver;
  const roda = async () => { tg.calls.length = 0; await ap.pollOnce(0); return tg.respostas(); };
  return { s, tg, loja, caixa, gerencia, vizinho, ap, roda };
}

test('parseCommand: aceita /cmd e /cmd@Bot, recusa o resto', () => {
  assert.equal(parseCommand('/offline'), 'offline');
  assert.equal(parseCommand(' /ajuda@MeuBot_bot agora'), 'ajuda');
  assert.equal(parseCommand('/status extra'), 'status');
  for (const x of ['offline', 'oi /offline', '/', '/Offline', '/offline!', '', null]) assert.equal(parseCommand(x), null, String(x));
});

test('/offline lista as máquinas offline por loja, escapado; sem nenhuma, diz que está tudo bem', async () => {
  const { s, tg, caixa, vizinho, roda } = await cenario();
  try {
    tg.escreve('/offline');
    let r = await roda();
    assert.equal(r.length, 1);
    assert.equal(r[0].body.text, '✅ Nenhuma máquina offline agora.');

    caixa.node.online = false; vizinho.node.online = false;
    tg.escreve('/offline@RGConnectBot');
    r = await roda();
    const t = r[0].body;
    assert.equal(t.parse_mode, 'HTML');
    assert.equal(String(t.chat_id), CHAT);
    assert.ok(t.reply_to_message_id, 'responde à mensagem do comando');
    assert.match(t.text, /<b>2<\/b> máquina\(s\) offline/);
    assert.match(t.text, /<b>Loja &lt;Centro&gt;<\/b> \(1 de 2\): caixa/);
    assert.match(t.text, /<b>Outra<\/b> \(1 de 1\): vizinho/);
    assert.doesNotMatch(t.text, /gerencia/);
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.match(audit, /telegram_command/);
  } finally { s.close(); }
});

test('/ajuda mostra os pedidos em aberto com o texto escapado; os resolvidos somem', async () => {
  const { s, tg, caixa, roda } = await cenario();
  try {
    tg.escreve('/ajuda');
    assert.equal((await roda())[0].body.text, '✅ Nenhum pedido de ajuda em aberto.');
    await s.req('POST', '/api/app/help', { ip: caixa.ip, text: 'impressora <b>parou</b>' }, { admin: false });
    tg.escreve('/ajuda');
    const txt = (await roda())[0].body.text;
    assert.match(txt, /<b>1<\/b> pedido\(s\) de ajuda em aberto/);
    assert.match(txt, /<b>caixa<\/b> \(Loja &lt;Centro&gt;\), há 0 min: impressora &lt;b&gt;parou&lt;\/b&gt;/);
    const id = (await s.req('GET', '/api/admin/help')).data.requests[0].id;
    await s.req('POST', `/api/admin/help/${id}/done`);
    tg.escreve('/ajuda');
    assert.equal((await roda())[0].body.text, '✅ Nenhum pedido de ajuda em aberto.');
  } finally { s.close(); }
});

test('/status resume as lojas (sem a rede de suporte) e avisa loja inteira offline; /comandos lista', async () => {
  const { tg, s, caixa, gerencia, roda } = await cenario();
  try {
    caixa.node.online = false; gerencia.node.online = false;
    tg.escreve('/status');
    const txt = (await roda())[0].body.text;
    assert.match(txt, /<b>2<\/b> loja\(s\), <b>1<\/b> de 3 máquinas online/);
    assert.match(txt, /Loja inteira offline: Loja &lt;Centro&gt;/);
    tg.escreve('/comandos');
    const lista = (await roda())[0].body.text;
    for (const c of ['/offline', '/ajuda', '/status']) assert.ok(lista.includes(c), c);
  } finally { s.close(); }
});

test('quem não aprova, ou outro chat, não recebe resposta (fica no registro); comando desconhecido e texto comum são ignorados', async () => {
  const { s, tg, roda } = await cenario();
  try {
    tg.escreve('/offline', { from: OUTRO });
    tg.escreve('/offline', { chat: '777' });
    tg.escreve('/remover caixa');
    tg.escreve('bom dia /offline');
    assert.equal((await roda()).length, 0);
    const audit = JSON.stringify((await s.req('GET', '/api/admin/audit')).data);
    assert.equal((audit.match(/telegram_command_denied/g) || []).length, 2);
  } finally { s.close(); }
});

test('no máximo 10 comandos por minuto por pessoa', async () => {
  const { s, tg, roda } = await cenario();
  try {
    for (let i = 0; i < 12; i++) tg.escreve('/status');
    assert.equal((await roda()).length, 10);
    s.avancar(61e3);
    tg.escreve('/status');
    assert.equal((await roda()).length, 1);
  } finally { s.close(); }
});

test('os comandos só leem: nada muda no painel nem no Headscale', async () => {
  const { s, tg, caixa, roda } = await cenario();
  try {
    caixa.node.online = false;
    const antes = JSON.stringify((await s.req('GET', '/api/admin/networks')).data);
    const nodes = (await s.hs.listNodes()).length;
    for (const c of ['/offline', '/ajuda', '/status', '/comandos']) tg.escreve(c);
    await roda();
    assert.equal(JSON.stringify((await s.req('GET', '/api/admin/networks')).data), antes);
    assert.equal((await s.hs.listNodes()).length, nodes);
  } finally { s.close(); }
});

test('sem aprovadores, os comandos ficam desligados', async () => {
  const { s, tg, ap } = await cenario({ approvers: '' });
  try {
    assert.equal(ap.enabled, false);
    tg.escreve('/offline');
    assert.equal(await ap.handleUpdate(tg.fila[0]), 'ignorado');
  } finally { s.close(); }
});

test('com aprovadores, o painel pede ao Telegram mensagens além dos cliques', async () => {
  const { s, tg, roda } = await cenario();
  try {
    await roda();
    const g = tg.calls.find((c) => c.method === 'getUpdates').body;
    assert.deepEqual(g.allowed_updates, ['callback_query', 'message']);
  } finally { s.close(); }
});
