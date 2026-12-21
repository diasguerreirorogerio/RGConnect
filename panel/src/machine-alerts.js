// Avisos de problema numa máquina (Telegram e WhatsApp): disco quase cheio e problemas que a verificação do app encontrou.
//
// Vale só para redes marcadas com "Avisar", como os avisos de offline. O aviso sai uma vez quando o problema aparece, e de
// novo só se ele sumir e voltar, ou se continuar lá depois de 7 dias (lembrete). Quando o problema some, sai um aviso curto.
// A informação vem do app (autodeclarada): serve de pista para o suporte, nunca decide acesso.

import { escHtml } from './notifier.js';
import { HEALTH_CODES } from './service.js';
import { sqlTime } from './sessions-log.js';
import { alertsSilent } from './alert-pause.js';
import { expiringCerts } from './inventory.js';

export const LOW_DISK = 0.10;                      // menos de 10% livre
export const REMIND_MS = 7 * 86400e3;              // problema que continua: lembra uma vez por semana
// "usa o servidor antigo" é da migração de endereço e já aparece no painel; avisar a cada máquina seria barulho
// avisam: o que não é só informação, menos o servidor antigo e os itens marcados com alert: false (saúde do Windows, app 1.11)
export const HEALTH_ALERT_CODES = Object.keys(HEALTH_CODES).filter((c) => HEALTH_CODES[c].level !== 'info' && c !== 'servidor_antigo' && HEALTH_CODES[c].alert !== false);

const gb = (mb) => `${(mb / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB`;

/** Problemas de disco a partir do inventário limpo: chave estável por disco, texto para o aviso. */
export function diskProblems(inv) {
  return (inv?.disks || []).filter((d) => d.totalMb > 0 && d.freeMb / d.totalMb < LOW_DISK).map((d) => ({
    key: `disco:${d.name}`,
    text: `disco ${d.name} quase cheio: ${Math.round((d.freeMb / d.totalMb) * 100)}% livre (${gb(d.freeMb)} de ${gb(d.totalMb)})`,
  }));
}

/** Problemas da verificação do app (códigos já limpos), só os que valem aviso. */
export function healthProblems(codes) {
  return (codes || []).filter((c) => HEALTH_ALERT_CODES.includes(c)).map((c) => ({
    key: `saude:${c}`, text: HEALTH_CODES[c].label,
  }));
}

const dataBr = (iso) => new Date(iso).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });

/**
 * Certificados digitais (A1) que vencem em até 30 dias, a partir do inventário. A chave é a impressão digital: o mesmo
 * certificado instalado em várias máquinas da loja avisa uma vez só (veja evaluate). Renovar o certificado troca a impressão
 * digital, então o aviso antigo sai como "resolvido".
 */
export function certProblems(inv, t = Date.now()) {
  return expiringCerts(inv, t).map((c) => {
    const quem = `${c.name}${c.doc ? ` (${c.doc})` : ''}`;
    const quando = c.days < 0 ? `venceu em ${dataBr(c.notAfter)}` : c.days === 0 ? `vence hoje (${dataBr(c.notAfter)})`
      : `vence em ${c.days} dia${c.days === 1 ? '' : 's'} (${dataBr(c.notAfter)})`;
    return { key: `cert:${c.thumb}`, text: `certificado digital ${quem} ${quando}` };
  });
}

export function createMachineAlerts({ db, hs, alerts, now = () => Date.now(), log = console }) {
  /**
   * Compara o que a máquina informou agora com o que já foi avisado, dentro de uma família ("disco:" ou "saude:"), e avisa
   * o que é novo, o que continua há mais de 7 dias e o que foi resolvido. Devolve o texto enviado (ou null).
   */
  async function evaluate(ip, family, problems) {
    if (!alerts?.enabled || !ip) return null;
    const nodes = await hs.listNodes();
    const node = nodes.find((x) => (x.ipAddresses || []).includes(String(ip)));
    if (!node) return null;
    const net = db.prepare('SELECT display_name, notify_offline, alerts_paused_until FROM networks WHERE name = ?').get(node.user?.name || '');
    const t = now();
    // certificado: se outra máquina da mesma rede já avisou o mesmo certificado, esta não repete
    if (family === 'cert:') {
      const others = new Set(nodes.filter((x) => x.user?.name === node.user?.name && x.id !== node.id).flatMap((x) => x.ipAddresses || []));
      const taken = new Set(db.prepare("SELECT ip, cond FROM machine_alerts WHERE cond LIKE 'cert:%'").all()
        .filter((r) => others.has(r.ip)).map((r) => r.cond));
      problems = problems.filter((p) => !taken.has(p.key));
    }
    const rows = db.prepare('SELECT cond, notified_at FROM machine_alerts WHERE ip = ? AND cond LIKE ?').all(String(ip), `${family}%`);
    const had = new Map(rows.map((r) => [r.cond, r]));
    const nowKeys = new Set(problems.map((p) => p.key));

    const fresh = []; const remind = []; const gone = [];
    for (const p of problems) {
      const r = had.get(p.key);
      if (!r) fresh.push(p);
      else if (t - Date.parse(`${r.notified_at.replace(' ', 'T')}Z`) >= REMIND_MS) remind.push(p);
    }
    for (const [cond] of had) if (!nowKeys.has(cond)) gone.push(cond);

    const upsert = db.prepare(`INSERT INTO machine_alerts (ip, cond, since, notified_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(ip, cond) DO UPDATE SET notified_at = excluded.notified_at`);
    for (const p of [...fresh, ...remind]) upsert.run(String(ip), p.key, sqlTime(t), sqlTime(t));
    for (const cond of gone) db.prepare('DELETE FROM machine_alerts WHERE ip = ? AND cond = ?').run(String(ip), cond);

    // a rede não avisa (ou está pausada): guarda o estado (para não avisar tudo de uma vez quando ligarem) e não manda nada
    if (alertsSilent(net, t)) return null;
    const name = escHtml(node.givenName || node.name);
    const rede = escHtml(net.display_name);
    const lines = [];
    if (fresh.length) lines.push(`⚠️ <b>${name}</b> (${rede}): ${fresh.map((p) => escHtml(p.text)).join('; ')}`);
    if (remind.length) lines.push(`⏰ Continua em <b>${name}</b> (${rede}) há mais de 7 dias: ${remind.map((p) => escHtml(p.text)).join('; ')}`);
    const clearText = gone.map((cond) => {
      if (cond.startsWith('disco:')) return `o disco ${cond.slice(6)} voltou a ter espaço`;
      if (cond.startsWith('cert:')) return 'o certificado digital que estava vencendo saiu da máquina (renovado ou removido)';
      const c = cond.slice(6);
      return HEALTH_CODES[c] ? `resolvido: ${HEALTH_CODES[c].label}` : null;
    }).filter(Boolean);
    if (clearText.length) lines.push(`✅ <b>${name}</b> (${rede}): ${clearText.map(escHtml).join('; ')}`);
    if (!lines.length) return null;
    const html = lines.join('\n');
    const kind = family === 'disco:' ? 'disco_cheio' : family === 'cert:' ? 'certificado' : 'problema_maquina';
    try { await alerts.send(html, { kind }); } catch (e) { log.error(`Aviso de máquina: ${e.message}`); }
    return html;
  }

  return { evaluate };
}
