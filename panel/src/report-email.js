// Relatório mensal por e-mail para o cliente: cada rede pode ter até 20 e-mails que recebem, todo dia 1º a partir das 8h
// (horário de Brasília), o relatório do mês anterior na versão do cliente (números, sem o texto dos pedidos de ajuda nem os nomes
// de quem acessou). Só administradores configuram e mandam na hora. Precisa do SMTP configurado no .env (veja src/email.js).
import { escHtml } from './notifier.js';
import { parseEmails } from './email.js';
import { monthlyReport } from './monthly-report.js';

const BRT_OFFSET_MS = 3 * 3600e3;     // Brasília: UTC-3 (sem horário de verão desde 2019)
const SEND_HOUR = 8;
const LATE_DAYS = 3;                  // painel fora do ar no dia 1º: ainda manda até o dia 3
const STATE_KEY = 'report_email_month';

export class ReportEmailError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
export const monthName = (m) => { const [y, mo] = String(m).split('-'); return `${MESES[Number(mo) - 1] || ''} de ${y}`; };
const pct = (p) => (p === null || p === undefined ? 'sem medição' : `${Number(p).toLocaleString('pt-BR')}%`);
const dur = (sec) => {
  const m = Math.round(Number(sec) / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} dias e ${h % 24} h`;
};

/** Mês anterior ao instante t, no horário de Brasília (AAAA-MM). */
export function previousMonth(t) {
  const d = new Date(t - BRT_OFFSET_MS);
  const y = d.getUTCMonth() === 0 ? d.getUTCFullYear() - 1 : d.getUTCFullYear();
  const m = d.getUTCMonth() === 0 ? 12 : d.getUTCMonth();
  return `${y}-${String(m).padStart(2, '0')}`;
}

/** Texto e HTML do e-mail a partir do relatório (versão do cliente). */
export function reportEmailContent(r, { publicUrl, networkId }) {
  const nome = r.network.displayName;
  const subject = `Relatório de ${monthName(r.month)}: ${nome}`;
  const a = r.availability;
  const link = `${publicUrl}/relatorio?rede=${networkId}&mes=${r.month}`;
  const linhas = a.machines.map((m) => `- ${m.name}: ${pct(m.pct)}${m.pct === null ? '' : `, ${m.drops} queda(s)`}`);
  const ajuda = r.help.total === 0 ? 'Nenhum pedido de ajuda no mês.' : `${r.help.total} pedido(s) de ajuda: ${r.help.resolved} resolvido(s) e ${r.help.open} em aberto.`;
  const acessos = r.sessions.count === 0 ? 'Nenhum acesso de suporte informado no mês.' : `${r.sessions.count} acesso(s) de suporte, somando ${dur(r.sessions.seconds)}.`;
  const text = [
    `${nome}: relatório de ${monthName(r.month)}`, '',
    `Disponibilidade: ${pct(a.pct)} (${a.drops} queda(s) no total).`,
    ...linhas, '', ajuda, acessos, '',
    `Relatório completo no painel: ${link}`,
  ].join('\n');
  const tr = a.machines.map((m) => `<tr><td style="padding:4px 12px 4px 0">${escHtml(m.name)}</td><td style="padding:4px 12px 4px 0">${escHtml(pct(m.pct))}</td>`
    + `<td style="padding:4px 0">${m.pct === null ? '' : escHtml(m.drops)}</td></tr>`).join('');
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;font-size:15px;color:#1d2433">
<h2 style="margin:0 0 4px">${escHtml(nome)}</h2>
<p style="color:#6b7280;margin:0 0 16px">Relatório de ${escHtml(monthName(r.month))}</p>
<p><b>Disponibilidade: ${escHtml(pct(a.pct))}</b> (${escHtml(a.drops)} queda(s) no total)</p>
${tr ? `<table style="border-collapse:collapse"><tr><th align="left">Máquina</th><th align="left">Online</th><th align="left">Quedas</th></tr>${tr}</table>` : ''}
<p>${escHtml(ajuda)}</p>
<p>${escHtml(acessos)}</p>
<p><a href="${escHtml(link)}">Ver o relatório completo no painel</a></p>
<p style="color:#6b7280;font-size:12px">Enviado automaticamente pelo painel RGConnect.</p>
</body></html>`;
  return { subject, text, html };
}

export function createReportEmail({ db, svc, hs, email, publicUrl, now = () => Date.now() }) {
  const getRow = (id) => db.prepare('SELECT id, name, report_emails FROM networks WHERE id = ?').get(Number(id));

  function get(id) {
    const n = getRow(id);
    if (!n) throw new ReportEmailError('Rede não encontrada.', 404);
    return n.report_emails ? n.report_emails.split(',') : [];
  }

  function set(id, text) {
    if (!getRow(id)) throw new ReportEmailError('Rede não encontrada.', 404);
    let list;
    try { list = parseEmails(text); } catch (e) { throw new ReportEmailError(e.message); }
    db.prepare('UPDATE networks SET report_emails = ? WHERE id = ?').run(list.join(','), Number(id));
    return list;
  }

  /** Manda o relatório de um mês de uma rede para os e-mails dela. Retorna { to, sent }. */
  async function sendFor(id, month) {
    if (!email.enabled) throw new ReportEmailError('O e-mail não está configurado no .env (SMTP_HOST e o resto).');
    const to = get(id);
    if (!to.length) throw new ReportEmailError('Esta rede não tem e-mail para o relatório.');
    const net = (await svc.overview()).find((n) => n.id === Number(id));
    if (!net) throw new ReportEmailError('Rede não encontrada.', 404);
    const r = monthlyReport(db, { network: net, nodes: await hs.listNodes(), month, nowMs: now(), staff: false });
    const msg = reportEmailContent(r, { publicUrl, networkId: net.id });
    const sent = await email.sendMessage({ to, ...msg, kind: 'relatorio_mensal' });
    return { to, sent, month: r.month, network: net.name };
  }

  /**
   * Todo dia 1º, a partir das 8h de Brasília (até o dia 3, se o painel estava fora), manda o relatório do mês anterior a todas as
   * redes com e-mail. Uma vez por mês: marca o mês em panel_state mesmo se algum envio falhar (a falha fica em Avisos enviados).
   */
  async function sweep() {
    if (!email.enabled) return [];
    const t = now();
    const brt = new Date(t - BRT_OFFSET_MS);
    if (brt.getUTCDate() > LATE_DAYS || (brt.getUTCDate() === 1 && brt.getUTCHours() < SEND_HOUR)) return [];
    const month = previousMonth(t);
    const done = db.prepare('SELECT value FROM panel_state WHERE key = ?').get(STATE_KEY);
    if (done && done.value === month) return [];
    db.prepare('INSERT INTO panel_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(STATE_KEY, month);
    const results = [];
    for (const n of db.prepare("SELECT id FROM networks WHERE report_emails <> '' ORDER BY id").all()) {
      try { results.push(await sendFor(n.id, month)); } catch (e) { results.push({ id: n.id, error: e.message, sent: false }); }
    }
    return results;
  }

  return { get, set, sendFor, sweep };
}
