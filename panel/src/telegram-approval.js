// Aprovar ou recusar pedidos de entrada direto pelo Telegram.
//
// O aviso de "pediu para entrar" ganha os botões Aprovar e Recusar. O painel consulta o Telegram (getUpdates,
// sem abrir nenhum endereço novo na internet) e só aceita o clique de quem está em TELEGRAM_APPROVER_IDS,
// no chat configurado em TELEGRAM_CHAT_ID. É opcional e desligado por padrão: sem TELEGRAM_APPROVER_IDS não há botões.
//
// Quem consegue aprovar pelo Telegram tem o mesmo poder de um técnico para pedidos de entrada (e só para isso).
// Esse caminho não passa pelo login nem pelo 2FA do painel: vale a segurança da conta do Telegram da pessoa.
//
// As mesmas pessoas, no mesmo chat, podem consultar com /offline, /ajuda e /status (veja telegram-commands.js).
// Os comandos só leem; quem não está autorizado, ou escreve em outro chat, não recebe resposta.
import { audit } from './db.js';
import { UserError } from './service.js';
import { parseCommand, COMMANDS } from './telegram-commands.js';

/** TELEGRAM_APPROVER_IDS="123456789,987654321" (ids numéricos de usuário do Telegram). */
export function parseApproverIds(value) {
  return new Set(String(value || '').split(/[\s,;]+/).filter((x) => /^\d{1,20}$/.test(x)));
}

const DATA_RE = /^jr:(a|r):(\d{1,12}):(\d{1,12})$/;

const CMD_WINDOW_MS = 60e3;
const CMD_MAX = 10;

export function createApprover({ notifier, svc, db, approverIds = new Set(), commands = null, now = () => Date.now(), log = console }) {
  const enabled = !!(notifier && notifier.enabled && approverIds.size > 0);
  let offset = 0;
  let stopped = false;
  let warnedConflict = false;

  /** Teclado do aviso de pedido de entrada, ou null se a aprovação pelo Telegram não estiver ligada. */
  function keyboard(networkId, requestId) {
    if (!enabled || !Number.isInteger(networkId) || !Number.isInteger(requestId)) return null;
    return {
      inline_keyboard: [[
        { text: '✅ Aprovar', callback_data: `jr:a:${networkId}:${requestId}` },
        { text: '❌ Recusar', callback_data: `jr:r:${networkId}:${requestId}` },
      ]],
    };
  }

  const who = (from) => (from.username ? `@${from.username}` : [from.first_name, from.last_name].filter(Boolean).join(' ') || String(from.id));

  async function answer(cq, text, alert = false) {
    try { await notifier.call('answerCallbackQuery', { callback_query_id: cq.id, text, show_alert: alert }); } catch (e) { log.error(`Telegram: ${e.message}`); }
  }

  async function finish(cq, footer) {
    // troca o texto (sem os botões) para ninguém decidir duas vezes
    try {
      await notifier.call('editMessageText', {
        chat_id: cq.message.chat.id, message_id: cq.message.message_id,
        text: `${cq.message.text || ''}\n\n${footer}`, disable_web_page_preview: true,
      });
    } catch (e) { log.error(`Telegram: ${e.message}`); }
  }

  const cmdHits = new Map();   // id do Telegram -> horários dos últimos comandos
  function cmdAllowed(id) {
    const t = now();
    const list = (cmdHits.get(id) || []).filter((x) => t - x < CMD_WINDOW_MS);
    if (list.length >= CMD_MAX) { cmdHits.set(id, list); return false; }
    list.push(t);
    cmdHits.set(id, list);
    if (cmdHits.size > 1000) for (const [k, v] of cmdHits) if (!v.some((x) => t - x < CMD_WINDOW_MS)) cmdHits.delete(k);
    return true;
  }

  /** Comando escrito no chat (/offline, /ajuda, /status): responde só a quem pode, só no chat dos avisos. */
  async function handleMessage(msg) {
    if (!enabled || !commands || !msg || typeof msg.text !== 'string') return 'ignorado';
    const cmd = parseCommand(msg.text);
    if (!cmd || !(cmd in COMMANDS || cmd === 'start' || cmd === 'help')) return 'ignorado';
    const inChat = String(msg.chat && msg.chat.id) === String(notifier.chatId);
    if (!inChat || !msg.from || !approverIds.has(String(msg.from.id))) {
      audit(db, { actor: `telegram:${msg.from ? msg.from.id : '?'}`, action: 'telegram_command_denied', detail: { command: cmd, chat: inChat ? 'avisos' : 'outro' } });
      return 'negado';
    }
    if (!cmdAllowed(String(msg.from.id))) return 'limite';
    const html = await commands(cmd);
    if (!html) return 'ignorado';
    audit(db, { actor: `telegram:${who(msg.from)}`, action: 'telegram_command', detail: { command: cmd } });
    await notifier.call('sendMessage', {
      chat_id: msg.chat.id, text: html, parse_mode: 'HTML', disable_web_page_preview: true,
      reply_to_message_id: msg.message_id, allow_sending_without_reply: true,
    });
    return 'respondido';
  }

  /** Processa uma atualização do Telegram: cliques de botão deste painel e comandos de consulta. */
  async function handleUpdate(update) {
    if (update && update.message) return handleMessage(update.message);
    const cq = update && update.callback_query;
    if (!cq || typeof cq.data !== 'string') return 'ignorado';
    const m = DATA_RE.exec(cq.data);
    if (!m) return 'ignorado';
    // o botão precisa estar numa mensagem do chat configurado e ter sido clicado por alguém autorizado
    const inChat = cq.message && String(cq.message.chat && cq.message.chat.id) === String(notifier.chatId);
    if (!inChat || !cq.from || !approverIds.has(String(cq.from.id))) {
      audit(db, { actor: `telegram:${cq.from ? cq.from.id : '?'}`, action: 'telegram_denied', detail: { data: cq.data } });
      await answer(cq, 'Você não tem permissão para aprovar pedidos.', true);
      return 'negado';
    }
    const approve = m[1] === 'a';
    const networkId = Number(m[2]);
    const requestId = Number(m[3]);
    const actor = `telegram:${who(cq.from)}`;
    try {
      const r = svc.decideJoinRequest(networkId, requestId, approve, actor);
      audit(db, { actor, action: approve ? 'join_approve' : 'join_reject', detail: { network: String(networkId), hostname: r.hostname, via: 'telegram' } });
      await answer(cq, approve ? 'Aprovado.' : 'Recusado.');
      await finish(cq, approve ? `✅ Aprovado por ${who(cq.from)}` : `❌ Recusado por ${who(cq.from)}`);
      return approve ? 'aprovado' : 'recusado';
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      await answer(cq, e.message, true);
      await finish(cq, `ℹ️ ${e.message}`);
      return 'ja-decidido';
    }
  }

  /** Uma consulta ao Telegram (espera até ~25 s por cliques novos). Retorna quantas atualizações processou. */
  async function pollOnce(waitSeconds = 25) {
    const updates = await notifier.call('getUpdates', {
      offset, timeout: waitSeconds, allowed_updates: commands ? ['callback_query', 'message'] : ['callback_query'],
    }, (waitSeconds + 10) * 1000);
    for (const u of updates || []) {
      offset = Math.max(offset, Number(u.update_id) + 1);
      try { await handleUpdate(u); } catch (e) { log.error(`Telegram: falha ao tratar uma atualização: ${e.message}`); }
    }
    return (updates || []).length;
  }

  async function loop() {
    let failures = 0;
    while (!stopped) {
      try {
        await pollOnce();
        failures = 0;
      } catch (e) {
        if (stopped) return;
        failures += 1;
        if (e.status === 409 && !warnedConflict) {
          warnedConflict = true;
          log.error('Telegram: outro programa ou um webhook já recebe as atualizações deste bot. Os botões de aprovação só funcionam com o getUpdates livre (remova o webhook do bot).');
        } else if (e.status !== 409) {
          log.error(`Telegram (aprovação): ${e.message}`);
        }
        await new Promise((r) => { const t = setTimeout(r, Math.min(60, 5 * failures) * 1000); t.unref(); });
      }
    }
  }

  return {
    enabled,
    keyboard,
    handleUpdate,
    pollOnce,
    start() { if (enabled && !stopped) { stopped = false; loop(); } },
    stop() { stopped = true; },
  };
}
