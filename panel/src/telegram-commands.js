// Consultar pelo Telegram: /offline, /ajuda e /status respondem no grupo dos avisos.
//
// Só consultam, nunca mudam nada. Respondem só a quem está em TELEGRAM_APPROVER_IDS e só no chat de TELEGRAM_CHAT_ID
// (as mesmas pessoas que já aprovam pedidos de entrada pelo Telegram). O que respondem é o que o grupo já recebe nos avisos:
// nome das máquinas, das lojas e o texto dos pedidos de ajuda. Quem não pode recebe silêncio (e fica no registro).
import { escHtml } from './notifier.js';

const MAX_LINES = 40;

/** "/offline@MeuBot arg" -> "offline"; texto que não é comando -> null. */
export function parseCommand(text) {
  const m = /^\/([a-z_]{1,32})(?:@[A-Za-z0-9_]{1,64})?(?:\s|$)/.exec(String(text || '').trim());
  return m ? m[1] : null;
}

function ago(ms, t) {
  if (!Number.isFinite(ms)) return '';
  const min = Math.max(0, Math.floor((t - ms) / 60000));
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `há ${h} h`;
  return `há ${Math.floor(h / 24)} dias`;
}

export const COMMANDS = {
  offline: 'máquinas offline agora, por loja',
  ajuda: 'pedidos de ajuda em aberto',
  status: 'resumo: lojas, máquinas online e pedidos em aberto',
  comandos: 'esta lista',
};

export function createTelegramCommands({ db, hs, helpDesk, now = () => Date.now() }) {
  const networks = () => db.prepare('SELECT name, display_name, is_support FROM networks ORDER BY display_name').all();

  async function byNetwork() {
    const nodes = await hs.listNodes();
    const nets = networks();
    return nets.map((n) => ({ n, nodes: nodes.filter((x) => x.user?.name === n.name) }));
  }

  async function offline() {
    const t = now();
    const groups = (await byNetwork()).map((g) => ({ ...g, off: g.nodes.filter((x) => !x.online) })).filter((g) => g.off.length);
    if (!groups.length) return '✅ Nenhuma máquina offline agora.';
    const total = groups.reduce((a, g) => a + g.off.length, 0);
    const lines = [`🔴 <b>${total}</b> máquina(s) offline agora:`];
    for (const g of groups) {
      const names = g.off.map((x) => {
        const seen = Date.parse(x.lastSeen || '');
        return `${escHtml(x.givenName || x.name)}${Number.isFinite(seen) ? ` (vista ${ago(seen, t)})` : ''}`;
      });
      lines.push(`<b>${escHtml(g.n.display_name)}</b> (${g.off.length} de ${g.nodes.length}): ${names.join(', ')}`);
    }
    return cut(lines);
  }

  function ajuda() {
    const t = now();
    const open = helpDesk.list({ limit: 50 }).filter((r) => !r.handledAt);
    if (!open.length) return '✅ Nenhum pedido de ajuda em aberto.';
    const lines = [`🆘 <b>${open.length}</b> pedido(s) de ajuda em aberto:`];
    for (const r of open) {
      lines.push(`• <b>${escHtml(r.name || r.ip)}</b> (${escHtml(r.network || '?')}), ${ago(Date.parse(r.at), t)}: ${escHtml(r.text)}`);
    }
    lines.push('<i>Marque como resolvido no painel, em Pedidos de ajuda.</i>');
    return cut(lines);
  }

  async function status() {
    const groups = (await byNetwork()).filter((g) => !g.n.is_support);
    const all = groups.flatMap((g) => g.nodes);
    const on = all.filter((x) => x.online).length;
    const whole = groups.filter((g) => g.nodes.length >= 2 && g.nodes.every((x) => !x.online)).map((g) => escHtml(g.n.display_name));
    const lines = [
      `📊 <b>${groups.length}</b> loja(s), <b>${on}</b> de ${all.length} máquinas online.`,
      `Pedidos de ajuda em aberto: <b>${helpDesk.openCount()}</b>.`,
    ];
    if (whole.length) lines.push(`🔴 Loja inteira offline: ${whole.join(', ')}.`);
    return lines.join('\n');
  }

  function comandos() {
    return ['Comandos do RGConnect (só consultam, nunca mudam nada):', ...Object.entries(COMMANDS).map(([c, d]) => `/${c}: ${d}`)].join('\n');
  }

  function cut(lines) {
    if (lines.length <= MAX_LINES) return lines.join('\n');
    return [...lines.slice(0, MAX_LINES), `... e mais ${lines.length - MAX_LINES}. Veja no painel.`].join('\n');
  }

  /** Resposta (HTML do Telegram) para o comando, ou null se não for um comando conhecido. */
  async function run(cmd) {
    if (cmd === 'offline') return offline();
    if (cmd === 'ajuda') return ajuda();
    if (cmd === 'status') return status();
    if (cmd === 'comandos' || cmd === 'start' || cmd === 'help') return comandos();
    return null;
  }

  return { run };
}
