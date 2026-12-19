// Avisos pelo Telegram. Configure no .env:
//   TELEGRAM_BOT_TOKEN  token do bot criado com o @BotFather
//   TELEGRAM_CHAT_ID    id da conversa ou do grupo que recebe os avisos
import { pausedUntilMs } from './alert-pause.js';

export const escHtml = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

/** Texto puro de uma mensagem HTML do Telegram (para o histórico). */
export const plainText = (html) => String(html ?? '').replace(/<[^>]*>/g, '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function createNotifier({ token, chatId, fetchImpl = fetch, log = console }) {
  const enabled = !!(token && chatId);
  const sent = [];
  let listener = null;
  /** O painel registra aqui quem guarda o histórico: { kind, ok, text, error }. Nunca derruba um envio. */
  const setListener = (fn) => { listener = fn; };
  const record = (r) => { try { if (listener) listener(r); } catch (e) { log.error(`Histórico de avisos: ${e.message}`); } };
  // o token nunca pode aparecer em mensagem de erro guardada
  const scrub = (t) => (token ? String(t).split(token).join('***') : String(t));

  async function send(html, { replyMarkup, kind = 'aviso' } = {}) {
    if (!enabled) return false;
    const text = plainText(html);
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const body = await res.text();
        log.error(`Telegram respondeu ${res.status}: ${body.slice(0, 200)}`);
        let desc = body;
        try { desc = JSON.parse(body).description || body; } catch { /* corpo que não é JSON */ }
        record({ kind, ok: false, text, error: scrub(`HTTP ${res.status}: ${String(desc).slice(0, 160)}`) });
        return false;
      }
      sent.push(html);
      record({ kind, ok: true, text });
      return true;
    } catch (e) {
      log.error(`Falha ao enviar aviso pelo Telegram: ${e.message}`);
      record({ kind, ok: false, text, error: scrub(e.message).slice(0, 200) });
      return false;
    }
  }

  /** Confere que o token e a rede funcionam (getMe), sem mandar mensagem nenhuma ao chat. Entra no histórico. */
  async function check() {
    if (!enabled) return false;
    try {
      await call('getMe');
      record({ kind: 'verificacao', ok: true, text: 'Conexão com o Telegram verificada' });
      return true;
    } catch (e) {
      record({ kind: 'verificacao', ok: false, text: 'Conexão com o Telegram verificada', error: scrub(e.message).slice(0, 200) });
      return false;
    }
  }

  /** Chamada genérica à API de bots do Telegram (getUpdates, answerCallbackQuery, editMessageText...). Retorna o campo "result". */
  async function call(method, payload = {}, timeoutMs = 10000) {
    const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { /* resposta fora do padrão */ }
    if (!res.ok || data.ok === false) {
      const err = new Error(`Telegram ${method}: ${data.description || res.status}`);
      err.status = res.status;
      throw err;
    }
    return data.result;
  }

  return { enabled, send, call, check, setListener, sent, chatId };
}

/**
 * Acompanha as máquinas e avisa quando:
 *  - uma máquina nova aparece em qualquer rede;
 *  - uma máquina de rede com "avisar offline" fica offline por mais de N minutos, e quando volta.
 * Máquinas da mesma rede que caem (ou voltam) quase juntas viram UM aviso só. Quando todas as máquinas
 * de uma rede (2 ou mais) estão offline, o aviso diz que a rede inteira caiu (queda de internet ou de energia no local).
 */
export const GROUP_GRACE_MS = 2 * 60000; // quem caiu até 2 min depois da primeira entra no mesmo aviso
const MAX_NAMES = 10;

/** "a, b e c" (no máximo 10 nomes, depois "e mais N"). */
function nameList(names) {
  const shown = names.slice(0, MAX_NAMES).map((n) => `<b>${escHtml(n)}</b>`);
  const rest = names.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} e mais ${rest}`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} e ${shown.at(-1)}` : shown.join('');
}

export function createMonitor({ hs, db, notifier, offlineMinutes = 10, now = () => Date.now(), log = console }) {
  const state = new Map(); // id -> { online, offlineSince, alerted }
  let initialized = false;

  // O estado fica no banco: depois de reiniciar o painel, quem já estava offline continua
  // contando o tempo e não é avisado de novo, e quem ficou offline durante o reinício ainda gera aviso.
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_state (
    node_id TEXT PRIMARY KEY, online INTEGER NOT NULL, offline_since INTEGER, alerted INTEGER NOT NULL DEFAULT 0
  )`);
  for (const r of db.prepare('SELECT * FROM monitor_state').all()) {
    state.set(r.node_id, { online: !!r.online, offlineSince: r.offline_since, alerted: !!r.alerted });
  }
  if (state.size) initialized = true; // já houve uma leitura antes: máquina nova de verdade deve avisar

  function saveState() {
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM monitor_state');
      const ins = db.prepare('INSERT INTO monitor_state (node_id, online, offline_since, alerted) VALUES (?, ?, ?, ?)');
      for (const [id, s] of state) ins.run(id, s.online ? 1 : 0, s.offlineSince, s.alerted ? 1 : 0);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  let running = false;
  /** Uma leitura por vez: se a anterior ainda não terminou (Telegram lento), esta é pulada. */
  async function tick() {
    if (running) return;
    running = true;
    try { await runTick(); } finally { running = false; }
  }

  async function runTick() {
    if (!notifier.enabled) return;
    let nodes;
    try { nodes = await hs.listNodes(); } catch (e) { log.error(`Monitor: ${e.message}`); return; }
    const nets = new Map(db.prepare('SELECT name, display_name, notify_offline, alerts_paused_until FROM networks').all().map((n) => [n.name, n]));
    const t = now();
    const limit = offlineMinutes * 60000;
    const seen = new Set();
    // por rede: total de máquinas, quantas offline, quem está offline e quem voltou nesta leitura
    const perNet = new Map();
    const bucket = (net) => {
      if (!perNet.has(net.name)) perNet.set(net.name, { net, total: 0, offline: 0, down: [], back: [] });
      return perNet.get(net.name);
    };

    for (const node of nodes) {
      const id = String(node.id);
      seen.add(id);
      const net = nets.get(node.user?.name);
      if (!net) continue;
      const name = node.givenName || node.name;
      const ip = (node.ipAddresses || []).find((x) => x.includes('.')) || '';
      const online = !!node.online;
      const b = bucket(net);
      b.total += 1;
      if (!online) b.offline += 1;
      let s = state.get(id);

      if (!s) {
        s = { online, offlineSince: online ? null : t, alerted: !online };
        state.set(id, s);
        if (initialized) {
          await notifier.send(`🖥️ <b>${escHtml(name)}</b> entrou na rede <b>${escHtml(net.display_name)}</b> (${escHtml(ip)})`, { kind: 'maquina_nova' });
        }
        continue;
      }

      if (online) {
        if (s.alerted) b.back.push(name);
        s.online = true; s.offlineSince = null; s.alerted = false;
      } else {
        if (s.online) { s.online = false; s.offlineSince = t; }
        b.down.push({ s, name });
      }
    }

    for (const b of perNet.values()) {
      if (!b.net.notify_offline) continue;
      if (pausedUntilMs(b.net, t) !== null) {
        // pausada: conta como avisado (para não chegar tudo quando a pausa acabar) e não manda nada
        for (const d of b.down) if (t - d.s.offlineSince >= limit - GROUP_GRACE_MS) d.s.alerted = true;
        continue;
      }
      const rede = escHtml(b.net.display_name);
      const wholeDown = b.total >= 2 && b.offline === b.total;

      if (b.back.length === 1) {
        await notifier.send(`✅ <b>${escHtml(b.back[0])}</b> (${rede}) voltou a ficar online`, { kind: 'online' });
      } else if (b.back.length > 1) {
        if (b.offline === 0) {
          await notifier.send(`✅ A rede <b>${rede}</b> voltou: ${b.back.length} máquinas estão online de novo (${nameList(b.back)})`, { kind: 'online_rede' });
        } else {
          await notifier.send(`✅ ${b.back.length} máquinas da rede <b>${rede}</b> voltaram a ficar online: ${nameList(b.back)}`, { kind: 'online' });
        }
      }

      const due = b.down.filter((d) => !d.s.alerted && t - d.s.offlineSince >= limit);
      if (!due.length) continue;
      // quem caiu quase junto (até 2 min depois) vai no mesmo aviso, em vez de gerar outro daqui a pouco
      const group = b.down.filter((d) => !d.s.alerted && t - d.s.offlineSince >= limit - GROUP_GRACE_MS)
        .sort((x, y) => x.s.offlineSince - y.s.offlineSince);
      for (const d of group) d.s.alerted = true;
      const mins = Math.floor((t - group[0].s.offlineSince) / 60000);
      if (wholeDown) {
        const todos = b.down.sort((x, y) => x.s.offlineSince - y.s.offlineSince).map((d) => d.name);
        await notifier.send(`🔴 A rede <b>${rede}</b> está inteira offline: as ${b.total} máquinas estão sem conexão há ${mins} min (${nameList(todos)}). `
          + 'Pode ser queda de internet ou de energia no local.', { kind: 'offline_rede' });
      } else if (group.length === 1) {
        await notifier.send(`⚠️ <b>${escHtml(group[0].name)}</b> (${rede}) está offline há ${mins} min`, { kind: 'offline' });
      } else {
        await notifier.send(`⚠️ ${group.length} máquinas da rede <b>${rede}</b> estão offline há ${mins} min: ${nameList(group.map((d) => d.name))}`, { kind: 'offline' });
      }
    }

    for (const id of [...state.keys()]) if (!seen.has(id)) state.delete(id);
    initialized = true;
    saveState();
  }

  const safeTick = () => tick().catch((e) => log.error(`Monitor: ${e.message}`));

  let timer = null;
  return {
    tick,
    start(intervalMs = 60000) {
      if (!notifier.enabled || timer) return;
      timer = setInterval(safeTick, intervalMs);
      timer.unref();
      safeTick();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
