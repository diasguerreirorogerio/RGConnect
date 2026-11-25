// Avisos pelo Telegram. Configure no .env:
//   TELEGRAM_BOT_TOKEN  token do bot criado com o @BotFather
//   TELEGRAM_CHAT_ID    id da conversa ou do grupo que recebe os avisos

export const escHtml = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

export function createNotifier({ token, chatId, fetchImpl = fetch, log = console }) {
  const enabled = !!(token && chatId);
  const sent = [];

  async function send(html) {
    if (!enabled) return false;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const body = await res.text();
        log.error(`Telegram respondeu ${res.status}: ${body.slice(0, 200)}`);
        return false;
      }
      sent.push(html);
      return true;
    } catch (e) {
      log.error(`Falha ao enviar aviso pelo Telegram: ${e.message}`);
      return false;
    }
  }

  return { enabled, send, sent };
}

/**
 * Acompanha as máquinas e avisa quando:
 *  - uma máquina nova aparece em qualquer rede;
 *  - uma máquina de rede com "avisar offline" fica offline por mais de N minutos, e quando volta.
 */
export function createMonitor({ hs, db, notifier, offlineMinutes = 10, now = () => Date.now(), log = console }) {
  const state = new Map(); // id -> { online, offlineSince, alerted }
  let initialized = false;

  async function tick() {
    if (!notifier.enabled) return;
    let nodes;
    try { nodes = await hs.listNodes(); } catch (e) { log.error(`Monitor: ${e.message}`); return; }
    const nets = new Map(db.prepare('SELECT name, display_name, notify_offline FROM networks').all().map((n) => [n.name, n]));
    const t = now();
    const seen = new Set();

    for (const node of nodes) {
      const id = String(node.id);
      seen.add(id);
      const net = nets.get(node.user?.name);
      if (!net) continue;
      const name = node.givenName || node.name;
      const ip = (node.ipAddresses || []).find((x) => x.includes('.')) || '';
      const online = !!node.online;
      let s = state.get(id);

      if (!s) {
        s = { online, offlineSince: online ? null : t, alerted: !online };
        state.set(id, s);
        if (initialized) {
          await notifier.send(`🖥️ <b>${escHtml(name)}</b> entrou na rede <b>${escHtml(net.display_name)}</b> (${escHtml(ip)})`);
        }
        continue;
      }

      if (online) {
        if (s.alerted && net.notify_offline) {
          await notifier.send(`✅ <b>${escHtml(name)}</b> (${escHtml(net.display_name)}) voltou a ficar online`);
        }
        s.online = true; s.offlineSince = null; s.alerted = false;
      } else {
        if (s.online) { s.online = false; s.offlineSince = t; }
        const mins = Math.floor((t - s.offlineSince) / 60000);
        if (!s.alerted && net.notify_offline && mins >= offlineMinutes) {
          s.alerted = true;
          await notifier.send(`⚠️ <b>${escHtml(name)}</b> (${escHtml(net.display_name)}) está offline há ${mins} min`);
        }
      }
    }
    for (const id of [...state.keys()]) if (!seen.has(id)) state.delete(id);
    initialized = true;
  }

  let timer = null;
  return {
    tick,
    start(intervalMs = 60000) {
      if (!notifier.enabled || timer) return;
      timer = setInterval(() => { tick(); }, intervalMs);
      timer.unref();
      tick();
    },
    stop() { clearInterval(timer); timer = null; },
  };
}
