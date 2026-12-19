// Pausar avisos de uma loja: por algumas horas (até 7 dias), por exemplo num feriado ou numa manutenção.
//
// Enquanto a pausa vale, os avisos de máquina offline e de volta, de disco e problemas da máquina e de aparelhos da rede local
// dessa loja não são enviados. O estado continua sendo guardado como se o aviso tivesse saído, para não chegar tudo de uma vez
// quando a pausa acabar. Pedido de ajuda, pedido de entrada e máquina nova continuam avisando.
// Quando a pausa acaba (sozinha ou por alguém), sai um aviso só, com o que está fora naquele momento.
import { sqlTime, isoTime } from './sessions-log.js';

export const PAUSE_MAX_HOURS = 168;

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Até quando a pausa vale (ms), ou null se a rede não está pausada agora. */
export function pausedUntilMs(net, t) {
  if (!net || !net.alerts_paused_until) return null;
  const ms = Date.parse(isoTime(net.alerts_paused_until));
  return Number.isFinite(ms) && ms > t ? ms : null;
}

/** A rede não manda avisos de offline, disco e aparelhos agora (desligado na rede ou pausado). */
export function alertsSilent(net, t) {
  return !net || !net.notify_offline || pausedUntilMs(net, t) !== null;
}

const brasilia = (ms) => new Date(ms).toLocaleString('pt-BR', {
  timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
});

export class PauseError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function createAlertPause({ db, hs, alerts, now = () => Date.now(), log = console }) {
  const getNet = (id) => db.prepare('SELECT * FROM networks WHERE id = ?').get(Number(id));

  function pause(id, hours) {
    const n = getNet(id);
    if (!n) throw new PauseError('Rede não encontrada.', 404);
    const h = Number(hours);
    if (!Number.isInteger(h) || h < 1 || h > PAUSE_MAX_HOURS) throw new PauseError(`Informe de 1 a ${PAUSE_MAX_HOURS} horas (7 dias).`);
    const until = now() + h * 3600e3;
    db.prepare('UPDATE networks SET alerts_paused_until = ? WHERE id = ?').run(sqlTime(until), n.id);
    return { name: n.name, displayName: n.display_name, hours: h, until: isoTime(sqlTime(until)), untilText: brasilia(until) };
  }

  /** O que está fora na loja agora, em uma linha (ou ''), para o aviso de quando a pausa acaba. */
  async function whatIsDown(n) {
    const parts = [];
    try {
      const nodes = (await hs.listNodes()).filter((x) => x.user?.name === n.name);
      const off = nodes.filter((x) => !x.online).map((x) => esc(x.givenName || x.name));
      if (nodes.length) parts.push(off.length ? `${off.length} de ${nodes.length} máquinas offline (${off.slice(0, 10).join(', ')}${off.length > 10 ? ', ...' : ''})` : 'todas as máquinas online');
    } catch (e) { log.error(`Pausa de avisos: ${e.message}`); }
    const devs = db.prepare('SELECT name FROM lan_devices WHERE network_id = ? AND down_alerted = 1 ORDER BY id').all(n.id).map((r) => esc(r.name));
    if (devs.length) parts.push(`sem resposta na rede local: ${devs.join(', ')}`);
    return parts.join('; ');
  }

  async function announceEnd(n, who) {
    if (!alerts?.enabled || !n.notify_offline) return null;
    const down = await whatIsDown(n);
    const html = `🔔 ${who ? `<b>${esc(who)}</b> retomou os avisos` : 'Os avisos voltaram'} da loja <b>${esc(n.display_name)}</b>.`
      + (down ? ` Agora: ${down}.` : '');
    try { await alerts.send(html, { kind: 'pausa_avisos' }); } catch (e) { log.error(`Pausa de avisos: ${e.message}`); }
    return html;
  }

  /** Encerra a pausa agora (alguém da equipe). */
  async function resume(id, who) {
    const n = getNet(id);
    if (!n) throw new PauseError('Rede não encontrada.', 404);
    if (pausedUntilMs(n, now()) === null) throw new PauseError('Os avisos desta rede não estão pausados.', 404);
    db.prepare("UPDATE networks SET alerts_paused_until = '' WHERE id = ?").run(n.id);
    await announceEnd(n, who);
    return { name: n.name, displayName: n.display_name };
  }

  /** Roda a cada minuto: pausas vencidas são limpas e avisadas. Devolve as redes [{ name, display }]. */
  async function sweep() {
    const t = sqlTime(now());
    const ended = db.prepare("SELECT * FROM networks WHERE alerts_paused_until != '' AND alerts_paused_until <= ?").all(t);
    for (const n of ended) {
      db.prepare("UPDATE networks SET alerts_paused_until = '' WHERE id = ?").run(n.id);
      await announceEnd(n, null);
    }
    return ended.map((n) => ({ name: n.name, display: n.display_name }));
  }

  return { pause, resume, sweep };
}
