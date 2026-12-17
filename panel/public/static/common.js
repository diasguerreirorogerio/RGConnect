/* Funções compartilhadas entre as páginas do RGConnect. */
window.$ = (sel, root = document) => root.querySelector(sel);
window.$$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

window.api = async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: {
      'X-RGConnect': '1',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Erro ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
};

window.esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

window.fmtDate = (iso) => {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000) return '-';
  return d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
};

// tempo ligado (segundos) em palavras: "menos de 1 h", "5 h", "1 dia", "12 dias"
window.fmtUptime = (sec) => {
  const s = Number(sec);
  if (!Number.isFinite(s) || s < 0) return '';
  if (s < 3600) return 'menos de 1 h';
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  const d = Math.floor(s / 86400);
  return d === 1 ? '1 dia' : `${d} dias`;
};

/** Selo de CPU, memória e tempo ligado; destaca CPU ou memória a partir de 90% e máquina ligada há 30 dias ou mais. */
window.metricsBadge = (m) => {
  if (!m) return '';
  const parts = [];
  if (m.cpu !== null && m.cpu !== undefined) parts.push(`CPU ${m.cpu}%`);
  if (m.mem !== null && m.mem !== undefined) parts.push(`memória ${m.mem}%`);
  if (m.uptimeS !== null && m.uptimeS !== undefined) parts.push(`ligada há ${fmtUptime(m.uptimeS)}`);
  if (!parts.length) return '';
  const warn = m.cpu >= 90 || m.mem >= 90 || m.uptimeS >= 30 * 86400;
  const title = `Informado pelo app ${fmtAgo(m.reportedAt)}. CPU é a média dos últimos 5 minutos.` +
    (m.uptimeS >= 30 * 86400 ? ' Ligada há muito tempo: reiniciar costuma resolver lentidão e atualizações pendentes.' : '');
  return `<span class="badge ${warn ? 'warn' : ''}" title="${esc(title)}">${warn ? '⚠ ' : ''}${esc(parts.join(' · '))}</span>`;
};

window.fmtAgo = (iso) => {
  if (!iso) return 'nunca';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getFullYear() < 2000) return 'nunca';
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 60) return 'agora';
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  return `há ${Math.round(s / 86400)} dias`;
};

document.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('[data-copy]');
  if (!btn) return;
  const el = document.getElementById(btn.dataset.copy);
  const text = el ? (el.value ?? el.textContent) : btn.dataset.copy;
  try {
    await navigator.clipboard.writeText(text);
    const old = btn.textContent;
    btn.textContent = 'Copiado!';
    setTimeout(() => { btn.textContent = old; }, 1500);
  } catch {
    window.prompt('Copie o texto:', text);
  }
});

document.addEventListener('click', (ev) => {
  const tab = ev.target.closest('.tabs [data-tab]');
  if (!tab) return;
  const container = tab.closest('.tabs').parentElement;
  $$('.tabs [data-tab]', container).forEach((b) => b.classList.toggle('active', b === tab));
  $$('[data-pane]', container).forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== tab.dataset.tab));
});

/* Tabelas viram cartões em tela estreita (veja style.css). O CSS mostra o título de cada coluna
   a partir de data-label; aqui copiamos o texto do <th> para cada <td>, inclusive em linhas
   criadas depois, para não mexer em cada tela que monta tabelas. */
(function labelTables() {
  const label = () => {
    $$('table').forEach((t) => {
      const heads = $$('thead th', t).map((h) => h.textContent.trim());
      if (!heads.length) return;
      $$('tbody tr', t).forEach((tr) => {
        Array.from(tr.children).forEach((td, i) => {
          if (td.tagName === 'TD' && td.dataset.label === undefined) td.dataset.label = heads[i] || '';
        });
      });
    });
  };
  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; label(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  document.addEventListener('DOMContentLoaded', label);
})();
