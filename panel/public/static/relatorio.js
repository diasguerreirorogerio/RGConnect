// Relatório mensal de uma loja: /relatorio?rede=ID&mes=AAAA-MM. Só lê; imprime pelo navegador (Salvar como PDF).
(() => {
  const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const nomeMes = (m) => { const [y, mo] = String(m).split('-'); return `${MESES[Number(mo) - 1] || ''} de ${y}`; };
  const fmtPct = (p) => (p === null || p === undefined ? 'sem medição' : `${Number(p).toLocaleString('pt-BR')}%`);
  const pctClass = (p) => (p === null || p === undefined ? 'muted' : p >= 99 ? 'av-ok' : p >= 95 ? 'av-warn' : 'av-bad');
  const fmtDur = (sec) => {
    const m = Math.round(Number(sec) / 60);
    if (m < 1) return 'menos de 1 min';
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} dias e ${h % 24} h`;
  };
  const dia = (iso) => new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));

  const params = new URLSearchParams(location.search);
  const rede = params.get('rede') || '';
  let mes = params.get('mes') || '';

  async function load() {
    const err = $('#rpError');
    err.classList.add('hidden');
    if (!/^\d+$/.test(rede)) { err.textContent = 'Abra o relatório pela tela Disponibilidade, no painel.'; err.classList.remove('hidden'); return; }
    let r;
    try {
      r = await api('GET', `/api/admin/networks/${encodeURIComponent(rede)}/report${mes ? `?month=${encodeURIComponent(mes)}` : ''}`);
    } catch (e) {
      err.textContent = e.status === 401 ? 'Entre no painel e abra o relatório de novo.' : e.message;
      err.classList.remove('hidden');
      return;
    }
    mes = r.month;
    document.title = `${r.network.displayName} · ${nomeMes(r.month)} · RGConnect`;
    const sel = $('#rpMonth');
    if (!sel.options.length) sel.innerHTML = r.months.map((m) => `<option value="${esc(m)}">${esc(nomeMes(m))}</option>`).join('');
    sel.value = r.month;
    render(r);
  }

  function render(r) {
    const a = r.availability;
    const notas = [];
    if (!r.complete) notas.push(`Mês em andamento: os números vão até ${dia(r.to)}.`);
    if (r.historyStart && Date.parse(r.historyStart) > Date.parse(r.from)) notas.push(`O registro do painel começa em ${dia(r.historyStart)}.`);
    const maquinas = a.machines.length ? a.machines.map((m) => `
      <tr><td><b>${esc(m.name)}</b>${m.partial && m.pct !== null ? `<div class="small muted">medido desde ${esc(dia(m.measuredFrom))}</div>` : ''}</td>
        <td class="${pctClass(m.pct)}">${esc(fmtPct(m.pct))}</td>
        <td>${m.pct === null ? '' : esc(m.drops)}</td>
        <td class="small">${m.pct === null ? '' : esc(fmtDur(m.longestOffline / 1000))}</td></tr>`).join('')
      : '<tr><td colspan="4" class="muted small">Nenhuma máquina nesta rede.</td></tr>';

    const h = r.help;
    const pedidos = h.items && h.items.length ? `
      <div class="table-wrap"><table>
        <thead><tr><th>Quando</th><th>Máquina</th><th>Pedido</th><th>Resolvido</th></tr></thead>
        <tbody>${h.items.map((x) => `<tr><td class="small">${esc(dia(x.at))}</td><td>${esc(x.name)}</td><td>${esc(x.text)}</td>
          <td class="small">${x.handledAt ? `${esc(dia(x.handledAt))}${x.handledBy ? ` (${esc(x.handledBy)})` : ''}` : '<span class="av-warn">em aberto</span>'}</td></tr>`).join('')}</tbody>
      </table></div>` : '';

    const s = r.sessions;
    const conexoes = s.items && s.items.length ? `
      <div class="table-wrap"><table>
        <thead><tr><th>Quando</th><th>De</th><th>Para</th><th>Duração</th></tr></thead>
        <tbody>${s.items.map((x) => `<tr><td class="small">${esc(dia(x.at))}</td><td>${esc(x.from)}</td><td>${esc(x.to)}</td>
          <td class="small">${esc(fmtDur(x.seconds))}</td></tr>`).join('')}</tbody>
      </table></div>` : '';

    const mo = r.reasons || { count: 0, items: [] };
    const motivos = mo.items.length ? `
      <div class="table-wrap"><table>
        <thead><tr><th>Quando</th><th>Máquina</th><th>Motivo</th>${r.staff ? '<th>Quem</th>' : ''}</tr></thead>
        <tbody>${mo.items.map((x) => `<tr><td class="small">${esc(dia(x.at))}</td><td>${esc(x.name)}</td><td>${esc(x.reason || 'sem motivo informado')}</td>
          ${r.staff ? `<td class="small">${esc(x.by || '')}</td>` : ''}</tr>`).join('')}</tbody>
      </table></div>` : '';

    $('#rpBody').innerHTML = `
      <h1>${esc(r.network.displayName)}</h1>
      <p class="muted">Relatório de ${esc(nomeMes(r.month))}. Gerado em ${esc(dia(r.generatedAt))} por ${esc(r.generatedBy)}.</p>
      ${notas.length ? `<p class="small muted">${esc(notas.join(' '))}</p>` : ''}

      <h2>Disponibilidade <span class="${pctClass(a.pct)}">${esc(fmtPct(a.pct))}</span></h2>
      <p class="small muted">Quanto do mês cada máquina ficou conectada à VPN. ${a.drops === 1 ? '1 queda' : `${esc(a.drops)} quedas`} no total.</p>
      <div class="table-wrap"><table>
        <thead><tr><th>Máquina</th><th>Online</th><th>Quedas</th><th>Maior tempo offline</th></tr></thead>
        <tbody>${maquinas}</tbody>
      </table></div>

      <h2>Pedidos de ajuda</h2>
      <p>${h.total === 0 ? 'Nenhum pedido de ajuda no mês.' : `${esc(h.total)} pedido(s) no mês: ${esc(h.resolved)} resolvido(s) e ${esc(h.open)} em aberto.`}</p>
      ${pedidos}

      <h2>Motivos dos acessos</h2>
      <p>${mo.count === 0 ? 'Nenhum acesso aberto pelo painel no mês.' : `${esc(mo.count)} acesso(s) aberto(s) pelo painel, com o motivo informado pela equipe.`}</p>
      ${motivos}

      <h2>Acessos de suporte</h2>
      <p>${s.count === 0 ? 'Nenhum acesso informado no mês.' : `${esc(s.count)} acesso(s) às máquinas da loja, somando ${esc(fmtDur(s.seconds))}.`}</p>
      <p class="small muted">Informado pelo app RGConnect das máquinas (versão 1.5 ou mais nova).</p>
      ${conexoes}`;
  }

  // e-mails do relatório (só administradores; a rota responde 403 para os outros e a seção fica escondida)
  async function loadEmails() {
    if (!/^\d+$/.test(rede)) return;
    let r;
    try { r = await api('GET', `/api/admin/networks/${encodeURIComponent(rede)}/report-emails`); } catch { return; }
    $('#reEmails').value = r.emails.join(', ');
    $('#reSmtp').textContent = r.smtp ? '' : `O e-mail não está configurado no .env (SMTP_HOST e o resto)${r.smtpProblem ? `: ${r.smtpProblem}` : ''}. Dá para salvar os e-mails agora e enviar depois.`;
    $('#btnReSend').disabled = !r.smtp;
    $('#rpEmail').classList.remove('hidden');
  }
  const reMsg = (ok, text) => {
    $('#reError').classList.toggle('hidden', ok); $('#reOk').classList.toggle('hidden', !ok);
    (ok ? $('#reOk') : $('#reError')).textContent = text;
  };
  $('#btnReSave').addEventListener('click', async () => {
    try {
      const r = await api('PUT', `/api/admin/networks/${encodeURIComponent(rede)}/report-emails`, { emails: $('#reEmails').value });
      $('#reEmails').value = r.emails.join(', ');
      reMsg(true, r.emails.length ? `Salvo: ${r.emails.length} e-mail(s).` : 'Salvo: nenhum e-mail (o relatório não vai sozinho).');
    } catch (e) { reMsg(false, e.message); }
  });
  $('#btnReSend').addEventListener('click', async () => {
    try {
      await api('PUT', `/api/admin/networks/${encodeURIComponent(rede)}/report-emails`, { emails: $('#reEmails').value });
      const r = await api('POST', `/api/admin/networks/${encodeURIComponent(rede)}/report/email`, { month: mes });
      reMsg(true, `Enviado para ${r.to.join(', ')}.`);
    } catch (e) { reMsg(false, e.message); }
  });

  $('#rpMonth').addEventListener('change', () => {
    mes = $('#rpMonth').value;
    history.replaceState(null, '', `/relatorio?rede=${encodeURIComponent(rede)}&mes=${encodeURIComponent(mes)}`);
    load();
  });
  $('#btnPrint').addEventListener('click', () => window.print());
  load();
  loadEmails();
})();
