(function () {
  let networks = [];
  let current = null;      // rede selecionada
  let editing = null;      // rede em edição (null = nova)
  let refreshTimer = null;

  const show = (el, yes) => el.classList.toggle('hidden', !yes);
  const showErr = (el, e) => { el.textContent = e ? e.message || String(e) : ''; show(el, !!e); };

  // fecha diálogos pelos botões "Cancelar/Fechar"
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-close]');
    if (b) b.closest('dialog').close();
  });

  async function handleAuthError(e) {
    if (e.status === 401) { await showLogin(); return true; }
    return false;
  }

  // ---------- menus do cabeçalho ----------
  // Cada menu só aparece se tiver ao menos um item liberado (os itens são mostrados e escondidos pelo resto do
  // código conforme o perfil e a configuração, a qualquer momento: um observador acompanha). Abre um por vez;
  // fecha ao escolher um item, ao clicar fora ou com Esc.
  const menus = [...document.querySelectorAll('.toolbar .menu')];
  const closeMenus = (except) => menus.forEach((m) => {
    if (m === except) return;
    m.querySelector('.menu-panel').hidden = true;
    m.querySelector('.menu-toggle').setAttribute('aria-expanded', 'false');
  });
  const refreshMenus = () => menus.forEach((m) => {
    const any = [...m.querySelectorAll('.menu-panel > button')].some((b) => !b.classList.contains('hidden'));
    m.classList.toggle('hidden', !any);
  });
  menus.forEach((m) => {
    const tog = m.querySelector('.menu-toggle');
    const panel = m.querySelector('.menu-panel');
    tog.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const open = panel.hidden;
      closeMenus(m);
      panel.hidden = !open;
      tog.setAttribute('aria-expanded', String(open));
    });
    panel.addEventListener('click', (ev) => { if (ev.target.closest('button')) closeMenus(); });
    new MutationObserver(refreshMenus).observe(panel, { subtree: true, attributes: true, attributeFilter: ['class'] });
  });
  document.addEventListener('click', (ev) => { if (!ev.target.closest('.toolbar .menu')) closeMenus(); });
  document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeMenus(); });
  refreshMenus();

  // ---------- login ----------
  async function showLogin() {
    clearInterval(refreshTimer);
    show($('#appView'), false);
    show($('#btnLogout'), false);
    show($('#btnAudit'), false);
    show($('#btnMap'), false);
    show($('#btnHealth'), false);
    show($('#btnTestNotify'), false);
    show($('#btnNotices'), false);
    show($('#loginView'), true);
    show($('#totpField'), false);
    $('#lTotp').value = '';
    show($('#whoami'), false);
    show($('#btnMyPass'), false);
    show($('#btnRecovery'), false);
    show($('#recoveryBanner'), false);
    show($('#need2faBanner'), false); $('#need2faBanner').style.display = 'none';
    show($('#btnSessions'), false);
    show($('#btnAvail'), false);
    show($('#btnHours'), false);
    show($('#btnHelp'), false);
    show($('#btnChats'), false);
    show($('#btnScripts'), false);
    show($('#btnInstallProg'), false);
    show($('#btnPgBackups'), false);
    show($('#btnMy2fa'), false);
    show($('#btnUsers'), false);
    show($('#btnMsgAll'), false);
    show($('#btnGroups'), false);
    show($('#btnRecordings'), false);
    $('#lUser').focus();
  }

  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const r = await api('POST', '/api/auth/login', {
        username: $('#lUser').value, password: $('#lPass').value, totp: $('#lTotp').value,
      });
      recoveryLogin = r && r.recoveryUsed ? r.recoveryLeft : null;
      $('#lPass').value = ''; $('#lTotp').value = '';
      showErr($('#loginError'), null);
      await startApp();
    } catch (e) {
      if (e.data && e.data.needTotp) {
        show($('#totpField'), true);
        $('#lTotp').focus();
      }
      showErr($('#loginError'), e);
    }
  });

  $('#btnLogout').addEventListener('click', async () => {
    try { await api('POST', '/api/admin/logout', {}); } catch { /* ignora */ }
    current = null;
    showLogin();
  });

  // ---------- app ----------
  let me = null;
  let recoveryLogin = null;   // se entrou com código de recuperação: quantos restam

  /** Aviso no topo: entrou sem o celular, ou a conta tem 2FA mas não tem (ou quase não tem mais) códigos de recuperação. */
  function renderRecoveryBanner() {
    let text = '';
    if (recoveryLogin !== null) {
      text = `Você entrou com um código de recuperação (restam ${recoveryLogin}). Gere códigos novos agora e, se o celular foi perdido, peça a outro administrador para redefinir o seu 2FA.`;
    } else if (me.twoFactor && me.recoveryLeft === 0) {
      text = 'Sua conta usa 2FA, mas não tem códigos de recuperação. Se você perder o celular, só um administrador (ou o acesso ao servidor) devolve o seu acesso.';
    } else if (me.twoFactor && me.recoveryLeft <= 2) {
      text = `Restam só ${me.recoveryLeft} código(s) de recuperação do 2FA. Gere códigos novos.`;
    }
    $('#recoveryBannerText').textContent = text;
    show($('#recoveryBanner'), !!text);
    $('#recoveryBanner').style.display = text ? 'flex' : 'none';
  }

  async function startApp() {
    me = await api('GET', '/api/admin/me');
    document.body.dataset.role = me.role;
    const papel = ({ admin: 'administrador', tecnico: 'técnico', cliente: 'cliente' })[me.role] || me.role;
    $('#whoami').textContent = me.username;
    $('#whoamiFull').textContent = `${me.username} · ${papel}`;
    $('#whoami').closest('.menu-toggle').title = `Sua conta: ${me.username} (${papel})`;
    show($('#whoami'), true);
    show($('#btnMyPass'), !me.owner);
    show($('#btnRecovery'), !!me.twoFactor);
    show($('#btnMy2fa'), !me.owner);
    show($('#btnLogout'), true);
    renderRecoveryBanner();
    // 2FA obrigatório e a conta ainda não tem: só dá para ativar (o resto do painel responde 403)
    show($('#need2faBanner'), !!me.need2fa);
    $('#need2faBanner').style.display = me.need2fa ? 'flex' : 'none';
    if (me.need2fa) {
      show($('#loginView'), false); show($('#appView'), true);
      open2fa();
      return;
    }
    show($('#btnSessions'), true);
    show($('#btnAvail'), true);
    show($('#btnHours'), me.role !== 'cliente');
    show($('#btnHelp'), me.role !== 'cliente');
    loadHelpCount();
    show($('#btnChats'), me.role !== 'cliente');
    show($('#btnScripts'), me.role !== 'cliente');
    show($('#btnInstallProg'), me.role !== 'cliente');
    show($('#btnPgBackups'), me.role !== 'cliente');
    loadChatCount();
    show($('#btnUsers'), me.role === 'admin');
    show($('#btnMsgAll'), me.role === 'admin');
    show($('#btnGroups'), me.role === 'admin');
    show($('#loginView'), false);
    show($('#appView'), true);
    show($('#btnLogout'), true);
    show($('#btnAudit'), me.role === 'admin');
    show($('#btnMap'), me.role === 'admin');
    show($('#btnHealth'), me.role === 'admin');
    if (me.role === 'admin') loadHealth(false);
    await loadRemoteStatus();
    await loadGroups();
    await loadNetworks();
    try {
      const n = await api('GET', '/api/admin/notifications');
      const canais = [n.telegram && 'Telegram', n.whatsapp && 'WhatsApp', n.emailAlerts && 'e-mail'].filter(Boolean);
      show($('#btnTestNotify'), canais.length > 0 && me.role === 'admin');
      show($('#btnNotices'), canais.length > 0 && me.role === 'admin');
      markNoticeHealth(n.telegramHealth);
      $('#nfNotify').disabled = !canais.length;
      $('#nfNotify').parentElement.title = canais.length
        ? `Avisa pelo ${canais.join(' e ')} depois de ${n.offlineMinutes} minutos offline. Se todas as máquinas da rede caírem, chega um aviso só.`
        : 'Configure o Telegram (TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID), o WhatsApp (WHATSAPP_PROVIDER etc.) ou o e-mail (SMTP_HOST e EMAIL_TO) no .env para ativar';
    } catch { /* ignora */ }
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        loadNetworks(true);
        loadHelpCount();
        loadChatCount();
        if (searching()) runSearch(); else if (current) { loadMembers(); loadDevices(); }
      }
    }, 15000);
  }

  async function loadNetworks(silent) {
    try {
      networks = await api('GET', '/api/admin/networks');
    } catch (e) {
      if (await handleAuthError(e)) return;
      if (!silent) alert(e.message);
      return;
    }
    const ul = $('#netList');
    renderGroupFilter();
    const gf = $('#groupFilter').value;
    const visible = gf ? networks.filter((n) => (n.groups || []).includes(gf)) : networks;
    ul.innerHTML = visible.map((n) => `
      <li data-id="${n.id}" class="${current && current.id === n.id ? 'active' : ''}">
        <span><b>${esc(n.displayName)}</b>${n.isSupport ? ' <span class="badge support">suporte</span>' : ''}${n.accessOpen === false ? ' <span class="badge warn" title="fora do horário de acesso">fechada</span>' : ''}<br>
          <span class="muted small">${esc(n.name)}</span>${(n.groups || []).map((g) => ` <span class="badge" title="grupo">${esc(g)}</span>`).join('')}</span>
        <span>${n.pendingCount ? `<span class="badge support" title="pedidos de entrada">${n.pendingCount} pedido(s)</span> ` : ''}<span class="badge" title="online / total">${n.onlineCount}/${n.memberCount}</span></span>
      </li>`).join('');
    show($('#noNets'), networks.length === 0);
    const pending = networks.reduce((a, n) => a + (n.pendingCount || 0), 0);
    document.title = (pending ? `(${pending}) ` : '') + 'Administração · RGConnect';
    if (current) {
      const fresh = networks.find((n) => n.id === current.id);
      if (fresh) {
        const hadPending = current.pendingCount;
        current = fresh;
        renderDetailHeader();
        if (fresh.pendingCount || hadPending) loadRequests();
      } else { selectNetwork(null); }
    }
  }

  $('#netList').addEventListener('click', (ev) => {
    const li = ev.target.closest('li[data-id]');
    if (!li) return;
    selectNetwork(Number(li.dataset.id));
    // No celular o detalhe fica abaixo da lista: leva a tela até ele.
    if (window.matchMedia('(max-width: 820px)').matches) {
      requestAnimationFrame(() => $('#detail').scrollIntoView({ behavior: 'smooth', block: 'start' }));
    }
  });
  $('#btnBackNets').addEventListener('click', () => $('#netList').scrollIntoView({ behavior: 'smooth', block: 'start' }));

  function selectNetwork(id) {
    current = networks.find((n) => n.id === id) || null;
    $$('#netList li').forEach((li) => li.classList.toggle('active', current && Number(li.dataset.id) === current.id));
    if (searching()) { $('#search').value = ''; }
    updateDetailVisibility();
    if (current) { renderDetailHeader(); loadMembers(); loadInvites(); loadRequests(); loadLinks(); loadDevices(); }
  }

  function renderDetailHeader() {
    $('#dTitle').textContent = current.displayName;
    $('#dName').textContent = current.name;
    $('#dDesc').textContent = current.description || '';
    $('#dCount').textContent = `(${current.onlineCount} online de ${current.memberCount}, limite ${current.maxMembers})`;
    $('#dFlags').innerHTML = [
      current.joinEnabled ? '<span class="badge">aceitando novos membros</span>' : '<span class="badge">entrada fechada</span>',
      current.requireApproval ? '<span class="badge">entrada com aprovação</span>' : '',
      current.notifyOffline && !current.alertsPausedUntil ? `<span class="badge">avisa quando fica offline</span>
        <button class="small secondary staff-only" data-pause title="Silencia os avisos desta loja por algumas horas (feriado, manutenção)">Pausar avisos</button>` : '',
      current.alertsPausedUntil ? `<span class="badge warn" title="pedidos de ajuda e de entrada continuam avisando">avisos pausados até ${esc(fmtDate(current.alertsPausedUntil))}</span>
        <button class="small secondary staff-only" data-resume>Retomar avisos</button>` : '',
      (current.allowedPorts || []).length ? `<span class="badge" title="só estas portas chegam às máquinas da rede (o suporte alcança todas)">portas: ${esc(current.allowedPorts.join(', '))}</span>` : '',
      current.isSupport ? '<span class="badge support">rede de suporte: acessa todas as redes</span>' : '',
      current.schedule ? `<span class="badge" title="fora deste horário (Brasília), ninguém de fora alcança esta loja">horário: ${esc(current.scheduleText)}</span>` : '',
      current.schedule && current.openUntil ? `<span class="badge warn">aberta fora do horário até ${esc(fmtDate(current.openUntil))}</span>
        <button class="small secondary admin-only" data-sched-close>Encerrar exceção</button>` : '',
      current.schedule && !current.accessOpen ? `<span class="badge warn">fora do horário: ninguém de fora alcança</span>
        <button class="small secondary admin-only" data-sched-open>Abrir fora do horário</button>` : '',
      `<span class="badge" title="usado no modo sem conflito (4via6)">site ID ${current.siteId}</span>`,
      current.subnetCount ? `<span class="badge">${current.subnetCount} sub-rede(s)</span>` : '',
    ].join(' ');
  }

  // ---------- ver a tela pelo navegador (Guacamole no VPS) ----------
  let remoteOn = false;
  async function loadRemoteStatus() {
    if (!me || me.role === 'cliente') { remoteOn = false; return; }
    try {
      const st = await api('GET', '/api/admin/remote-desktop');
      remoteOn = !!st.enabled;
      show($('#btnRecordings'), !!st.recording && me.role === 'admin');
    } catch { remoteOn = false; }
  }
  // gravações da tela pelo navegador (só administrador)
  const fmtBytes = (b) => (b >= 1048576 ? `${(b / 1048576).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  async function loadRecordings() {
    showErr($('#recError'), null);
    let r;
    try { r = await api('GET', '/api/admin/recordings'); } catch (e) { if (!(await handleAuthError(e))) showErr($('#recError'), e); return; }
    $('#recInfo').textContent = `As sessões abertas pelo botão Tela são gravadas (tela e mouse, sem as teclas) e guardadas por ${r.days} dia${r.days === 1 ? '' : 's'}. Assistir vai para o registro de atividades.`;
    $('#recRows').innerHTML = r.rows.map((x) => {
      const dur = x.available && x.endedAt ? Math.max(0, Date.parse(x.endedAt) - Date.parse(x.startedAt)) : null;
      return `<tr><td class="small">${esc(fmtDate(x.startedAt))}</td><td><b>${esc(x.name)}</b><br><span class="muted small">${esc(x.network)}</span></td>
        <td>${esc(x.actor)}</td><td class="small">${esc(x.reason)}</td>
        <td class="small">${dur !== null ? `${esc(fmtOffline(dur))} · ${esc(fmtBytes(x.bytes))}` : x.deletedAt ? 'apagada (prazo)' : '<span class="muted">sem arquivo</span>'}</td>
        <td>${x.available ? `<a class="small" href="/gravacao?id=${encodeURIComponent(x.id)}" target="_blank" rel="noopener">Assistir</a>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="6" class="muted">Nenhuma gravação ainda.</td></tr>';
  }
  $('#btnRecordings').addEventListener('click', () => { $('#dlgRecordings').showModal(); loadRecordings(); });
  // w: aba aberta já no clique (o navegador bloqueia abas abertas depois de esperar a resposta)
  async function openRemote(nodeId, body, w) {
    try {
      const r = await api('POST', `/api/admin/members/${encodeURIComponent(nodeId)}/remote`, body);
      const abs = new URL(r.url, location.href).href;
      if (w) { w.opener = null; w.location.href = abs; } else location.href = abs;
    } catch (e) {
      if (w) w.close();
      if (!(await handleAuthError(e))) alert(e.message);
    }
  }

  // ---------- anotações da equipe ----------
  let lastMembers = [];
  let noteNode = null;
  function openNote(nodeId, name, member) {
    noteNode = nodeId;
    $('#ntName').textContent = name;
    $('#ntText').value = (member && member.note) || '';
    $('#ntInfo').textContent = member && member.note ? `Última alteração: ${member.noteBy || 'alguém da equipe'}, ${fmtAgo(member.noteAt)}.` : '';
    showErr($('#noteError'), null);
    $('#dlgNote').showModal();
    $('#ntText').focus();
  }
  $('#noteForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('PUT', `/api/admin/members/${encodeURIComponent(noteNode)}/note`, { note: $('#ntText').value });
      $('#dlgNote').close();
      loadMembers();
      if (searching()) runSearch();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#noteError'), e); }
  });

  // ---------- print da tela sob pedido ----------
  let shotNode = null; let shotTimer = null;
  const SHOT_STATUS = { pendente: 'esperando a loja', enviado: 'enviado', recusado: 'a loja recusou', sem_resposta: 'sem resposta da loja', vencido: 'a máquina não recebeu (app antigo ou desligada)' };
  function showShot(r) {
    const quem = r.windowsUser ? ` (usuário do Windows: ${r.windowsUser})` : '';
    $('#shStatus').textContent = r.status === 'pendente'
      ? (r.deliveredAt ? 'O pedido apareceu na tela da loja: esperando ela clicar em Enviar (até 1 minuto).' : 'Pedido feito: a máquina recebe em até 1 minuto.')
      : `${SHOT_STATUS[r.status] || r.status}${quem}.`;
    const ok = r.status === 'enviado' && r.hasImage;
    show($('#shImgWrap'), ok);
    if (ok) { $('#shImg').src = `/api/admin/screenshots/${r.id}/image`; $('#shImgLink').href = `/api/admin/screenshots/${r.id}/image`; }
    return r.status !== 'pendente';
  }
  async function loadShots() {
    try {
      const list = await api('GET', `/api/admin/members/${encodeURIComponent(shotNode)}/screenshots`);
      $('#shRows').innerHTML = list.map((x) => `<tr><td class="small">${esc(fmtDate(x.createdAt))}</td><td>${esc(x.by)}</td>
        <td class="small">${esc(SHOT_STATUS[x.status] || x.status)}${x.windowsUser ? ` (${esc(x.windowsUser)})` : ''}</td>
        <td>${x.hasImage ? `<a href="/api/admin/screenshots/${x.id}/image" target="_blank" rel="noopener">abrir</a>` : ''}</td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">Nenhum print ainda.</td></tr>';
    } catch (e) { await handleAuthError(e); }
  }
  async function askShot() {
    clearInterval(shotTimer);
    showErr($('#shotError'), null);
    show($('#shImgWrap'), false);
    let r;
    try { r = await api('POST', `/api/admin/members/${encodeURIComponent(shotNode)}/screenshot`); } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#shotError'), e);
      loadShots();
      return;
    }
    showShot(r);
    const fim = Date.now() + 4 * 60e3;
    shotTimer = setInterval(async () => {
      if (!$('#dlgShot').open || Date.now() > fim) { clearInterval(shotTimer); return; }
      try { if (showShot(await api('GET', `/api/admin/screenshots/${r.id}`))) { clearInterval(shotTimer); loadShots(); } } catch { /* tenta de novo */ }
    }, 3000);
    loadShots();
  }
  function openShot(nodeId, name) {
    shotNode = nodeId;
    $('#shName').textContent = name;
    $('#shRows').innerHTML = '';
    $('#dlgShot').showModal();
    askShot();
  }
  $('#btnShotAgain').addEventListener('click', askShot);
  $('#dlgShot').addEventListener('close', () => clearInterval(shotTimer));

  // ---------- ações rápidas (fila de impressão e serviços cadastrados na rede) ----------
  let qaNode = null;
  let qaTimer = null;
  const QA_STATUS = {
    pendente: 'Esperando a máquina', feito: 'Feito', falhou: 'Falhou', vencido: 'A máquina não buscou (app antigo ou desligada)',
    sem_resultado: 'A máquina não contou o resultado', sem_preparo: 'Falta preparar na loja',
  };
  const qaLine = (x) => `${QA_STATUS[x.status] || x.status}${x.detail ? `: ${x.detail}` : ''}`;
  async function loadActions() {
    try {
      const r = await api('GET', `/api/admin/members/${encodeURIComponent(qaNode)}/actions`);
      if (!$('#qaChoices').dataset.ready) {
        const opts = [{ v: 'fila_impressao|', t: 'Limpar a fila de impressão (para o Spooler, apaga os trabalhos presos e liga de novo)' },
          ...r.services.map((sv) => ({ v: `servico|${sv}`, t: `Reiniciar o serviço ${sv}` }))];
        $('#qaChoices').innerHTML = opts.map((o, i) => `<label class="check"><input type="radio" name="qaPick" value="${esc(o.v)}"${i === 0 ? ' checked' : ''}> ${esc(o.t)}</label>`).join('')
          + (r.services.length ? '' : '<p class="muted small">Nenhum serviço cadastrado nesta rede (o administrador cadastra na configuração da rede).</p>');
        $('#qaChoices').dataset.ready = '1';
      }
      $('#qaRows').innerHTML = r.actions.map((x) => `<tr><td class="small">${esc(fmtDate(x.createdAt))}</td><td>${esc(x.label)}</td><td>${esc(x.by)}</td>
        <td class="small">${esc(qaLine(x))}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">Nenhuma ação ainda.</td></tr>';
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#actionsError'), e); }
  }
  function openActions(nodeId, name) {
    qaNode = nodeId;
    clearInterval(qaTimer);
    $('#qaName').textContent = name;
    $('#qaChoices').innerHTML = '';
    delete $('#qaChoices').dataset.ready;
    $('#qaStatus').textContent = '';
    $('#qaRows').innerHTML = '';
    $('#qaGo').disabled = false;
    showErr($('#actionsError'), null);
    $('#dlgActions').showModal();
    loadActions();
  }
  $('#actionsForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const pick = document.querySelector('input[name="qaPick"]:checked');
    if (!pick) return;
    const [action, service] = pick.value.split('|');
    const label = pick.parentElement.textContent.trim();
    if (!confirm(`${label}\nna máquina "${$('#qaName').textContent}"?`)) return;
    showErr($('#actionsError'), null);
    let r;
    try { r = await api('POST', `/api/admin/members/${encodeURIComponent(qaNode)}/action`, { action, ...(service ? { service } : {}) }); } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#actionsError'), e);
      return;
    }
    $('#qaGo').disabled = true;
    $('#qaStatus').textContent = 'Pedido enviado. A máquina busca na próxima consulta (até 1 minuto)...';
    loadActions();
    const fim = Date.now() + 5 * 60e3;
    clearInterval(qaTimer);
    qaTimer = setInterval(async () => {
      if (!$('#dlgActions').open || Date.now() > fim) { clearInterval(qaTimer); $('#qaGo').disabled = false; return; }
      try {
        const x = await api('GET', `/api/admin/actions/${r.id}`);
        if (x.status === 'pendente') {
          $('#qaStatus').textContent = x.deliveredAt ? 'A máquina recebeu e está fazendo...' : 'Esperando a máquina buscar o pedido (até 1 minuto)...';
          return;
        }
        clearInterval(qaTimer);
        $('#qaGo').disabled = false;
        $('#qaStatus').textContent = `${x.label}: ${qaLine(x)}.`;
        loadActions();
      } catch { /* tenta de novo */ }
    }, 3000);
  });
  $('#dlgActions').addEventListener('close', () => clearInterval(qaTimer));

  // ---------- reiniciar pelo painel ----------
  let rebootNode = null;
  function openReboot(nodeId, name) {
    rebootNode = nodeId;
    $('#rbName').textContent = name;
    $('#rbNow').checked = true;
    const d = new Date(Date.now() + 3600e3);
    d.setMinutes(0, 0, 0);
    const pad = (n) => String(n).padStart(2, '0');
    $('#rbAt').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    showErr($('#rebootError'), null);
    $('#dlgReboot').showModal();
  }
  $('#rbAt').addEventListener('focus', () => { $('#rbLater').checked = true; });
  $('#rebootForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const body = $('#rbLater').checked ? { at: new Date($('#rbAt').value).toISOString() } : {};
    try {
      await api('POST', `/api/admin/members/${encodeURIComponent(rebootNode)}/reboot`, body);
      $('#dlgReboot').close();
      loadMembers();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#rebootError'), e); }
  });

  // ---------- qualidade da conexão da loja ----------
  function spark(samples, maxMs) {
    const pts = samples.filter((p) => p.ms !== null);
    if (pts.length < 2) return pts.length ? `<span class="small">${esc(pts[0].ms)} ms</span>` : '';
    const t0 = Date.parse(samples[0].at); const t1 = Date.parse(samples[samples.length - 1].at) || t0 + 1;
    const W = 220; const H = 36; const top = Math.max(maxMs, 1);
    const xy = (p) => [((Date.parse(p.at) - t0) / Math.max(t1 - t0, 1)) * (W - 4) + 2, H - 2 - (Math.min(p.ms, top) / top) * (H - 4)];
    const path = pts.map((p, i) => `${i ? 'L' : 'M'}${xy(p).map((n) => n.toFixed(1)).join(' ')}`).join(' ');
    const dots = pts.map((p) => { const [x, y] = xy(p); return `<circle class="pt${p.relay ? ' relay' : ''}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.6"></circle>`; }).join('');
    return `<svg class="q-spark" viewBox="0 0 ${W} ${H}" role="img" aria-label="latência no período"><path class="line" d="${path}"></path>${dots}</svg>`;
  }
  async function loadQuality() {
    showErr($('#qError'), null);
    let r;
    try { r = await api('GET', `/api/admin/networks/${current.id}/quality?days=${encodeURIComponent($('#qDays').value)}`); } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#qError'), e);
      return;
    }
    const maxMs = Math.max(50, ...r.machines.flatMap((m) => m.samples.map((p) => p.ms || 0)));
    const ms = (v) => (v === null || v === undefined ? '' : `${v} ms`);
    $('#qRows').innerHTML = r.machines.map((m) => `<tr>
      <td><span class="dot ${m.online ? 'on' : ''}"></span><b>${esc(m.name)}</b>${m.udp === false ? '<br><span class="badge warn" title="A internet desta loja bloqueia UDP: tudo passa pelo relé da VPS">sem UDP</span>' : ''}${m.hardNat ? '<br><span class="badge" title="O roteador muda a porta a cada destino: conexão direta fica difícil">NAT difícil</span>' : ''}</td>
      <td>${m.count ? spark(m.samples, maxMs) : '<span class="muted small">sem medição</span>'}</td>
      <td class="small">${m.count ? `${esc(ms(m.medianMs))} / ${esc(ms(m.p95Ms))}` : ''}</td>
      <td class="small">${m.relayPct === null ? '' : `${m.relayPct >= 50 ? '<span class="badge warn">' : ''}${esc(m.relayPct)}%${m.relayPct >= 50 ? '</span>' : ''}`}</td>
      <td>${esc(m.drops)}</td>
      <td class="small">${m.offlineMs === null ? 'sem medição' : esc(fmtOffline(m.offlineMs))}</td></tr>`).join('')
      || '<tr><td colspan="6" class="muted">Nenhuma máquina nesta rede.</td></tr>';
    const num = (v) => (v === null || v === undefined ? '' : `${Number(v).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} Mbps`);
    $('#qSpeedInfo').textContent = r.speedTest
      ? 'Teste diário de madrugada ligado nesta rede (precisa de uma máquina com o app 1.14 ou mais novo ligada).'
      : 'O teste diário está desligado nesta rede (ligue em Configurar). Dá para testar agora mesmo assim.';
    $('#qSpeed').innerHTML = [...r.speed].reverse().map((x) => `<tr><td class="small">${esc(fmtDate(x.at))}</td><td>${esc(num(x.down))}</td><td>${esc(num(x.up))}</td><td class="small">${esc(x.name)}</td></tr>`).join('')
      || '<tr><td colspan="4" class="muted">Nenhum teste no período.</td></tr>';
    renderInternet(r.internet || { machines: [], changes: [], internets: [] });
  }
  // internet da loja: endereço público atual de cada máquina, trocas do período e o nome de cada internet
  const netName = (key, label) => (label ? `<b>${esc(label)}</b> <span class="muted small">${esc(key)}</span>` : `<code>${esc(key)}</code>`);
  function renderInternet(it) {
    $('#qNet').innerHTML = it.machines.map((m) => `<tr><td>${esc(m.name)}</td><td>${netName(m.key, m.label)}</td><td class="small">${esc(fmtDate(m.since))}</td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhuma máquina consultou o painel ainda (precisa de TRUST_PROXY no painel, atrás do Caddy).</td></tr>';
    $('#qNetChanges').innerHTML = it.changes.map((c) => `<tr><td class="small">${esc(fmtDate(c.at))}</td><td>${esc(c.name)}</td><td>${netName(c.from, c.fromLabel)}</td><td>${netName(c.to, c.toLabel)}</td></tr>`).join('')
      || '<tr><td colspan="4" class="muted">Nenhuma troca de internet no período.</td></tr>';
    $('#qLabels').innerHTML = it.internets.length ? `<p class="small" style="margin-bottom:4px"><b>Nomes das internets</b></p>${it.internets.map((x, i) => `<div class="row" style="align-items:center;margin-bottom:4px">
      <code style="flex:1 1 220px">${esc(x.key)}</code>
      <input data-ilabel="${i}" value="${esc(x.label)}" maxlength="30" placeholder="ex.: Fibra, 4G" style="flex:1 1 140px">
      <button type="button" class="small secondary" data-isave="${i}" style="flex:0 0 auto">Salvar</button></div>`).join('')}` : '';
    $('#qLabels').querySelectorAll('[data-isave]').forEach((b) => b.addEventListener('click', async () => {
      const i = Number(b.dataset.isave);
      try {
        await api('PUT', `/api/admin/networks/${current.id}/internet-label`, { key: it.internets[i].key, label: $(`[data-ilabel="${i}"]`).value });
        loadQuality();
      } catch (e) { if (!(await handleAuthError(e))) showErr($('#qError'), e); }
    }));
  }
  $('#btnSpeedNow').addEventListener('click', async () => {
    try {
      await api('POST', `/api/admin/networks/${current.id}/speed-test`);
      $('#qSpeedInfo').textContent = 'Pedido enviado: a máquina escolhida da loja testa em até 1 minuto e o resultado aparece aqui (leva cerca de 1 minuto para medir). Atualize o período para ver.';
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#qError'), e); }
  });
  const fmtOffline = (msv) => {
    const m = Math.round(msv / 60e3);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} dias e ${h % 24} h`;
  };
  $('#btnQuality').addEventListener('click', () => {
    if (!current) return;
    $('#qName').textContent = current.displayName;
    $('#qRows').innerHTML = '';
    $('#dlgQuality').showModal();
    loadQuality();
  });
  $('#qDays').addEventListener('change', loadQuality);

  // ---------- Área de Trabalho Remota e tela pelo navegador: motivo do acesso e, se a loja exigir, o Permitir dela ----------
  let rdpNode = null;
  let rdpKind = 'rdp';
  let rdpConsent = null;   // { id, ok } do pedido de autorização desta abertura
  let rdpTimer = null;
  const goText = () => (rdpKind === 'rdp' ? 'Baixar o arquivo .rdp' : 'Abrir a tela');
  function resetConsent() {
    clearTimeout(rdpTimer);
    rdpTimer = null;
    rdpConsent = null;
    $('#rsText').disabled = false;
    $('#rsWait').classList.add('hidden');
    $('#rsSkip').classList.add('hidden');
    $('#rsGo').textContent = goText();
    $('#rsGo').disabled = false;
  }
  async function openReason(nodeId, name, kind = 'rdp') {
    rdpNode = nodeId;
    rdpKind = kind;
    $('#rsWhat').textContent = kind === 'rdp' ? 'Área de Trabalho Remota' : 'Tela pelo navegador';
    $('#rsName').textContent = name;
    $('#rsText').value = '';
    resetConsent();
    showErr($('#reasonError'), null);
    $('#dlgReason').showModal();
    $('#rsText').focus();
    try {
      const r = await api('GET', '/api/admin/access-reasons');
      $('#rsList').innerHTML = r.suggestions.map((x) => `<option value="${esc(x)}"></option>`).join('');
      $('#rsText').required = !!r.required;
      $('#rsText').placeholder = r.required ? 'Ex.: erro na emissão de nota no caixa 2' : 'Opcional';
    } catch (e) { await handleAuthError(e); }
  }
  const motivoNow = () => $('#rsText').value.replace(/\s+/g, ' ').trim();
  function proceed(w) {
    const motivo = motivoNow();
    const consent = rdpConsent && rdpConsent.ok ? rdpConsent.id : null;
    if (rdpKind === 'tela') {
      openRemote(rdpNode, { motivo, ...(consent ? { consent } : {}) }, w);
    } else {
      const q = new URLSearchParams();
      if (motivo) q.set('motivo', motivo);
      if (consent) q.set('consent', consent);
      const a = document.createElement('a');
      a.href = `/api/admin/members/${encodeURIComponent(rdpNode)}/rdp${q.toString() ? `?${q}` : ''}`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
    $('#dlgReason').close();
  }
  function consentReady(text) {
    clearTimeout(rdpTimer);
    rdpConsent.ok = true;
    $('#rsWait').textContent = text;
    $('#rsSkip').classList.add('hidden');
    $('#rsGo').textContent = goText();
    $('#rsGo').disabled = false;
  }
  async function waitConsent() {
    if (!rdpConsent || !$('#dlgReason').open) return;
    try {
      const c = await api('GET', `/api/admin/consents/${rdpConsent.id}`);
      if (c.status === 'permitido') {
        consentReady(`A loja permitiu${c.windowsUser ? ` (usuário ${c.windowsUser})` : ''}. Clique em "${goText()}" nos próximos 10 minutos.`);
        return;
      }
      if (c.status === 'negado' || c.status === 'sem_resposta' || c.status === 'cancelado') {
        const msg = c.status === 'negado' ? 'A loja não permitiu o acesso.'
          : c.status === 'sem_resposta' ? 'A loja não respondeu em 2 minutos (ou a máquina está sem o app 1.17).' : 'O pedido foi cancelado.';
        resetConsent();
        if (me && me.role === 'admin') $('#rsSkip').classList.remove('hidden');
        showErr($('#reasonError'), new Error(`${msg} Você pode pedir de novo.`));
        return;
      }
      $('#rsWait').textContent = c.deliveredAt
        ? 'A pergunta já apareceu na tela da loja. Esperando o Permitir (até 2 minutos)...'
        : 'Esperando a máquina receber o pedido (até 1 minuto)...';
    } catch (e) {
      if (await handleAuthError(e)) return;
    }
    rdpTimer = setTimeout(waitConsent, 3000);
  }
  $('#reasonForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const motivo = motivoNow();
    if (rdpConsent && rdpConsent.ok) { proceed(rdpKind === 'tela' ? window.open('', '_blank') : null); return; }
    if (rdpConsent) return;   // esperando a loja
    if ($('#rsText').required && motivo.length < 3) { showErr($('#reasonError'), new Error('Escreva o motivo do acesso (pelo menos 3 letras).')); return; }
    showErr($('#reasonError'), null);
    if (!me || me.role === 'cliente') { proceed(null); return; }
    const w = rdpKind === 'tela' ? window.open('', '_blank') : null;
    try {
      $('#rsGo').disabled = true;
      const r = await api('POST', `/api/admin/members/${encodeURIComponent(rdpNode)}/consent`, { kind: rdpKind, motivo });
      if (!r.required) { proceed(w); return; }
      if (w) w.close();
      rdpConsent = { id: r.id, ok: false };
      $('#rsText').disabled = true;
      $('#rsGo').textContent = 'Esperando a loja...';
      $('#rsWait').textContent = 'Esta loja pede autorização. Esperando a máquina receber o pedido (até 1 minuto)...';
      $('#rsWait').classList.remove('hidden');
      if (me.role === 'admin') $('#rsSkip').classList.remove('hidden');
      rdpTimer = setTimeout(waitConsent, 3000);
    } catch (e) {
      if (w) w.close();
      $('#rsGo').disabled = false;
      if (!(await handleAuthError(e))) showErr($('#reasonError'), e);
    }
  });
  $('#rsSkip').addEventListener('click', async () => {
    const motivo = motivoNow();
    if (motivo.length < 3) { showErr($('#reasonError'), new Error('Escreva o motivo do acesso (pelo menos 3 letras).')); return; }
    const skipReason = prompt('Emergência: por que abrir sem o Permitir da loja?\nVai para o registro de atividades e para o Telegram/WhatsApp.');
    if (skipReason === null) return;
    try {
      const r = await api('POST', `/api/admin/members/${encodeURIComponent(rdpNode)}/consent/skip`, { kind: rdpKind, motivo, skipReason });
      rdpConsent = { id: r.id, ok: false };
      $('#rsText').disabled = true;
      $('#rsWait').classList.remove('hidden');
      showErr($('#reasonError'), null);
      consentReady(`Autorização pulada (registrada). Clique em "${goText()}" nos próximos 10 minutos.`);
    } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#reasonError'), e);
    }
  });
  $('#dlgReason').addEventListener('close', () => { clearTimeout(rdpTimer); rdpTimer = null; rdpConsent = null; });
  document.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-rdp]');
    if (!b) return;
    ev.preventDefault();
    openReason(b.dataset.rdp, b.dataset.name);
  });

  // ---------- mensagem para a tela da máquina ----------
  let msgNode = null;
  // para quem vai: 'node' (uma máquina), 'net' (todas as máquinas da rede aberta) ou 'all' (todas as lojas, só administrador)
  let msgScope = 'node';
  async function openMsg(nodeId, name) {
    msgNode = nodeId;
    msgScope = 'node';
    $('#msgName').textContent = name;
    $('#msgText').value = '';
    $('#msgHist').innerHTML = '';
    showErr($('#msgError'), null);
    $('#dlgMsg').showModal();
    $('#msgText').focus();
    loadMsgHist();
  }
  let msgGroup = null;
  function openBulkMsg(scope, group) {
    if (scope === 'net' && !current) return;
    msgScope = scope;
    msgNode = null;
    msgGroup = group || null;
    $('#msgName').textContent = scope === 'net' ? `todas as máquinas de ${current.displayName}`
      : scope === 'group' ? `todas as máquinas do grupo ${group.name}` : 'todas as máquinas de todas as lojas';
    $('#msgText').value = '';
    $('#msgHist').innerHTML = `<p class="muted">${scope === 'net' ? 'Cada máquina desta rede recebe a mesma mensagem.'
      : scope === 'group' ? `Cada máquina das ${group.networks.length} lojas do grupo recebe a mesma mensagem.`
        : 'Cada máquina de todas as lojas recebe a mesma mensagem (a rede de suporte fica de fora).'} As que estão desligadas recebem ao ligar, em até 24 horas.</p>`;
    showErr($('#msgError'), null);
    $('#dlgMsg').showModal();
    $('#msgText').focus();
  }
  $('#btnMsgNet').addEventListener('click', () => openBulkMsg('net'));
  $('#btnMsgAll').addEventListener('click', () => openBulkMsg('all'));

  // ---------- grupos de lojas ----------
  let groupList = [];
  let grpEditing = null;   // id do grupo em edição (null = novo)
  async function loadGroups() {
    if (!me || me.role === 'cliente') { groupList = []; return; }
    try { groupList = await api('GET', '/api/admin/groups'); } catch { groupList = []; }
  }
  function renderGroupFilter() {
    const sel = $('#groupFilter');
    const was = sel.value;
    const names = groupList.map((g) => g.name);
    sel.innerHTML = '<option value="">Todos os grupos</option>' + names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join('');
    sel.value = names.includes(was) ? was : '';
    show(sel, names.length > 0);
  }
  $('#groupFilter').addEventListener('change', () => loadNetworks(true));
  function grpForm(g) {
    grpEditing = g ? g.id : null;
    $('#grpFormTitle').textContent = g ? `Editar ${g.name}` : 'Novo grupo';
    $('#grpName').value = g ? g.name : '';
    $('#grpNets').innerHTML = networks.filter((n) => !n.isSupport).map((n) => `<label class="check"><input type="checkbox" value="${n.id}"
      ${g && g.networks.includes(n.id) ? 'checked' : ''}> ${esc(n.displayName)}</label>`).join('') || '<span class="muted small">Nenhuma loja ainda.</span>';
    show($('#grpNew'), !!g);
    showErr($('#grpError'), null);
  }
  function renderGroups() {
    $('#grpRows').innerHTML = groupList.map((g) => `<tr><td><b>${esc(g.name)}</b></td>
      <td class="small">${esc(g.networkNames.map((nm) => (networks.find((n) => n.name === nm) || {}).displayName || nm).join(', ')) || '<span class="muted">nenhuma</span>'}</td>
      <td><div class="actions" style="margin:0">
        <button type="button" class="small secondary" data-gedit="${g.id}">Editar</button>
        <button type="button" class="small secondary" data-gmsg="${g.id}">Mensagem</button>
        <button type="button" class="small secondary" data-gpause="${g.id}">Pausar avisos</button>
        <button type="button" class="small secondary" data-gresume="${g.id}">Retomar avisos</button>
        <button type="button" class="small danger" data-gdel="${g.id}">Excluir</button></div></td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhum grupo ainda. Crie o primeiro abaixo.</td></tr>';
  }
  $('#btnGroups').addEventListener('click', async () => {
    await loadGroups();
    renderGroups();
    grpForm(null);
    $('#dlgGroups').showModal();
  });
  $('#grpNew').addEventListener('click', () => grpForm(null));
  $('#grpSave').addEventListener('click', async () => {
    const body = { name: $('#grpName').value, networks: $$('#grpNets input:checked').map((i) => Number(i.value)) };
    try {
      if (grpEditing) await api('PUT', `/api/admin/groups/${grpEditing}`, body);
      else await api('POST', '/api/admin/groups', body);
      await loadGroups();
      renderGroups();
      grpForm(null);
      loadNetworks(true);
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#grpError'), e); }
  });
  $('#grpRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    const g = groupList.find((x) => String(x.id) === (b.dataset.gedit || b.dataset.gmsg || b.dataset.gpause || b.dataset.gresume || b.dataset.gdel));
    if (!g) return;
    try {
      if (b.dataset.gedit) grpForm(g);
      else if (b.dataset.gmsg) { $('#dlgGroups').close(); openBulkMsg('group', g); }
      else if (b.dataset.gpause) {
        const h = prompt(`Pausar os avisos das ${g.networks.length} lojas do grupo "${g.name}" por quantas horas? (1 a 168)\nPedidos de ajuda e de entrada continuam avisando.`, '24');
        if (h === null) return;
        await api('POST', `/api/admin/groups/${g.id}/pause`, { hours: Number(h) });
        loadNetworks(true);
      } else if (b.dataset.gresume) {
        await api('DELETE', `/api/admin/groups/${g.id}/pause`);
        loadNetworks(true);
      } else if (b.dataset.gdel) {
        if (!confirm(`Excluir o grupo "${g.name}"? As lojas continuam como estão.`)) return;
        await api('DELETE', `/api/admin/groups/${g.id}`);
        await loadGroups();
        renderGroups();
        grpForm(null);
        loadNetworks(true);
      }
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#grpError'), e); }
  });
  async function loadMsgHist() {
    try {
      const list = await api('GET', `/api/admin/members/${encodeURIComponent(msgNode)}/messages`);
      $('#msgHist').innerHTML = list.length ? `<p class="muted">Últimas mensagens:</p><ul>${list.map((m) => `<li>${esc(m.text)}
        <span class="muted">(${esc(m.by)}, ${esc(fmtAgo(m.at))}, ${m.deliveredAt ? 'entregue' : 'esperando a máquina'})</span></li>`).join('')}</ul>` : '';
    } catch { /* ignora */ }
  }
  $('#msgForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      if (msgScope === 'node') {
        await api('POST', `/api/admin/members/${encodeURIComponent(msgNode)}/message`, { text: $('#msgText').value });
        $('#msgText').value = '';
        showErr($('#msgError'), null);
        loadMsgHist();
        return;
      }
      if (msgScope === 'all' && !confirm('Mandar esta mensagem para a tela de todas as máquinas de todas as lojas?')) return;
      if (msgScope === 'group' && !confirm(`Mandar esta mensagem para a tela de todas as máquinas do grupo ${msgGroup.name}?`)) return;
      const r = msgScope === 'net'
        ? await api('POST', `/api/admin/networks/${current.id}/message`, { text: $('#msgText').value })
        : msgScope === 'group'
          ? await api('POST', `/api/admin/groups/${msgGroup.id}/message`, { text: $('#msgText').value })
          : await api('POST', '/api/admin/messages/all', { text: $('#msgText').value });
      $('#msgText').value = '';
      showErr($('#msgError'), null);
      $('#msgHist').innerHTML = `<p>Enviada para ${Number(r.count)} máquina(s), ${Number(r.online)} ligada(s) agora. As outras recebem ao ligar, em até 24 horas.</p>`;
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#msgError'), e); }
  });

  // ---------- pedidos de ajuda ----------
  // ---------- conversas com as lojas ----------
  let chatNode = null;
  let chatTimer = null;
  async function loadChatCount() {
    if (!me || me.role === 'cliente') return null;
    try {
      const r = await api('GET', '/api/admin/chats');
      $('#chatCount').textContent = r.unread ? String(r.unread) : '';
      show($('#chatCount'), r.unread > 0);
      return r;
    } catch { return null; }
  }
  async function loadChats() {
    const r = await loadChatCount();
    if (!r) return;
    $('#chatList').innerHTML = r.conversations.length ? r.conversations.map((c) => `
      <div class="card" style="margin-bottom:8px;cursor:pointer" data-chat="${esc(c.nodeId)}" data-name="${esc(c.name)}">
        <b>${esc(c.name)}</b> <span class="small muted">(${esc(c.network)}, ${esc(fmtAgo(c.last.at))})</span>
        ${c.unread ? `<span class="badge warn">${esc(c.unread)} nova${c.unread === 1 ? '' : 's'}</span>` : ''}
        <div class="small">${c.last.from === 'loja' ? 'Loja' : esc(c.last.author)}: ${esc(c.last.text)}</div>
      </div>`).join('') : '<p class="muted">Nenhuma conversa nos últimos 30 dias.</p>';
  }
  $('#btnChats').addEventListener('click', () => { $('#dlgChats').showModal(); loadChats(); });
  $('#chatList').addEventListener('click', (ev) => {
    const c = ev.target.closest('[data-chat]');
    if (!c) return;
    $('#dlgChats').close();
    openChat(c.dataset.chat, c.dataset.name);
  });
  async function loadChat() {
    if (!chatNode) return;
    let list;
    try { list = await api('GET', `/api/admin/members/${encodeURIComponent(chatNode)}/chat?read=1`); } catch (e) { if (!(await handleAuthError(e))) showErr($('#chatError'), e); return; }
    const box = $('#chatHist');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.innerHTML = list.length ? list.map((m) => `<div class="chat-msg ${m.from === 'loja' ? 'loja' : 'suporte'}">
      <div class="small muted">${m.from === 'loja' ? `Loja${m.author ? ` (${esc(m.author)})` : ''}` : esc(m.author)} · ${esc(fmtDate(m.at))}${m.from === 'suporte' ? (m.deliveredAt ? ' · entregue' : ' · esperando a máquina') : ''}</div>
      <div class="help-text">${esc(m.text)}</div></div>`).join('') : '<p class="muted small">Nenhuma mensagem ainda. Escreva abaixo para começar.</p>';
    if (atBottom || box.dataset.first !== '0') { box.scrollTop = box.scrollHeight; box.dataset.first = '0'; }
    loadChatCount();
  }
  function openChat(nodeId, name) {
    chatNode = nodeId;
    $('#chatName').textContent = name;
    $('#chatText').value = '';
    $('#chatHist').innerHTML = '';
    $('#chatHist').dataset.first = '1';
    showErr($('#chatError'), null);
    $('#dlgChat').showModal();
    $('#chatText').focus();
    loadChat();
    clearInterval(chatTimer);
    chatTimer = setInterval(() => { if (document.visibilityState === 'visible') loadChat(); }, 5000);
  }
  $('#dlgChat').addEventListener('close', () => { clearInterval(chatTimer); chatTimer = null; chatNode = null; });
  $('#chatForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('POST', `/api/admin/members/${encodeURIComponent(chatNode)}/chat`, { text: $('#chatText').value });
      $('#chatText').value = '';
      showErr($('#chatError'), null);
      loadChat();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#chatError'), e); }
  });
  $('#chatText').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); $('#chatForm').requestSubmit(); }
  });

  async function loadHelpCount() {
    if (!me || me.role === 'cliente') return;
    try {
      const r = await api('GET', '/api/admin/help');
      $('#helpCount').textContent = r.open ? String(r.open) : '';
      show($('#helpCount'), r.open > 0);
      return r;
    } catch { return null; }
  }
  async function loadHelp() {
    const r = await loadHelpCount();
    if (!r) { showErr($('#helpError'), new Error('Não foi possível carregar os pedidos.')); return; }
    showErr($('#helpError'), null);
    $('#helpRows').innerHTML = r.requests.length ? r.requests.map((h) => `
      <div class="card ${h.handledAt ? 'muted' : ''}" style="margin-bottom:8px">
        <div><b>${esc(h.name)}</b> <span class="small muted">(${esc(h.network)}, <code>${esc(h.ip)}</code>, ${esc(fmtAgo(h.at))})</span></div>
        <div class="help-text">${esc(h.text)}</div>
        <div class="small">${h.handledAt ? `Resolvido por ${esc(h.handledBy || '')}, ${esc(fmtAgo(h.handledAt))}`
          : `<button class="small" data-help-done="${esc(h.id)}">Marcar como resolvido</button>`}</div>
      </div>`).join('') : '<p class="muted">Nenhum pedido de ajuda ainda.</p>';
  }
  $('#btnHelp').addEventListener('click', () => { $('#dlgHelp').showModal(); loadHelp(); });
  $('#helpRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-help-done]');
    if (!b) return;
    try { await api('POST', `/api/admin/help/${encodeURIComponent(b.dataset.helpDone)}/done`); loadHelp(); }
    catch (e) { if (!(await handleAuthError(e))) showErr($('#helpError'), e); }
  });

  // Botões de uma máquina: os de todo dia ficam à vista; o resto, num "Mais ▾" que abre ali mesmo (em grupos).
  // Cada botão diz quem pode usá-lo (all, staff ou admin) e só entra para quem pode: um grupo vazio não aparece.
  function memberActions(m) {
    const role = me ? me.role : 'cliente';
    const can = (who) => who === 'all' || (who === 'staff' && role !== 'cliente') || (who === 'admin' && role === 'admin');
    const b = (who, attrs, label, title = '', cls = 'secondary') => (can(who)
      ? `<button class="small ${cls}${who === 'staff' ? ' staff-only' : who === 'admin' ? ' admin-only' : ''}" ${attrs}${title ? ` title="${esc(title)}"` : ''}>${label}</button>` : '');
    const id = `data-name="${esc(m.name)}"`;
    const on = m.online;
    const main = [
      b('all', `data-rdp="${esc(m.id)}" ${id}`, 'RDP', 'Pede o motivo do acesso e baixa um arquivo .rdp para abrir a Área de Trabalho Remota (precisa estar na rede de suporte)', ''),
      on && remoteOn ? b('staff', `data-remote="${esc(m.id)}" ${id}`, 'Tela', 'Abre a Área de Trabalho Remota numa aba do navegador, pelo VPS, sem baixar arquivo (pede o usuário e a senha do Windows)') : '',
      b('staff', `data-chat="${esc(m.id)}" ${id}`, 'Conversa', 'Conversa nos dois sentidos com quem está na máquina (app RGConnect 1.19 ou mais novo)'),
      on ? b('staff', `data-shot="${esc(m.id)}" ${id}`, 'Print', 'Pede uma imagem da tela; a loja precisa aceitar (app 1.16+)') : '',
    ].join('');
    const groups = [
      ['Na máquina', [
        on ? b('staff', `data-msg="${esc(m.id)}" ${id}`, 'Mensagem', 'Aviso que aparece na tela desta máquina (app RGConnect 1.9 ou mais novo)') : '',
        on ? b('staff', `data-qa="${esc(m.id)}" ${id}`, 'Ações', 'Limpar a fila de impressão ou reiniciar um serviço cadastrado na rede (app 1.18+)') : '',
        on ? b('staff', `data-script="${esc(m.id)}"`, 'Script', 'Rodar um script aprovado pelo administrador nesta máquina (app 1.22+)') : '',
        b('staff', `data-install="${esc(m.id)}"`, 'Instalar', 'Instalar nesta máquina um programa cadastrado pelo administrador (app 1.23+)'),
        b('staff', `data-pgbackup="${esc(m.id)}" ${id}`, 'Backup do banco', 'Backup do banco PostgreSQL desta máquina no VPS, pela VPN (app 1.24+)'),
        m.reboot ? b('staff', `data-reboot-cancel="${esc(m.reboot.id)}" ${id}`, 'Cancelar reinício')
          : b('staff', `data-reboot="${esc(m.id)}" ${id}`, 'Reiniciar', 'Reinicia o Windows desta máquina agora ou num horário marcado, com aviso de 5 minutos na tela (app 1.15+)'),
        !m.online && m.inventory && m.inventory.hasMac ? b('staff', `data-wake="${esc(m.id)}" ${id}`, 'Ligar', 'Wake-on-LAN: pede a outra máquina ligada desta rede que acorde esta pela rede local') : '',
      ]],
      ['Informações', [
        b('all', `data-sessions="${esc(m.id)}" ${id}`, 'Sessões', 'Quando esteve online e quem conectou nela'),
        b('staff', `data-events="${esc(m.id)}" ${id}`, 'Erros', 'Programas que travaram, desligamentos inesperados, tela azul e erros de disco do log de eventos do Windows (app 1.20+)'),
        b('staff', `data-periph="${esc(m.id)}" ${id}`, 'Periféricos', 'Impressoras, portas COM (pinpad, balança) e aparelhos USB ligados; marque o que vigiar (app 1.21+)'),
        m.inventory ? b('staff', `data-inventory="${esc(m.id)}" ${id}`, 'Inventário', 'Sistema, memória, discos e programas instalados (informado pelo app)') : '',
        b('staff', `data-note="${esc(m.id)}" ${id}`, m.note ? 'Editar anotação' : 'Anotação', 'Anotação da equipe sobre esta máquina (aparece na busca)'),
      ]],
      ['Administração', [
        m.tempUntil ? b('staff', `data-temp-end="${esc(m.id)}" ${id}`, 'Encerrar acesso') : '',
        m.tempUntil ? b('admin', `data-temp-extend="${esc(m.id)}" ${id}`, 'Estender') : '',
        current.isSupport ? '' : m.exitUntil ? b('admin', `data-exit-off="${esc(m.id)}" ${id}`, 'Desligar internet')
          : b('admin', `data-exit="${esc(m.id)}" ${id}`, 'Navegar pela internet', 'Deixa a rede de suporte acessar sites pela internet desta máquina, por algumas horas'),
        b('admin', `data-routes="${esc(m.id)}" ${id}`, `Sub-redes${m.routes.length ? ` (${m.routes.length})` : ''}`),
        b('admin', `data-rename="${esc(m.id)}" ${id}`, 'Renomear'),
        m.expired ? '' : b('admin', `data-revoke="${esc(m.id)}" ${id}`, 'Revogar chave', 'Computador perdido ou roubado: só esta máquina para de conectar'),
        b('admin', `data-remove="${esc(m.id)}" ${id}`, 'Remover', '', 'danger'),
      ]],
    ].map(([title, items]) => [title, items.filter(Boolean)]).filter(([, items]) => items.length);
    const more = groups.length ? `<button class="small secondary more-toggle" data-more aria-expanded="false" title="Mais ações desta máquina">Mais ▾</button><div class="more-menu" hidden>${groups.map(([title, items]) =>
      `<div class="more-group"><div class="more-title">${esc(title)}</div><div class="more-items">${items.join('')}</div></div>`).join('')}</div>` : '';
    return `<div class="row-actions">${main}${more}</div>`;
  }

  async function loadMembers() {
    if (!current) return;
    const id = current.id;
    let list;
    try { list = await api('GET', `/api/admin/networks/${id}/members`); } catch (e) {
      if (await handleAuthError(e)) return;
      $('#memberRows').innerHTML = `<tr><td colspan="4" class="error">${esc(e.message)}</td></tr>`;
      return;
    }
    if (!current || current.id !== id) return;
    lastMembers = list;
    $('#memberRows').innerHTML = list.map((m) => `
      <tr>
        <td><span class="dot ${m.online ? 'on' : ''}"></span><b>${esc(m.name)}</b>
          <br><code class="muted small" title="nome na rede">${esc(m.fqdn)}</code>
          ${m.routes.filter((r) => r.approved).map((r) => `<br><span class="badge" title="sub-rede">${esc(r.cidr)}${r.mode === 'via' ? ' · 4via6' : ''}</span>`).join('')}
          ${m.routes.some((r) => r.advertised && !r.approved) ? '<br><span class="badge support">sub-rede aguardando aprovação</span>' : ''}
          ${m.appVersion ? `<br><span class="badge ${m.appOutdated ? 'warn' : ''}" title="Versão do app RGConnect que a máquina informou ${esc(fmtAgo(m.appReportedAt))}">app ${esc(m.appVersion)}${m.appOutdated ? ' · desatualizado' : ''}</span>` : ''}
          ${(m.health || []).map((h) => `<br><span class="badge ${h.level === 'info' ? '' : 'warn'}" title="${esc(h.hint)} (informado pelo app ${esc(fmtAgo(m.appReportedAt))})">${h.level === 'info' ? '' : '⚠ '}${esc(h.label)}</span>`).join('')}
          ${m.inventory && m.inventory.lowDisks.length ? `<br><span class="badge warn" title="Menos de 10% de espaço livre (informado pelo app ${esc(fmtAgo(m.inventory.reportedAt))})">⚠ disco quase cheio: ${esc(m.inventory.lowDisks.join(', '))}</span>` : ''}
          ${m.inventory && m.inventory.certsExpiring && m.inventory.certsExpiring.length ? m.inventory.certsExpiring.map((c) => `<br><span class="badge warn" title="Certificado digital instalado nesta máquina (informado pelo app). Renove antes de vencer para não parar a emissão de notas.">🔐 ${esc(c.name)}: ${c.days < 0 ? 'certificado vencido' : c.days === 0 ? 'vence hoje' : `vence em ${c.days} dia${c.days === 1 ? '' : 's'}`}</span>`).join('') : ''}
          ${m.reboot ? `<br><span class="badge warn" title="Pedido por ${esc(m.reboot.by)}${m.reboot.postponed ? '; a loja adiou uma vez' : ''}">🔄 reinício ${Date.parse(m.reboot.at) <= Date.now() ? (m.reboot.deliveredAt ? 'com aviso na tela' : 'esperando a máquina') : `marcado para ${esc(fmtDate(m.reboot.at))}`}</span>` : ''}
          ${m.online && m.metrics ? `<br>${metricsBadge(m.metrics)}` : ''}
          ${m.expired ? '<br><span class="badge warn" title="A chave desta máquina foi revogada: ela não conecta mais até entrar de novo">chave revogada</span>' : ''}
          ${m.tempUntil ? `<br><span class="badge support" title="Entrou por um convite temporário e será removida sozinha">temporária até ${esc(fmtDate(m.tempUntil))}</span>` : ''}
          ${m.note ? `<div class="machine-note small" title="Anotação de ${esc(m.noteBy || 'alguém da equipe')}, ${esc(fmtAgo(m.noteAt))}">${esc(m.note)}</div>` : ''}
          ${m.exitUntil ? `<br><span class="badge warn" title="Liberado por ${esc(m.exitBy || '')}. Desliga sozinho no fim.">🌐 suporte navega pela internet desta máquina até ${esc(fmtDate(m.exitUntil))}</span>` : ''}
          <span data-evbadge="${esc(m.id)}"></span></td>
        <td><code>${esc(m.ipv4)}</code> <button class="small secondary" data-copy="${esc(m.ipv4)}">Copiar</button></td>
        <td class="small">${m.online ? 'online agora' : esc(fmtAgo(m.lastSeen))}</td>
        <td>${memberActions(m)}</td>
      </tr>`).join('');
    show($('#noMembers'), list.length === 0);
    const old = list.filter((m) => m.appOutdated);
    $('#outdatedNotice').textContent = old.length
      ? `${old.length} máquina(s) com o app RGConnect desatualizado (versão atual: ${old[0].appLatest}): ${old.map((m) => m.name).join(', ')}. O app confere sozinho a cada 6 horas e se atualiza quando está ligado.`
      : '';
    show($('#outdatedNotice'), old.length > 0);
    const sick = list.filter((m) => (m.health || []).some((h) => h.level !== 'info'));
    $('#healthNotice').textContent = sick.length
      ? `${sick.length} máquina(s) com problema informado pelo app: ${sick.map((m) => m.name).join(', ')}. Passe o mouse sobre o selo para ver o que fazer. Quem informa é a própria máquina: serve de pista, não de prova.`
      : '';
    show($('#healthNotice'), sick.length > 0);
    if (me && me.role !== 'cliente') loadEventBadges(id);
  }
  // selo de erros do Windows nas últimas 24 horas (app 1.20+)
  async function loadEventBadges(id) {
    let sum;
    try { sum = await api('GET', `/api/admin/networks/${id}/events-summary`); } catch { return; }
    if (!current || current.id !== id) return;
    $$('[data-evbadge]').forEach((el) => {
      const x = sum[el.dataset.evbadge];
      el.innerHTML = x ? `<br><span class="badge ${x.serious || x.pdv ? 'warn' : ''}" title="Do log de eventos do Windows, informado pelo app. Clique em Erros para ver.">🧯 ${x.count} erro${x.count === 1 ? '' : 's'} do Windows em 24 h${x.pdv ? ` (${x.pdv} do PDV)` : ''}</span>` : '';
    });
  }
  // ---------- scripts aprovados ----------
  let scList = [];
  let scEditing = null;
  let scTimer = null;
  async function loadScripts() {
    try { scList = await api('GET', '/api/admin/scripts'); } catch (e) { if (!(await handleAuthError(e))) showErr($('#scError'), e); return; }
    $('#scRows').innerHTML = scList.map((x) => `<tr><td><b>${esc(x.name)}</b>${x.admin ? ' <span class="badge warn">administrador</span>' : ''}<br><span class="small muted">${esc(x.description)}</span></td>
      <td class="small">v${esc(x.version)} · ${esc(x.updatedBy)}, ${esc(fmtAgo(x.updatedAt))}</td>
      <td><div class="actions" style="margin:0"><button type="button" class="small secondary admin-only" data-scedit="${x.id}">Editar</button>
        <button type="button" class="small danger admin-only" data-scdel="${x.id}">Apagar</button></div></td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhum script ainda. O administrador cadastra abaixo.</td></tr>';
    const was = $('#scRunScript').value;
    $('#scRunScript').innerHTML = scList.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
    if (scList.some((x) => String(x.id) === was)) $('#scRunScript').value = was;
  }
  async function loadScriptNodes(checkId) {
    const nid = Number($('#scRunNet').value);
    if (!nid) { $('#scRunNodes').innerHTML = ''; return; }
    let list;
    try { list = await api('GET', `/api/admin/networks/${nid}/members`); } catch { list = []; }
    const multi = me.role === 'admin';
    $('#scRunNodes').innerHTML = list.filter((m) => m.online).map((m) => `<label class="check"><input type="${multi ? 'checkbox' : 'radio'}" name="scnode" value="${esc(m.id)}"
      ${String(m.id) === String(checkId) ? 'checked' : ''}> ${esc(m.name)}</label>`).join('') || '<span class="muted small">Nenhuma máquina online nesta rede.</span>';
  }
  async function loadRuns() {
    let r;
    try { r = await api('GET', '/api/admin/script-runs?limit=50'); } catch { return; }
    $('#scRuns').innerHTML = r.map((x) => `<tr><td class="small">${esc(fmtDate(x.createdAt))}</td><td>${esc(x.script)} <span class="muted small">v${esc(x.version)}</span></td>
      <td>${esc(x.name)}<br><span class="muted small">${esc(x.network)}</span></td><td class="small">${esc(x.by)}</td>
      <td class="small"><span class="badge ${['feito', 'pendente', 'entregue'].includes(x.status) ? '' : 'warn'}">${esc(x.statusText)}</span>${x.exitCode !== null && x.exitCode !== undefined ? ` código ${esc(x.exitCode)}` : ''}
        ${x.output ? `<details><summary>saída</summary><pre class="small" style="white-space:pre-wrap;max-height:240px;overflow:auto">${esc(x.output)}</pre></details>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">Nenhuma execução ainda.</td></tr>';
  }
  function scForm(x) {
    scEditing = x ? x.id : null;
    $('#scEditTitle').textContent = x ? `Editar ${x.name}` : 'Novo script';
    $('#scName').value = x ? x.name : '';
    $('#scDesc').value = x ? x.description : '';
    $('#scBody').value = x ? x.body : '';
    $('#scAdmin').checked = x ? x.admin : false;
  }
  async function openScripts(nodeId) {
    showErr($('#scError'), null);
    scForm(null);
    $('#dlgScripts').showModal();
    $('#scRunNet').innerHTML = networks.filter((n) => !n.isSupport).map((n) => `<option value="${n.id}">${esc(n.displayName)}</option>`).join('');
    if (nodeId && current) $('#scRunNet').value = String(current.id);
    await loadScripts();
    await loadScriptNodes(nodeId);
    loadRuns();
    clearInterval(scTimer);
    scTimer = setInterval(() => { if (document.visibilityState === 'visible') loadRuns(); }, 10000);
  }
  $('#dlgScripts').addEventListener('close', () => { clearInterval(scTimer); scTimer = null; });
  $('#btnScripts').addEventListener('click', () => openScripts(null));
  $('#scRunNet').addEventListener('change', () => loadScriptNodes(null));
  $('#scNew').addEventListener('click', () => scForm(null));
  $('#scSave').addEventListener('click', async () => {
    const body = { name: $('#scName').value, description: $('#scDesc').value, body: $('#scBody').value, admin: $('#scAdmin').checked };
    try {
      if (scEditing) await api('PUT', `/api/admin/scripts/${scEditing}`, body);
      else await api('POST', '/api/admin/scripts', body);
      scForm(null);
      showErr($('#scError'), null);
      loadScripts();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#scError'), e); }
  });
  $('#scRows').addEventListener('click', async (ev) => {
    const ed = ev.target.closest('[data-scedit]');
    const dl = ev.target.closest('[data-scdel]');
    try {
      if (ed) { scForm(scList.find((x) => String(x.id) === ed.dataset.scedit)); $('#scEditBox').open = true; }
      else if (dl) {
        const x = scList.find((y) => String(y.id) === dl.dataset.scdel);
        if (!confirm(`Apagar o script "${x.name}"? Pedidos que ainda não saíram não rodam mais.`)) return;
        await api('DELETE', `/api/admin/scripts/${x.id}`);
        loadScripts();
      }
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#scError'), e); }
  });
  $('#scRun').addEventListener('click', async () => {
    const nodes = $$('#scRunNodes input:checked').map((i) => i.value);
    const sc = scList.find((x) => String(x.id) === $('#scRunScript').value);
    if (!sc || !nodes.length) { showErr($('#scError'), new Error('Escolha o script e pelo menos uma máquina.')); return; }
    if (!confirm(`Rodar "${sc.name}" em ${nodes.length} máquina${nodes.length === 1 ? '' : 's'}?${sc.admin ? ' Precisa de administrador: alguém na loja aceita o aviso do Windows.' : ''}`)) return;
    try {
      const r = await api('POST', `/api/admin/scripts/${sc.id}/run`, { nodes });
      showErr($('#scError'), r.skipped.length ? new Error(`Ficaram de fora: ${r.skipped.map((x) => `${x.name || x.nodeId} (${x.reason})`).join(', ')}`) : null);
      loadRuns();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#scError'), e); }
  });

  // ---------- instalar programas ----------
  let inList = [];
  let inTimer = null;
  const inPicked = new Map();  // id da máquina -> "máquina (loja)"; continua marcado ao trocar de rede (administrador manda para várias lojas)
  const fmtMB = (b) => `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} MB`;
  async function loadInstallers() {
    try { inList = await api('GET', '/api/admin/installers'); } catch (e) { if (!(await handleAuthError(e))) showErr($('#inError'), e); return; }
    $('#inRows').innerHTML = inList.map((x) => `<tr><td><b>${esc(x.name)}</b><br><span class="small muted">parâmetros: <code>${esc(x.args || '(nenhum)')}</code></span></td>
      <td class="small">${esc(x.fileName)} · ${esc(fmtMB(x.bytes))}<br><code title="SHA-256 conferido pelo app antes de instalar">${esc(x.sha256.slice(0, 16))}…</code> · ${esc(x.uploadedBy)}, ${esc(fmtAgo(x.uploadedAt))}</td>
      <td><div class="actions" style="margin:0"><button type="button" class="small secondary admin-only" data-inargs="${x.id}">Parâmetros</button>
        <button type="button" class="small danger admin-only" data-indel="${x.id}">Apagar</button></div></td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhum instalador ainda. O administrador cadastra abaixo.</td></tr>';
    const was = $('#inRunInst').value;
    $('#inRunInst').innerHTML = inList.map((x) => `<option value="${x.id}">${esc(x.name)}</option>`).join('');
    if (inList.some((x) => String(x.id) === was)) $('#inRunInst').value = was;
  }
  function inPickedText() {
    $('#inPicked').textContent = inPicked.size ? `${inPicked.size} máquina${inPicked.size === 1 ? '' : 's'} marcada${inPicked.size === 1 ? '' : 's'}: ${[...inPicked.values()].join(', ')}` : '';
  }
  async function loadInstallNodes() {
    const nid = Number($('#inRunNet').value);
    if (!nid) { $('#inRunNodes').innerHTML = ''; return; }
    let list;
    try { list = await api('GET', `/api/admin/networks/${nid}/members`); } catch { list = []; }
    const net = networks.find((n) => n.id === nid);
    $('#inRunNodes').innerHTML = list.map((m) => `<label class="check" title="${m.online ? 'online agora' : 'offline: o pedido espera 1 hora a máquina ligar'}"><input type="checkbox" value="${esc(m.id)}"
      data-label="${esc(`${m.name} (${net ? net.displayName : ''})`)}" ${inPicked.has(String(m.id)) ? 'checked' : ''}> <span class="dot ${m.online ? 'on' : ''}"></span>${esc(m.name)}</label>`).join('')
      || '<span class="muted small">Nenhuma máquina nesta rede.</span>';
    inPickedText();
  }
  async function loadInstallRuns() {
    let r;
    try { r = await api('GET', '/api/admin/install-runs?limit=50'); } catch { return; }
    $('#inRuns').innerHTML = r.map((x) => `<tr><td class="small">${esc(fmtDate(x.createdAt))}</td><td>${esc(x.installer)}</td>
      <td>${esc(x.name)}<br><span class="muted small">${esc(x.network)}</span></td><td class="small">${esc(x.by)}</td>
      <td class="small"><span class="badge ${['feito', 'reiniciar', 'pendente', 'entregue'].includes(x.status) ? '' : 'warn'}">${esc(x.statusText)}</span>${x.exitCode !== null && x.exitCode !== undefined ? ` código ${esc(x.exitCode)}` : ''}
        ${x.detail ? `<br><span class="muted">${esc(x.detail)}</span>` : ''}</td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">Nenhuma instalação ainda.</td></tr>';
  }
  async function openInstall(nodeId) {
    showErr($('#inError'), null);
    inPicked.clear();
    $('#inProgress').textContent = '';
    $('#dlgInstall').showModal();
    $('#inRunNet').innerHTML = networks.filter((n) => !n.isSupport).map((n) => `<option value="${n.id}">${esc(n.displayName)}</option>`).join('');
    if (nodeId && current) {
      $('#inRunNet').value = String(current.id);
      const m = (lastMembers || []).find((x) => String(x.id) === String(nodeId));
      if (m) inPicked.set(String(m.id), `${m.name} (${current.displayName})`);
    }
    await loadInstallers();
    await loadInstallNodes();
    loadInstallRuns();
    clearInterval(inTimer);
    inTimer = setInterval(() => { if (document.visibilityState === 'visible') loadInstallRuns(); }, 10000);
  }
  $('#dlgInstall').addEventListener('close', () => { clearInterval(inTimer); inTimer = null; });
  $('#btnInstallProg').addEventListener('click', () => openInstall(null));
  $('#inRunNet').addEventListener('change', () => {
    // técnico manda para uma loja por vez: trocar de rede desmarca as outras
    if (me.role !== 'admin') inPicked.clear();
    loadInstallNodes();
  });
  $('#inRunNodes').addEventListener('change', (ev) => {
    const i = ev.target.closest('input[type=checkbox]');
    if (!i) return;
    if (i.checked) inPicked.set(i.value, i.dataset.label); else inPicked.delete(i.value);
    inPickedText();
  });
  $('#inUpload').addEventListener('click', async () => {
    const f = $('#inFile').files[0];
    const name = $('#inName').value.trim();
    if (!f || !name) { showErr($('#inError'), new Error('Dê um nome e escolha o arquivo.')); return; }
    if (f.size > 300 * 1048576) { showErr($('#inError'), new Error('O arquivo passa de 300 MB.')); return; }
    const q = new URLSearchParams({ name, file: f.name, args: $('#inArgs').value });
    $('#inUpload').disabled = true;
    $('#inProgress').textContent = `Enviando ${fmtMB(f.size)}...`;
    try {
      const res = await fetch(`/api/admin/installers?${q}`, {
        method: 'POST', body: f, credentials: 'same-origin', headers: { 'X-RGConnect': '1', 'Content-Type': 'application/octet-stream' },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { const e = new Error(data.error || `Erro ${res.status}`); e.status = res.status; throw e; }
      $('#inName').value = ''; $('#inArgs').value = ''; $('#inFile').value = '';
      $('#inProgress').textContent = `Cadastrado: ${data.name}.`;
      showErr($('#inError'), null);
      loadInstallers();
    } catch (e) {
      $('#inProgress').textContent = '';
      if (!(await handleAuthError(e))) showErr($('#inError'), e);
    } finally { $('#inUpload').disabled = false; }
  });
  $('#inRows').addEventListener('click', async (ev) => {
    const ar = ev.target.closest('[data-inargs]');
    const dl = ev.target.closest('[data-indel]');
    try {
      if (ar) {
        const x = inList.find((y) => String(y.id) === ar.dataset.inargs);
        const v = prompt(`Parâmetros da instalação silenciosa de "${x.name}":`, x.args);
        if (v === null) return;
        await api('PUT', `/api/admin/installers/${x.id}`, { args: v });
        loadInstallers();
      } else if (dl) {
        const x = inList.find((y) => String(y.id) === dl.dataset.indel);
        if (!confirm(`Apagar o instalador "${x.name}"? O arquivo sai do VPS e as instalações que ainda não começaram não acontecem mais.`)) return;
        await api('DELETE', `/api/admin/installers/${x.id}`);
        loadInstallers();
        loadInstallRuns();
      }
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#inError'), e); }
  });
  $('#inRun').addEventListener('click', async () => {
    const nodes = [...inPicked.keys()];
    const x = inList.find((y) => String(y.id) === $('#inRunInst').value);
    if (!x || !nodes.length) { showErr($('#inError'), new Error('Escolha o instalador e pelo menos uma máquina.')); return; }
    if (!confirm(`Instalar "${x.name}" em ${nodes.length} máquina${nodes.length === 1 ? '' : 's'}? Em cada uma, alguém na loja precisa aceitar o aviso do Windows.`)) return;
    try {
      const r = await api('POST', `/api/admin/installers/${x.id}/install`, { nodes });
      showErr($('#inError'), r.skipped.length ? new Error(`Ficaram de fora: ${r.skipped.map((y) => `${y.name || y.nodeId} (${y.reason})`).join(', ')}`) : null);
      inPicked.clear();
      loadInstallNodes();
      loadInstallRuns();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#inError'), e); }
  });

  // ---------- backup do banco da loja ----------
  let pgNode = null;
  const fmtSize = (b) => (b >= 1073741824 ? `${(b / 1073741824).toFixed(1)} GB` : b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.round(b / 1024)} KB`);
  const pgBadge = (r) => (r ? `<span class="badge ${r.status === 'feito' ? '' : 'warn'}">${esc(r.statusText)}</span>` : '<span class="muted">nenhum ainda</span>');
  async function loadPgBackups() {
    let r;
    try { r = await api('GET', '/api/admin/pg-backups'); } catch (e) { if (!(await handleAuthError(e))) showErr($('#pbListError'), e); return; }
    show($('#pbNotReady'), !r.serverReady);
    $('#pbList').innerHTML = r.machines.map((x) => `<tr><td><b>${esc(x.name)}</b><br><span class="muted small">${esc(x.network)}</span></td>
      <td class="small"><code>${esc(x.db)}</code> às ${esc(x.hour)}h${x.enabled ? '' : ' <span class="badge warn">desligado</span>'}</td>
      <td class="small">${pgBadge(x.last)} ${x.last ? esc(fmtAgo(x.last.at)) : ''}${x.lastOkAt ? `<br>último feito: ${esc(fmtDate(x.lastOkAt))}` : ''}</td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhuma máquina com backup do banco ainda.</td></tr>';
  }
  $('#btnPgBackups').addEventListener('click', () => { showErr($('#pbListError'), null); $('#dlgPgBackups').showModal(); loadPgBackups(); });
  async function loadPgBackup() {
    let r;
    try { r = await api('GET', `/api/admin/members/${encodeURIComponent(pgNode)}/pg-backup`); } catch (e) { if (!(await handleAuthError(e))) showErr($('#pgError'), e); return; }
    show($('#pgNotReady'), !r.serverReady);
    const c = r.config;
    $('#pgInfo').textContent = c
      ? `Banco ${c.db} (usuário ${c.user}, porta ${c.port}), todo dia às ${c.hour}h${c.enabled ? '' : ' (desligado)'}. Ligado por ${c.updatedBy}, ${fmtAgo(c.updatedAt)}.${c.lastOkAt ? ` Último backup feito: ${fmtDate(c.lastOkAt)}.` : ' Nenhum backup feito ainda.'}`
      : 'Backup do banco desligado nesta máquina.';
    if (c) { $('#pgDb').value = c.db; $('#pgUser').value = c.user; $('#pgPort').value = c.port; $('#pgHour').value = String(c.hour); $('#pgEnabled').checked = c.enabled; }
    show($('#pgOff'), !!c);
    $('#pgRuns').innerHTML = r.runs.map((x) => `<tr><td class="small">${esc(fmtDate(x.at))}</td><td class="small">${pgBadge(x)}${x.detail ? `<br><span class="muted">${esc(x.detail)}</span>` : ''}</td>
      <td class="small">${x.bytes ? esc(fmtSize(x.bytes)) : ''}${x.durationSec !== null && x.durationSec !== undefined ? ` em ${esc(Math.max(1, Math.round(x.durationSec / 60)))} min` : ''}</td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhum resultado ainda.</td></tr>';
  }
  function openPgBackup(nodeId, name) {
    pgNode = nodeId;
    $('#pgName').textContent = name;
    showErr($('#pgError'), null);
    $('#pgDb').value = ''; $('#pgUser').value = 'postgres'; $('#pgPort').value = '5432'; $('#pgHour').value = '2'; $('#pgEnabled').checked = true;
    $('#dlgPgBackup').showModal();
    loadPgBackup();
  }
  $('#pgSave').addEventListener('click', async () => {
    try {
      await api('PUT', `/api/admin/members/${encodeURIComponent(pgNode)}/pg-backup`, {
        db: $('#pgDb').value, user: $('#pgUser').value, port: Number($('#pgPort').value), hour: Number($('#pgHour').value), enabled: $('#pgEnabled').checked,
      });
      showErr($('#pgError'), null);
      loadPgBackup();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#pgError'), e); }
  });
  $('#pgOff').addEventListener('click', async () => {
    if (!confirm('Desligar o backup do banco desta máquina? Os backups já guardados no VPS continuam lá.')) return;
    try { await api('DELETE', `/api/admin/members/${encodeURIComponent(pgNode)}/pg-backup`); loadPgBackup(); } catch (e) { if (!(await handleAuthError(e))) showErr($('#pgError'), e); }
  });

  // ---------- periféricos do caixa ----------
  let periphNode = null;
  let periphTimer = null;
  const KIND_PT = { impressora: 'Impressora', porta_com: 'Porta COM', usb: 'USB' };
  async function loadPeriph() {
    if (!periphNode) return;
    let r;
    try { r = await api('GET', `/api/admin/members/${encodeURIComponent(periphNode)}/peripherals`); } catch (e) { if (!(await handleAuthError(e))) showErr($('#pfError'), e); return; }
    $('#pfInfo').textContent = r.reportedAt ? `Lista mandada pela máquina ${fmtAgo(r.reportedAt)}. Pedi uma lista nova: ela chega em até 1 minuto.`
      : 'A máquina ainda não mandou a lista (precisa do app 1.21 ou mais novo e estar ligada). Pedi agora: espere até 1 minuto.';
    const keys = new Set(r.devices.map((d) => d.key.toLowerCase()));
    const gone = r.watched.filter((w) => !keys.has(w.key.toLowerCase()));
    $('#pfRows').innerHTML = [...r.devices.map((d) => {
      const w = r.watched.find((x) => x.key.toLowerCase() === d.key.toLowerCase());
      return `<tr><td>${esc(KIND_PT[d.kind] || d.kind)}</td><td><b>${esc(d.name)}</b>${d.kind === 'usb' ? `<br><code class="muted small">${esc(d.key.slice(4))}</code>` : ''}</td>
        <td>${d.ok ? '<span class="dot on"></span> ligado' : '<span class="badge warn">offline</span>'}</td>
        <td>${w ? `<button type="button" class="small secondary" data-pfun="${esc(w.id)}">Parar de vigiar</button>` : `<button type="button" class="small" data-pfw="${esc(d.key)}">Vigiar</button>`}</td></tr>`;
    }), ...gone.map((w) => `<tr><td>${esc(KIND_PT[w.kind] || w.kind)}</td><td><b>${esc(w.name)}</b></td>
        <td><span class="badge warn">sumiu${w.missingSince ? ` ${esc(fmtAgo(w.missingSince))}` : ''}</span></td>
        <td><button type="button" class="small secondary" data-pfun="${esc(w.id)}">Parar de vigiar</button></td></tr>`)].join('')
      || '<tr><td colspan="4" class="muted">Nenhum aparelho na lista.</td></tr>';
  }
  function openPeriph(nodeId, name) {
    periphNode = nodeId;
    $('#pfName').textContent = name;
    $('#pfRows').innerHTML = '';
    showErr($('#pfError'), null);
    $('#dlgPeriph').showModal();
    loadPeriph();
    clearInterval(periphTimer);
    periphTimer = setInterval(() => { if (document.visibilityState === 'visible') loadPeriph(); }, 20000);
  }
  $('#dlgPeriph').addEventListener('close', () => { clearInterval(periphTimer); periphTimer = null; periphNode = null; });
  $('#pfRows').addEventListener('click', async (ev) => {
    const w = ev.target.closest('[data-pfw]');
    const u = ev.target.closest('[data-pfun]');
    try {
      if (w) await api('POST', `/api/admin/members/${encodeURIComponent(periphNode)}/peripherals/watch`, { key: w.dataset.pfw });
      else if (u) await api('DELETE', `/api/admin/members/${encodeURIComponent(periphNode)}/peripherals/watch/${encodeURIComponent(u.dataset.pfun)}`);
      else return;
      loadPeriph();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#pfError'), e); }
  });

  // ---------- erros do Windows de uma máquina ----------
  async function openEvents(nodeId, name) {
    $('#evName').textContent = name;
    $('#evRows').innerHTML = '';
    showErr($('#evError'), null);
    $('#dlgEvents').showModal();
    try {
      const [list, pdv] = await Promise.all([
        api('GET', `/api/admin/members/${encodeURIComponent(nodeId)}/events?days=30`),
        api('GET', `/api/admin/networks/${current.id}/pdv-programs`),
      ]);
      $('#evPdv').value = pdv.programs || '';
      $('#evRows').innerHTML = list.map((e) => `<tr><td class="small">${esc(fmtDate(e.at))}</td><td>${esc(e.label)}</td><td><b>${esc(e.app)}</b></td><td class="small">${esc(e.detail)}</td></tr>`).join('')
        || '<tr><td colspan="4" class="muted">Nenhum erro nos últimos 30 dias (ou a máquina ainda não tem o app 1.20).</td></tr>';
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#evError'), e); }
  }
  $('#evPdvSave').addEventListener('click', async () => {
    try {
      const r = await api('PUT', `/api/admin/networks/${current.id}/pdv-programs`, { programs: $('#evPdv').value });
      $('#evPdv').value = r.programs;
      showErr($('#evError'), null);
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#evError'), e); }
  });

  $('#btnRefresh').addEventListener('click', () => { loadNetworks(); loadMembers(); loadDevices(); });

  // ---------- ligações entre redes ----------
  async function loadLinks() {
    if (!current || !$('#linksCard') || me.role !== 'admin') return;
    const id = current.id;
    let all;
    try { all = await api('GET', '/api/admin/links'); } catch (e) {
      if (e.status === 403) return;   // técnico: o cartão nem aparece
      if (await handleAuthError(e)) return;
      $('#linkRows').innerHTML = `<tr><td colspan="4" class="error">${esc(e.message)}</td></tr>`;
      return;
    }
    if (!current || current.id !== id) return;
    const mine = all.filter((l) => l.from.id === id || l.to.id === id);
    $('#linkRows').innerHTML = mine.map((l) => `
      <tr>
        <td>${esc(l.from.displayName)}${l.from.id === id ? ' <span class="badge">esta rede</span>' : ''}
          <br><span class="muted small">${l.machines ? `só: ${esc(l.machines.map((m) => m.name).join(', '))}` : 'todas as máquinas'}</span></td>
        <td>${esc(l.to.displayName)}${l.to.id === id ? ' <span class="badge">esta rede</span>' : ''}</td>
        <td class="small">${esc(fmtAgo(String(l.createdAt).replace(" ", "T") + "Z"))}${l.createdBy ? ` · ${esc(l.createdBy)}` : ''}</td>
        <td><div class="row-actions"><button class="small danger" data-unlink="${l.id}" data-desc="${esc(l.from.displayName)} → ${esc(l.to.displayName)}">Remover</button></div></td>
      </tr>`).join('');
    show($('#noLinks'), mine.length === 0);
    show($('#linkSupportNote'), !!current.isSupport);
  }
  $('#linkRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-unlink]');
    if (!b) return;
    if (!confirm(`Remover a ligação ${b.dataset.desc}?\nAs duas redes voltam a ficar isoladas nesse sentido.`)) return;
    try { await api('DELETE', `/api/admin/links/${encodeURIComponent(b.dataset.unlink)}`); loadLinks(); } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });
  // ---------- aparelhos da rede local ----------
  const DEV_STATE = {
    ok: ['respondendo', 'ok'],
    falhando: ['falhou no último teste', 'warn'],
    sem_resposta: ['sem resposta', 'bad'],
    fora_da_rede: ['fora da rede local da máquina que testa', 'warn'],
    sem_verificacao: ['sem verificação (nenhuma máquina com o app 1.10 ligada)', ''],
  };
  async function loadDevices() {
    if (!current || me.role === 'cliente') return;
    const id = current.id;
    let list;
    try { list = await api('GET', `/api/admin/networks/${id}/devices`); } catch (e) {
      if (await handleAuthError(e)) return;
      $('#devRows').innerHTML = `<tr><td colspan="4" class="error">${esc(e.message)}</td></tr>`;
      return;
    }
    if (!current || current.id !== id) return;
    $('#devRows').innerHTML = list.map((d) => {
      const [txt, cls] = DEV_STATE[d.state] || [d.state, ''];
      const quando = d.lastOkAt ? `respondeu ${esc(fmtAgo(d.lastOkAt))}` : 'ainda não respondeu';
      return `
      <tr>
        <td>${esc(d.name)}</td>
        <td><code>${esc(d.ip)}:${esc(String(d.port))}</code></td>
        <td><span class="badge ${cls}">${esc(txt)}</span><br><span class="muted small">${quando}</span></td>
        <td><div class="row-actions"><button class="small danger admin-only" data-dev-del="${esc(String(d.id))}" data-name="${esc(d.name)}">Remover</button></div></td>
      </tr>`;
    }).join('');
    show($('#noDevs'), list.length === 0);
  }
  $('#btnDevAdd').addEventListener('click', () => {
    $('#devForm').reset();
    showErr($('#devError'), null);
    $('#dlgDev').showModal();
    $('#devName').focus();
  });
  $('#devForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('POST', `/api/admin/networks/${current.id}/devices`, { name: $('#devName').value, ip: $('#devIp').value, port: Number($('#devPort').value) });
      $('#dlgDev').close();
      loadDevices();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#devError'), e); }
  });
  $('#devRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-dev-del]');
    if (!b) return;
    if (!confirm(`Parar de vigiar ${b.dataset.name}?`)) return;
    try { await api('DELETE', `/api/admin/networks/${current.id}/devices/${encodeURIComponent(b.dataset.devDel)}`); loadDevices(); }
    catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });
  // máquinas da rede de origem: só para ligação de um sentido
  async function loadLinkMachines() {
    const dir = $('#lkDir').value;
    const other = networks.find((n) => String(n.id) === $('#lkOther').value);
    const origin = dir === 'in' ? other : current;
    show($('#lkMachines'), dir !== 'both' && !!origin);
    if (dir === 'both' || !origin) return;
    $('#lkOrigin').textContent = origin.displayName;
    $('#lkList').innerHTML = '<span class="muted small">Carregando...</span>';
    try {
      const list = await api('GET', `/api/admin/networks/${origin.id}/members`);
      if ($('#lkOther').value !== String(other.id) || $('#lkDir').value !== dir) return;
      $('#lkList').innerHTML = list.length
        ? list.map((m) => `<label class="check"><input type="checkbox" value="${esc(m.id)}"> ${esc(m.name)} <code class="muted small">&nbsp;${esc(m.ipv4)}</code></label>`).join('')
        : '<span class="muted small">Esta rede ainda não tem máquinas.</span>';
    } catch (e) { $('#lkList').textContent = e.message; }
  }
  const linkWho = () => document.querySelector('input[name=lkWho]:checked').value;
  document.querySelectorAll('input[name=lkWho]').forEach((r) => r.addEventListener('change', () => show($('#lkList'), linkWho() === 'some')));
  $('#lkDir').addEventListener('change', loadLinkMachines);
  function updateLinkDirs() {
    const other = networks.find((n) => String(n.id) === $('#lkOther').value);
    if (!other) { $('#lkDir').innerHTML = ''; return; }
    $('#lkDir').innerHTML = [
      ['out', `Só ${current.displayName} inicia conexões para ${other.displayName}`],
      ['in', `Só ${other.displayName} inicia conexões para ${current.displayName}`],
      ['both', 'As duas redes iniciam conexões uma para a outra'],
    ].map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('');
    loadLinkMachines();
  }
  $('#btnLink').addEventListener('click', () => {
    const others = networks.filter((n) => n.id !== current.id);
    $('#lkName').textContent = current.displayName;
    showErr($('#linkError'), null);
    $('#lkConfirm').checked = false;
    $('#lkSave').disabled = true;
    document.querySelector('input[name=lkWho][value=some]').checked = true;
    show($('#lkList'), true);
    $('#lkOther').innerHTML = others.map((n) => `<option value="${n.id}">${esc(n.displayName)}${n.isSupport ? ' (suporte)' : ''}</option>`).join('');
    updateLinkDirs();
    if (!others.length) { showErr($('#linkError'), new Error('Crie outra rede para poder ligá-las.')); }
    $('#dlgLink').showModal();
  });
  $('#lkOther').addEventListener('change', updateLinkDirs);
  $('#lkConfirm').addEventListener('change', () => { $('#lkSave').disabled = !$('#lkConfirm').checked || !$('#lkOther').value; });
  $('#linkForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const other = Number($('#lkOther').value);
    const dir = $('#lkDir').value;
    const body = dir === 'in' ? { fromId: other, toId: current.id } : { fromId: current.id, toId: other, both: dir === 'both' };
    if (dir !== 'both' && linkWho() === 'some') {
      body.machines = [...$$('#lkList input[type=checkbox]')].filter((c) => c.checked).map((c) => c.value);
      if (!body.machines.length) { showErr($('#linkError'), new Error('Marque pelo menos uma máquina, ou escolha "Todas as máquinas da rede".')); return; }
    }
    try {
      await api('POST', '/api/admin/links', body);
      $('#dlgLink').close();
      loadLinks();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#linkError'), e); }
  });

  // ---------- limpeza de máquinas antigas ----------
  let staleList = [];
  const staleChecks = () => $$('#stRows input[type=checkbox]');
  function updateStaleButton() {
    const n = staleChecks().filter((c) => c.checked).length;
    $('#stRemove').disabled = n === 0;
    $('#stRemove').textContent = n ? `Remover selecionadas (${n})` : 'Remover selecionadas';
    $('#stAll').checked = n > 0 && n === staleChecks().length;
  }
  async function searchStale() {
    showErr($('#stError'), null);
    try {
      const r = await api('GET', `/api/admin/networks/${current.id}/stale?days=${encodeURIComponent($('#stDays').value)}`);
      staleList = r.machines;
      $('#stSummary').textContent = staleList.length
        ? `${staleList.length} máquina(s) offline há ${r.days} dias ou mais. Nada vem marcado: escolha o que remover.`
        : `Nenhuma máquina está offline há ${r.days} dias ou mais.`;
      $('#stRows').innerHTML = staleList.map((m) => `
        <tr>
          <td><label class="check" style="margin:0"><input type="checkbox" value="${esc(m.id)}"> <b>${esc(m.name)}</b></label></td>
          <td><code>${esc(m.ipv4)}</code></td>
          <td class="small">${esc(fmtAgo(m.lastSeen))}</td>
          <td class="small">${m.servesSubnets ? '<span class="badge">serve sub-rede</span>' : ''}</td>
        </tr>`).join('');
      show($('#stResult'), true);
      updateStaleButton();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#stError'), e); }
  }
  $('#btnStale').addEventListener('click', () => {
    $('#stName').textContent = current.displayName;
    show($('#stResult'), false);
    showErr($('#stError'), null);
    $('#stRemove').disabled = true;
    $('#dlgStale').showModal();
    searchStale();
  });
  $('#stSearch').addEventListener('click', searchStale);
  $('#stAll').addEventListener('change', () => { staleChecks().forEach((c) => { c.checked = $('#stAll').checked; }); updateStaleButton(); });
  $('#stRows').addEventListener('change', updateStaleButton);
  $('#stRemove').addEventListener('click', async () => {
    const chosen = staleChecks().filter((c) => c.checked);
    const names = chosen.map((c) => staleList.find((m) => m.id === c.value)?.name).filter(Boolean);
    const withRoutes = chosen.some((c) => staleList.find((m) => m.id === c.value)?.servesSubnets);
    if (!confirm(`Remover ${names.length} máquina(s)?\n\n${names.join('\n')}${withRoutes ? '\n\nAtenção: alguma serve uma sub-rede (rede local da loja).' : ''}\n\nElas perdem o acesso e precisam entrar de novo.`)) return;
    try {
      const r = await api('POST', `/api/admin/networks/${current.id}/stale/remove`, {
        days: Number($('#stDays').value), ids: chosen.map((c) => c.value),
      });
      await searchStale();
      showErr($('#stError'), r.skipped.length ? new Error(`${r.removed.length} removida(s). ${r.skipped.length} foi(ram) preservada(s): voltou(aram) ao ar ou mudou(aram) desde a busca.`) : null);
      loadNetworks(true); loadMembers();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#stError'), e); }
  });

  // ---------- inventário (informado pelo app) ----------
  const fmtMb = (mb) => (mb >= 1024 ? `${(mb / 1024).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} GB` : `${mb} MB`);
  async function openInventory(nodeId) {
    let inv;
    try { inv = await api('GET', `/api/admin/members/${encodeURIComponent(nodeId)}/inventory`); } catch (e) {
      if (!(await handleAuthError(e))) alert(e.message);
      return;
    }
    $('#invName').textContent = inv.name;
    $('#invWhen').textContent = `Informado pelo app ${fmtAgo(inv.reportedAt)}. Quem informa é a própria máquina: serve de pista, não de prova.`;
    const rows = [
      ['Sistema', [inv.os, inv.osBuild && `build ${inv.osBuild}`].filter(Boolean).join(' · ')],
      ['Computador', [inv.manufacturer, inv.model].filter(Boolean).join(' ')],
      ['Processador', [inv.cpu, inv.cores && `${inv.cores} núcleos lógicos`].filter(Boolean).join(' · ')],
      ['Memória', inv.ramMb ? fmtMb(inv.ramMb) : ''],
    ].filter((r) => r[1]);
    $('#invInfo').innerHTML = rows.map(([k, v]) => `<tr><td><b>${esc(k)}</b></td><td>${esc(v)}</td></tr>`).join('');
    $('#invDisks').innerHTML = inv.disks.map((d) => {
      const low = d.freeMb / d.totalMb < 0.1;
      return `<tr><td>${esc(d.name)}</td><td>${esc(fmtMb(d.totalMb))}</td><td>${low ? '<span class="badge warn">' : ''}${esc(fmtMb(d.freeMb))} (${Math.round((d.freeMb / d.totalMb) * 100)}%)${low ? '</span>' : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="3" class="muted">Nenhum disco informado.</td></tr>';
    $('#invNics').innerHTML = inv.nics.map((n) => `<tr><td>${esc(n.name)}${n.wireless ? ' <span class="badge">Wi-Fi</span>' : ''}</td><td><code>${esc(n.mac)}</code></td><td><code>${esc(n.lanIp)}</code></td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Nenhuma placa informada.</td></tr>';
    show($('#invWifiOnly'), inv.nics.length > 0 && inv.nics.every((n) => n.wireless));
    const dias = (iso) => Math.floor((Date.parse(iso) - Date.now()) / 86400e3);
    $('#invCerts').innerHTML = (inv.certs || []).map((c) => {
      const d = dias(c.notAfter);
      const quando = `${new Date(c.notAfter).toLocaleDateString('pt-BR')} (${d < 0 ? 'vencido' : d === 0 ? 'hoje' : `${d} dia${d === 1 ? '' : 's'}`})`;
      return `<tr><td>${esc(c.name)}</td><td><code>${esc(c.doc)}</code></td><td>${d <= 30 ? `<span class="badge warn">${esc(quando)}</span>` : esc(quando)}</td></tr>`;
    }).join('') || '<tr><td colspan="3" class="muted">Nenhum certificado informado (precisa do app 1.12 ou mais novo).</td></tr>';
    $('#invProgCount').textContent = inv.programs.length;
    $('#invFilter').value = '';
    const draw = () => {
      const q = $('#invFilter').value.trim().toLowerCase();
      const list = inv.programs.filter((p) => !q || p.name.toLowerCase().includes(q));
      $('#invProgs').innerHTML = list.map((p) => `<tr><td>${esc(p.name)}</td><td class="small">${esc(p.version)}</td></tr>`).join('')
        || '<tr><td colspan="2" class="muted">Nenhum programa.</td></tr>';
    };
    $('#invFilter').oninput = draw;
    draw();
    $('#dlgInventory').showModal();
  }

  $('#memberRows').addEventListener('click', async (ev) => {
    const tog = ev.target.closest('[data-more]');
    if (tog) {
      const menu = tog.nextElementSibling;
      const open = menu.hidden;
      menu.hidden = !open;
      tog.setAttribute('aria-expanded', String(open));
      tog.textContent = open ? 'Mais ▴' : 'Mais ▾';
      return;
    }
    const menu = ev.target.closest('.more-menu');
    if (menu && ev.target.closest('button')) { // escolheu uma ação: fecha o "Mais"
      menu.hidden = true;
      const t = menu.previousElementSibling;
      t.setAttribute('aria-expanded', 'false');
      t.textContent = 'Mais ▾';
    }
    const r = ev.target.closest('[data-rename]');
    const d = ev.target.closest('[data-remove]');
    const rt = ev.target.closest('[data-routes]');
    const rv = ev.target.closest('[data-revoke]');
    const te = ev.target.closest('[data-temp-end]');
    const tx = ev.target.closest('[data-temp-extend]');
    const ss = ev.target.closest('[data-sessions]');
    const iv = ev.target.closest('[data-inventory]');
    const wk = ev.target.closest('[data-wake]');
    const ex = ev.target.closest('[data-exit]');
    const xo = ev.target.closest('[data-exit-off]');
    const nt = ev.target.closest('[data-note]');
    const mg = ev.target.closest('[data-msg]');
    const ct = ev.target.closest('[data-chat]');
    if (ct) { openChat(ct.dataset.chat, ct.dataset.name); return; }
    const evb = ev.target.closest('[data-events]');
    if (evb) { openEvents(evb.dataset.events, evb.dataset.name); return; }
    const pfb = ev.target.closest('[data-periph]');
    if (pfb) { openPeriph(pfb.dataset.periph, pfb.dataset.name); return; }
    const scb = ev.target.closest('[data-script]');
    if (scb) { openScripts(scb.dataset.script); return; }
    const pgb = ev.target.closest('[data-pgbackup]');
    if (pgb) { openPgBackup(pgb.dataset.pgbackup, pgb.dataset.name); return; }
    const inb = ev.target.closest('[data-install]');
    if (inb) { openInstall(inb.dataset.install); return; }
    const sh = ev.target.closest('[data-shot]');
    const qa = ev.target.closest('[data-qa]');
    const rb = ev.target.closest('[data-reboot]');
    const rc = ev.target.closest('[data-reboot-cancel]');
    const rm = ev.target.closest('[data-remote]');
    try {
      if (rm) {
        openReason(rm.dataset.remote, rm.dataset.name, 'tela');
      } else if (qa) {
        openActions(qa.dataset.qa, qa.dataset.name);
      } else if (sh) {
        openShot(sh.dataset.shot, sh.dataset.name);
      } else if (rb) {
        openReboot(rb.dataset.reboot, rb.dataset.name);
      } else if (rc) {
        if (!confirm(`Cancelar o reinício de "${rc.dataset.name}"?`)) return;
        await api('DELETE', `/api/admin/reboots/${rc.dataset.rebootCancel}`);
        loadMembers();
      } else if (mg) {
        openMsg(mg.dataset.msg, mg.dataset.name);
      } else if (nt) {
        openNote(nt.dataset.note, nt.dataset.name, lastMembers.find((m) => String(m.id) === nt.dataset.note));
      } else if (ex) {
        openExit(ex.dataset.exit, ex.dataset.name);
      } else if (xo) {
        if (!confirm(`Desligar agora a navegação pela internet de "${xo.dataset.name}"? Quem estiver usando volta para a própria internet.`)) return;
        await api('DELETE', `/api/admin/members/${xo.dataset.exitOff}/exit`);
        loadMembers();
      } else if (iv) {
        openInventory(iv.dataset.inventory);
      } else if (wk) {
        if (!confirm(`Ligar "${wk.dataset.name}" pela rede local (Wake-on-LAN)?\nOutra máquina ligada desta rede manda o sinal. Só funciona se a placa de rede e a BIOS estiverem com o Wake-on-LAN ativado e o computador estiver no cabo.`)) return;
        const r = await api('POST', `/api/admin/members/${wk.dataset.wake}/wake`, {});
        alert(`Pedido enviado. ${r.relays.join(', ')} vai mandar o sinal no próximo minuto. Se a máquina ligar, ela aparece online em 1 a 3 minutos.`);
      } else if (ss) {
        openSessions(ss.dataset.sessions, ss.dataset.name);
      } else if (rv) {
        if (!confirm(`Revogar a chave de "${rv.dataset.name}"? Ela para de conectar na hora, as outras máquinas não mudam nada. Para voltar, a máquina precisa entrar de novo (convite ou senha da rede).`)) return;
        await api('POST', `/api/admin/members/${rv.dataset.revoke}/revoke`, {});
        loadMembers();
      } else if (te) {
        if (!confirm(`Encerrar agora o acesso temporário de "${te.dataset.name}"? A máquina é removida da rede.`)) return;
        await api('POST', `/api/admin/members/${te.dataset.tempEnd}/temp/end`, {});
        loadMembers(); loadNetworks(true);
      } else if (tx) {
        const h = prompt(`Manter "${tx.dataset.name}" por mais quantas horas, a partir de agora? (1 a 168)`, '4');
        if (!h) return;
        await api('POST', `/api/admin/members/${tx.dataset.tempExtend}/temp/extend`, { hours: Number(h) });
        loadMembers();
      } else if (rt) {
        openRoutes(rt.dataset.routes, rt.dataset.name);
      } else if (r) {
        const name = prompt('Novo nome da máquina:', r.dataset.name);
        if (!name) return;
        await api('PATCH', `/api/admin/members/${r.dataset.rename}`, { name });
        loadMembers();
      } else if (d) {
        if (!confirm(`Remover a máquina "${d.dataset.name}" da rede? Ela perde o acesso imediatamente.`)) return;
        await api('DELETE', `/api/admin/members/${d.dataset.remove}`);
        loadMembers(); loadNetworks(true);
      }
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- navegar pela internet de uma loja ----------
  let exitNode = null;
  function openExit(id, name) {
    exitNode = id;
    $('#exName').textContent = name;
    $('#exHours').value = '4';
    showErr($('#exitError'), null);
    $('#dlgExit').showModal();
  }
  $('#exitForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showErr($('#exitError'), null);
    try {
      await api('POST', `/api/admin/members/${exitNode}/exit`, { hours: Number($('#exHours').value) });
      $('#dlgExit').close();
      loadMembers();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#exitError'), e); }
  });

  // ---------- busca em todas as redes ----------
  let searchTimer = null;
  let searchSeq = 0;

  function searching() { return $('#search').value.trim().length > 0; }

  function updateDetailVisibility() {
    const s = searching();
    show($('#searchCard'), s);
    show($('#emptyDetail'), !s && !current);
    show($('#detail'), !s && !!current);
  }

  async function runSearch() {
    updateDetailVisibility();
    if (!searching()) return;
    const seq = ++searchSeq;
    let r;
    try { r = await api('GET', `/api/admin/machines?q=${encodeURIComponent($('#search').value.trim())}`); } catch (e) {
      if (await handleAuthError(e)) return;
      $('#searchRows').innerHTML = `<tr><td colspan="5" class="error">${esc(e.message)}</td></tr>`;
      return;
    }
    if (seq !== searchSeq) return;
    $('#searchCount').textContent = r.total > r.results.length ? `(${r.results.length} de ${r.total})` : `(${r.total})`;
    $('#searchRows').innerHTML = r.results.length ? r.results.map((m) => `
      <tr>
        <td><span class="dot ${m.online ? 'on' : ''}"></span><b>${esc(m.name)}</b>
          ${m.routes.filter((x) => x.approved).map((x) => `<br><span class="badge">${esc(x.cidr)}</span>`).join('')}
          ${m.note ? `<div class="machine-note small">${esc(m.note)}</div>` : ''}</td>
        <td><code>${esc(m.ipv4)}</code> <button class="small secondary" data-copy="${esc(m.ipv4)}">Copiar</button></td>
        <td><a href="#" data-goto-net="${m.networkId}">${esc(m.networkDisplay)}</a></td>
        <td class="small">${m.online ? 'online agora' : esc(fmtAgo(m.lastSeen))}</td>
        <td><button class="small secondary" data-rdp="${esc(m.id)}" data-name="${esc(m.name)}">RDP</button></td>
      </tr>`).join('') : '<tr><td colspan="5" class="muted small">Nenhuma máquina encontrada.</td></tr>';
  }

  $('#search').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 250);
  });
  $('#btnClearSearch').addEventListener('click', () => { $('#search').value = ''; runSearch(); });
  $('#searchRows').addEventListener('click', (ev) => {
    const a = ev.target.closest('[data-goto-net]');
    if (!a) return;
    ev.preventDefault();
    $('#search').value = '';
    selectNetwork(Number(a.dataset.gotoNet));
    updateDetailVisibility();
  });

  // ---------- pedidos de entrada ----------
  async function loadRequests() {
    if (!current || me.role === 'cliente') return;
    const id = current.id;
    let list;
    try { list = await api('GET', `/api/admin/networks/${id}/requests`); } catch (e) {
      if (await handleAuthError(e)) return;
      return;
    }
    if (!current || current.id !== id) return;
    $('#reqRows').innerHTML = list.map((r) => `
      <tr>
        <td><b>${esc(r.hostname)}</b></td>
        <td class="small">${esc(r.ip)}</td>
        <td class="small">${esc(fmtDate(r.createdAt))}</td>
        <td style="white-space:nowrap">
          <button class="small" data-req-ok="${r.id}">Aprovar</button>
          <button class="small danger" data-req-no="${r.id}" data-name="${esc(r.hostname)}">Recusar</button>
        </td>
      </tr>`).join('');
    show($('#reqCard'), list.length > 0);
  }

  $('#reqRows').addEventListener('click', async (ev) => {
    const ok = ev.target.closest('[data-req-ok]');
    const no = ev.target.closest('[data-req-no]');
    if (!ok && !no) return;
    if (no && !confirm(`Recusar a entrada de "${no.dataset.name}"?`)) return;
    try {
      await api('POST', `/api/admin/networks/${current.id}/requests/${(ok || no).dataset[ok ? 'reqOk' : 'reqNo']}`, { approve: !!ok });
      loadRequests();
      loadNetworks(true);
      if (ok) setTimeout(loadMembers, 8000);
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- sub-redes ----------
  let routesNode = null;

  function renderRoutes(data) {
    const routes = data.member.routes;
    $('#rtRows').innerHTML = routes.length ? routes.map((r) => {
      let state;
      if (r.serving) state = '<span class="dot on"></span>ativa';
      else if (r.approved && !r.advertised) state = '<span class="dot"></span>aprovada, falta rodar o comando na máquina';
      else if (r.advertised && !r.approved) state = '<span class="dot"></span>anunciada, aguardando aprovação';
      else state = '<span class="dot"></span>aprovada (máquina offline ou sem anunciar)';
      return `<tr>
        <td><code>${esc(r.cidr)}</code></td>
        <td class="small">${r.mode === 'via' ? `sem conflito<br><span class="muted">site ${r.siteId}</span>` : 'direto'}</td>
        <td class="small"><code>${esc(r.howToAccess)}</code></td>
        <td class="small">${state}</td>
        <td style="white-space:nowrap">${r.approved
          ? `<button class="small danger" data-route-off="${esc(r.route)}">Remover</button>`
          : `<button class="small" data-route-on="${esc(r.route)}">Aprovar</button>`}</td>
      </tr>`;
    }).join('') : '<tr><td colspan="5" class="muted small">Nenhuma sub-rede ainda.</td></tr>';
    $('#rtWin').textContent = data.commands.windows;
    $('#rtLinux').textContent = data.commands.linux;
  }

  async function openRoutes(nodeId, name) {
    routesNode = nodeId;
    $('#rtName').textContent = name;
    $('#rtName2').textContent = name;
    showErr($('#rtError'), null);
    $('#rtCidr').value = '';
    try {
      renderRoutes(await api('GET', `/api/admin/members/${nodeId}/routes`));
      $('#dlgRoutes').showModal();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  }

  $('#rtForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showErr($('#rtError'), null);
    try {
      const mode = $('input[name=rtMode]:checked').value;
      const r = await api('POST', `/api/admin/members/${routesNode}/routes`, { cidr: $('#rtCidr').value, mode });
      renderRoutes(r);
      $('#rtCidr').value = '';
      loadMembers();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#rtError'), e); }
  });

  $('#rtRows').addEventListener('click', async (ev) => {
    const on = ev.target.closest('[data-route-on]');
    const off = ev.target.closest('[data-route-off]');
    if (!on && !off) return;
    if (off && !confirm('Remover esta sub-rede? O acesso pela VPN para essa faixa para na hora.')) return;
    try {
      const r = await api('PATCH', `/api/admin/members/${routesNode}/routes`, {
        route: (on || off).dataset[on ? 'routeOn' : 'routeOff'], approved: !!on,
      });
      renderRoutes(r);
      loadMembers();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- criar / editar rede ----------
  function openNetForm(net) {
    editing = net;
    $('#netFormTitle').textContent = net ? `Configurar ${net.displayName}` : 'Nova rede';
    show($('#nfNameWrap'), !net);
    $('#nfName').value = '';
    $('#nfDisplay').value = net ? net.displayName : '';
    $('#nfDesc').value = net ? net.description : '';
    $('#nfPass').value = '';
    $('#nfPassLabel').textContent = net ? 'Nova senha da rede (deixe vazio para manter)' : 'Senha da rede';
    $('#nfMax').value = net ? net.maxMembers : 50;
    $('#nfJoin').checked = net ? net.joinEnabled : true;
    $('#nfApproval').checked = net ? net.requireApproval : false;
    $('#nfNotify').checked = net ? net.notifyOffline : false;
    $('#nfSpeed').checked = net ? !!net.speedTest : false;
    $('#nfConsent').checked = net ? !!net.requireConsent : false;
    $('#nfSupport').checked = net ? net.isSupport : false;
    $('#nfPorts').value = net ? (net.allowedPorts || []).join(', ') : '';
    $('#nfServices').value = net ? net.quickServices || '' : '';
    // horário de acesso: só ao configurar uma rede que já existe
    const sched = net && net.schedule;
    show($('#nfSchedBox'), !!net);
    $('#nfSchedOn').checked = !!sched;
    show($('#nfSchedWrap'), !!sched);
    $$('#nfSchedDays input').forEach((c) => { c.checked = sched ? sched.days.includes(Number(c.value)) : Number(c.value) >= 1 && Number(c.value) <= 6; });
    $('#nfSchedStart').value = sched ? sched.start : '08:00';
    $('#nfSchedEnd').value = sched ? sched.end : '18:00';
    showErr($('#netFormError'), null);
    $('#dlgNet').showModal();
  }

  $('#nfSchedOn').addEventListener('change', () => show($('#nfSchedWrap'), $('#nfSchedOn').checked));
  $('#btnNewNet').addEventListener('click', () => openNetForm(null));
  $('#dFlags').addEventListener('click', async (ev) => {
    if (!current) return;
    try {
      if (ev.target.closest('[data-sched-open]')) {
        const h = prompt(`Abrir "${current.displayName}" fora do horário por quantas horas? (1 a 24)\nO suporte e as redes ligadas voltam a alcançar a loja. Vai para o registro e para o Telegram e o WhatsApp.`, '4');
        if (h === null) return;
        await api('POST', `/api/admin/networks/${current.id}/open`, { hours: Number(h) });
        await loadNetworks();
      } else if (ev.target.closest('[data-pause]')) {
        const h = prompt(`Pausar os avisos de "${current.displayName}" por quantas horas? (1 a 168, ou seja, até 7 dias)\nMáquina offline, disco, problemas da máquina e aparelhos da rede local ficam em silêncio. Pedidos de ajuda e de entrada continuam avisando. Quando acabar, chega um aviso com o que estiver fora.`, '24');
        if (h === null) return;
        await api('POST', `/api/admin/networks/${current.id}/pause`, { hours: Number(h) });
        await loadNetworks();
      } else if (ev.target.closest('[data-resume]')) {
        await api('DELETE', `/api/admin/networks/${current.id}/pause`);
        await loadNetworks();
      } else if (ev.target.closest('[data-sched-close]')) {
        if (!confirm(`Encerrar agora o acesso fora do horário de "${current.displayName}"? Quem estiver conectado de fora perde o acesso em cerca de 1 minuto.`)) return;
        await api('DELETE', `/api/admin/networks/${current.id}/open`);
        await loadNetworks();
      }
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });
  $('#btnEditNet').addEventListener('click', () => openNetForm(current));

  $('#netForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const body = {
      displayName: $('#nfDisplay').value,
      description: $('#nfDesc').value,
      maxMembers: Number($('#nfMax').value),
      joinEnabled: $('#nfJoin').checked,
      requireApproval: $('#nfApproval').checked,
      notifyOffline: $('#nfNotify').checked,
      speedTest: $('#nfSpeed').checked,
      requireConsent: $('#nfConsent').checked,
      isSupport: $('#nfSupport').checked,
      allowedPorts: $('#nfPorts').value,
      quickServices: $('#nfServices').value,
    };
    if ($('#nfPass').value) body.password = $('#nfPass').value;
    if (editing) {
      body.schedule = $('#nfSchedOn').checked ? {
        days: $$('#nfSchedDays input').filter((c) => c.checked).map((c) => Number(c.value)),
        start: $('#nfSchedStart').value, end: $('#nfSchedEnd').value,
      } : null;
    }
    try {
      let saved;
      if (editing) {
        saved = await api('PATCH', `/api/admin/networks/${editing.id}`, body);
      } else {
        body.name = $('#nfName').value;
        if (!body.password) throw new Error('Informe a senha da rede.');
        saved = await api('POST', '/api/admin/networks', body);
      }
      $('#dlgNet').close();
      await loadNetworks();
      selectNetwork(saved.id);
    } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#netFormError'), e);
    }
  });

  $('#btnDelNet').addEventListener('click', async () => {
    if (!current) return;
    const typed = prompt(`Isso remove a rede "${current.displayName}" e desconecta todas as ${current.memberCount} máquinas.\n` +
      `Para confirmar, digite o nome técnico: ${current.name}`);
    if (typed !== current.name) return;
    try {
      await api('DELETE', `/api/admin/networks/${current.id}`);
      current = null;
      selectNetwork(null);
      loadNetworks();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- convites ----------
  async function loadInvites() {
    if (!current || me.role === 'cliente') return;
    let list;
    try { list = await api('GET', `/api/admin/networks/${current.id}/invites`); } catch (e) {
      if (await handleAuthError(e)) return;
      return;
    }
    $('#inviteRows').innerHTML = list.length ? list.map((i) => `
      <tr>
        <td><code>${esc(i.code)}</code> <button class="small secondary" data-copy="${esc(i.link)}">Copiar link</button></td>
        <td>${i.uses}/${i.maxUses}</td>
        <td class="small">${esc(fmtDate(i.expiresAt))}</td>
        <td class="small">${i.accessHours ? `<span class="badge support" title="Cada máquina que entrar é removida sozinha depois desse tempo">temporário: ${i.accessHours} h</span>` : 'permanente'}</td>
        <td class="small">${esc(i.note)}</td>
        <td><button class="small danger" data-del-invite="${i.id}">Cancelar</button></td>
      </tr>`).join('') : '<tr><td colspan="6" class="muted small">Nenhum convite ativo.</td></tr>';
    loadKeys();
  }

  // chaves de instalação em massa ativas (só administradores)
  async function loadKeys() {
    if (!current || me.role !== 'admin') return;
    const id = current.id;
    let list;
    try { list = await api('GET', `/api/admin/networks/${id}/keys`); } catch (e) {
      if (await handleAuthError(e)) return;
      return;
    }
    if (!current || current.id !== id) return;
    $('#keyRows').innerHTML = list.map((k) => `
      <tr>
        <td>${k.reusable ? 'Reutilizável' : 'Uso único'}</td>
        <td class="small">${esc(fmtDate(k.createdAt))}</td>
        <td class="small">${esc(fmtDate(k.expiresAt))}</td>
        <td><button class="small danger" data-revoke-key="${esc(k.id)}" data-reusable="${k.reusable ? 1 : 0}">Revogar</button></td>
      </tr>`).join('');
    show($('#noKeys'), list.length === 0);
  }

  $('#keyRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-revoke-key]');
    if (!b) return;
    if (!confirm(`Revogar esta chave${b.dataset.reusable === '1' ? ' reutilizável' : ''}? Ninguém mais consegue entrar com ela. As máquinas que já entraram continuam na rede.`)) return;
    try {
      await api('DELETE', `/api/admin/networks/${current.id}/keys/${b.dataset.revokeKey}`);
      loadKeys();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  $('#btnInvite').addEventListener('click', () => {
    showErr($('#inviteError'), null);
    $('#dlgInvite').showModal();
  });

  $('#ivTemp').addEventListener('change', () => show($('#ivTempWrap'), $('#ivTemp').checked));
  $('#inviteForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const inv = await api('POST', `/api/admin/networks/${current.id}/invites`, {
        hours: Number($('#ivHours').value), maxUses: Number($('#ivUses').value), note: $('#ivNote').value,
        accessHours: $('#ivTemp').checked ? Number($('#ivAccess').value) : 0,
      });
      $('#ivTemp').checked = false; show($('#ivTempWrap'), false);
      $('#dlgInvite').close();
      $('#ivNote').value = '';
      $('#siLink').textContent = inv.link;
      $('#siApp').textContent = `${location.origin}/download/RGConnect.exe?convite=${inv.code}`;
      $('#siPs').textContent = `irm ${location.origin}/entrar.ps1?convite=${inv.code} | iex`;
      $('#siPsSilent').textContent = `powershell -NoProfile -ExecutionPolicy Bypass -Command "irm '${location.origin}/entrar.ps1?convite=${inv.code}&silencioso=1' | iex"`;
      $('#siPhone').textContent = `${location.origin}/celular?convite=${inv.code}`;
      $('#dlgShowInvite').showModal();
      loadInvites();
    } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#inviteError'), e);
    }
  });

  $('#inviteRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-del-invite]');
    if (!b) return;
    try {
      await api('DELETE', `/api/admin/networks/${current.id}/invites/${b.dataset.delInvite}`);
      loadInvites();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- chave direta ----------
  $('#btnKey').addEventListener('click', () => {
    show($('#keyResult'), false);
    show($('#kSubmit'), true);
    showErr($('#keyError'), null);
    $('#dlgKey').showModal();
  });

  $('#keyForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const k = await api('POST', `/api/admin/networks/${current.id}/keys`, {
        hours: Number($('#kHours').value), reusable: $('#kReusable').checked,
      });
      $('#kKey').textContent = k.key;
      $('#kWin').textContent = k.commands.windows;
      $('#kLinux').textContent = k.commands.linux;
      show($('#keyResult'), true);
      show($('#kSubmit'), false);
      loadKeys();
    } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#keyError'), e);
    }
  });

  // ---------- histórico dos avisos (Telegram e WhatsApp) ----------
  const noticeKinds = {
    join_request: 'Pedido de entrada', resumo_semanal: 'Resumo semanal', maquina_nova: 'Máquina nova', offline: 'Máquina offline', online: 'Máquina voltou',
    offline_rede: 'Rede inteira offline', online_rede: 'Rede voltou',
    teste: 'Teste', verificacao: 'Verificação da conexão', aviso: 'Aviso',
  };
  function markNoticeHealth(h) {
    const bad = !!(h && h.failing);
    $('#btnNotices').textContent = bad ? 'Avisos enviados ⚠' : 'Avisos enviados';
    $('#btnNotices').title = bad ? 'A última tentativa de mandar um aviso FALHOU. Clique para ver o motivo.' : 'Últimos avisos enviados pelo Telegram e pelo WhatsApp, e as falhas';
  }
  async function loadNotices() {
    try {
      const r = await api('GET', '/api/admin/notifications/history?limit=100');
      markNoticeHealth(r.health);
      const h = r.health;
      $('#noticeSummary').textContent = h.lastOkAt
        ? `Último sucesso: ${fmtDate(h.lastOkAt)} (${fmtAgo(h.lastOkAt)}). Falhas nas últimas 24 h: ${h.failures24h}.`
        : `Nenhum aviso entregue ainda. Falhas nas últimas 24 h: ${h.failures24h}.`;
      $('#noticeAlert').textContent = h.failing
        ? `A última tentativa falhou${h.lastFailAt ? ` (${fmtAgo(h.lastFailAt)})` : ''}. Veja o erro abaixo. Mensagens marcadas com [WhatsApp]: confira WHATSAPP_PHONE e WHATSAPP_API_KEY no .env. As outras: confira TELEGRAM_BOT_TOKEN e TELEGRAM_CHAT_ID. Depois de mudar o .env, rode: docker compose up -d panel.`
        : '';
      show($('#noticeAlert'), !!h.failing);
      $('#noticeRows').innerHTML = r.rows.length ? r.rows.map((x) => `
        <tr>
          <td class="small" style="white-space:nowrap">${esc(fmtDate(x.ts))}</td>
          <td class="small">${esc(noticeKinds[x.kind] || x.kind)}</td>
          <td class="small">${x.ok ? '✅ enviado' : '❌ falhou'}</td>
          <td class="small">${esc(x.text)}</td>
          <td class="small">${esc(x.error)}</td>
        </tr>`).join('') : '<tr><td colspan="5" class="muted small">Nenhum aviso registrado ainda.</td></tr>';
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  }
  $('#btnNotices').addEventListener('click', async () => { $('#dlgNotices').showModal(); await loadNotices(); });
  $('#noticeTest').addEventListener('click', async () => {
    try { await api('POST', '/api/admin/notifications/test', {}); } catch (e) { if (await handleAuthError(e)) return; }
    loadNotices();
  });

  // resumo semanal: mostra como sairia agora e deixa mandar na hora
  const htmlToText = (html) => new DOMParser().parseFromString(html, 'text/html').body.textContent;
  $('#weeklyPreview').addEventListener('click', async () => {
    try {
      const r = await api('GET', '/api/admin/weekly-summary');
      $('#weeklyText').textContent = htmlToText(r.html);
      $('#weeklyWhen').textContent = r.enabled && r.channels ? `(sai sozinho: ${r.schedule}, horário de Brasília)`
        : r.channels ? '(envio automático desligado no .env)' : '(configure o Telegram ou o WhatsApp no .env para receber)';
      $('#weeklySend').disabled = !r.channels;
      show($('#weeklyBox'), true);
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });
  $('#weeklySend').addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/admin/weekly-summary/send', {});
      const foi = [r.telegram && 'Telegram', r.whatsapp && 'WhatsApp', r.email && 'e-mail'].filter(Boolean);
      alert(`Resumo enviado pelo ${foi.join(' e ')}.`);
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
    loadNotices();
  });

  $('#btnTestNotify').addEventListener('click', async () => {
    try {
      const r = await api('POST', '/api/admin/notifications/test', {});
      const foi = [r.telegram && 'Telegram', r.whatsapp && 'WhatsApp', r.email && 'e-mail'].filter(Boolean);
      alert(`Mensagem de teste enviada${foi.length ? ` pelo ${foi.join(' e ')}` : ''}.`);
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- usuários ----------
  const roleNames = { admin: 'Administrador', tecnico: 'Técnico', cliente: 'Cliente' };
  // caixas de marcar com as redes (contas cliente)
  const netChecks = (selected = []) => (networks.length ? networks.map((n) => `<label class="check"><input type="checkbox" value="${n.id}"${selected.includes(n.id) ? ' checked' : ''}> ${esc(n.displayName)} <code class="muted">${esc(n.name)}</code></label>`).join('')
    : '<span class="muted">Nenhuma rede cadastrada.</span>');
  const checkedNets = (box) => [...box.querySelectorAll('input[type=checkbox]')].filter((c) => c.checked).map((c) => Number(c.value));
  let netsUser = null;

  async function loadUsers() {
    const list = await api('GET', '/api/admin/users');
    $('#userRows').innerHTML = list.map((u) => { const mine = u.username === me.username; return `
      <tr${u.disabled ? ' style="opacity:.55"' : ''}>
        <td><b>${esc(u.username)}</b>${u.displayName ? `<br><span class="small muted">${esc(u.displayName)}</span>` : ''}
          ${u.disabled ? '<br><span class="badge">desativado</span>' : ''}</td>
        <td><div class="cell-stack">${u.owner ? 'Administrador (dono)' : `<select data-user-role="${u.id}"${mine ? ' disabled title="Você não pode rebaixar a própria conta. Peça a outro administrador."' : ''}>
          ${Object.entries(roleNames).map(([k, v]) => `<option value="${k}"${u.role === k ? ' selected' : ''}>${v}</option>`).join('')}</select>`}
          ${u.role === 'cliente' ? `<br><span class="small muted">${u.networks.length ? esc(u.networks.map((id) => (networks.find((n) => n.id === id) || { displayName: `#${id}` }).displayName).join(', ')) : 'nenhuma rede'}</span>
            <button class="small secondary" data-user-nets="${u.id}" data-name="${esc(u.username)}" data-nets="${esc(JSON.stringify(u.networks))}">Redes</button>` : ''}</div></td>
        <td class="small">${u.totp ? `sim<br><span class="muted" title="Códigos de recuperação do 2FA que ainda valem">${u.recoveryLeft} código(s) de recuperação</span>` : 'não'}</td>
        <td class="small">${u.owner ? '-' : esc(u.lastLogin ? fmtDate(u.lastLogin.replace(' ', 'T') + 'Z') : 'nunca')}</td>
        <td><div class="row-actions">${u.owner ? '<span class="small muted">gerenciado no .env</span>' : `
          <button class="small secondary" data-user-pass="${u.id}" data-name="${esc(u.username)}">Nova senha</button>
          <button class="small secondary" data-user-totp="${u.id}" data-name="${esc(u.username)}">${u.totp ? 'Redefinir 2FA' : 'Ativar 2FA'}</button>
          ${u.totp ? `<button class="small secondary" data-user-nototp="${u.id}" data-name="${esc(u.username)}">Tirar 2FA</button>` : ''}
          <button class="small secondary" data-user-toggle="${u.id}" data-disabled="${u.disabled ? 1 : 0}" data-name="${esc(u.username)}" data-admin="${u.role === 'admin' ? 1 : 0}"${mine ? ' disabled title="Você não pode desativar a própria conta. Peça a outro administrador."' : ''}>${u.disabled ? 'Reativar' : 'Desativar'}</button>
          <button class="small danger" data-user-del="${u.id}" data-name="${esc(u.username)}" data-admin="${u.role === 'admin' ? 1 : 0}"${mine ? ' disabled title="Você não pode remover a própria conta. Peça a outro administrador."' : ''}>Remover</button>`}</div></td>
      </tr>`; }).join('');
  }

  // QR code do autenticador, desenhado aqui no navegador (o segredo nunca vai para um serviço externo)
  function drawQr(uri) {
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(uri);
      qr.make();
      $('#totpQr').innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
      const svg = $('#totpQr svg');
      if (svg) { svg.style.width = '220px'; svg.style.height = '220px'; svg.style.display = 'block'; }
      show($('#totpQrWrap'), true);
    } catch { show($('#totpQrWrap'), false); }   // sem QR, o segredo em texto continua valendo
  }

  function clearTotp() {
    show($('#totpBox'), false);
    $('#totpQr').innerHTML = '';
    $('#totpSecret').textContent = '';
    $('#totpUri').textContent = '';
    show($('#totpQrWrap'), false);
  }

  function showTotp(u) {
    if (!u.totpSecret) { clearTotp(); return; }
    $('#totpUser').textContent = u.username;
    $('#totpSecret').textContent = u.totpSecret;
    $('#totpUri').textContent = u.totpUri;
    drawQr(u.totpUri);
    show($('#totpBox'), true);
    $('#totpBox').scrollIntoView({ block: 'nearest' });
  }
  // fechar o diálogo apaga o QR e o segredo da tela
  $('#dlgUsers').addEventListener('close', clearTotp);

  $('#btnUsers').addEventListener('click', async () => {
    try {
      show($('#totpBox'), false);
      showErr($('#userError'), null);
      $('#ufNets').innerHTML = netChecks();
      show($('#ufNetsWrap'), $('#ufRole').value === 'cliente');
      await loadUsers();
      $('#dlgUsers').showModal();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  $('#userForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showErr($('#userError'), null);
    try {
      const u = await api('POST', '/api/admin/users', {
        username: $('#ufName').value, displayName: $('#ufDisplay').value, password: $('#ufPass').value,
        role: $('#ufRole').value, totp: $('#ufTotp').checked,
        ...($('#ufRole').value === 'cliente' ? { networks: checkedNets($('#ufNets')) } : {}),
      });
      $('#ufName').value = ''; $('#ufDisplay').value = ''; $('#ufPass').value = '';
      showTotp(u);
      await loadUsers();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#userError'), e); }
  });

  $('#ufRole').addEventListener('change', () => show($('#ufNetsWrap'), $('#ufRole').value === 'cliente'));
  $('#userNetsForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('PATCH', `/api/admin/users/${netsUser}`, { networks: checkedNets($('#unNets')) });
      $('#dlgUserNets').close();
      await loadUsers();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#userNetsError'), e); }
  });

  $('#userRows').addEventListener('change', async (ev) => {
    const sel = ev.target.closest('[data-user-role]');
    if (!sel) return;
    if (sel.value === 'cliente' && !confirm('Mudar para cliente? A conta passa a ver só as redes que você escolher em "Redes" (por enquanto, nenhuma).')) { loadUsers(); return; }
    if (sel.value === 'tecnico' && !confirm('Mudar o papel para técnico? Se era administrador, perde o acesso às ações de administrador na hora.')) { loadUsers(); return; }
    try { await api('PATCH', `/api/admin/users/${sel.dataset.userRole}`, { role: sel.value }); }
    catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
    loadUsers();
  });

  $('#userRows').addEventListener('click', async (ev) => {
    const b = ev.target.closest('button');
    if (!b) return;
    try {
      if (b.dataset.userNets) {
        netsUser = b.dataset.userNets;
        $('#unName').textContent = b.dataset.name;
        $('#unNets').innerHTML = netChecks(JSON.parse(b.dataset.nets || '[]'));
        showErr($('#userNetsError'), null);
        $('#dlgUserNets').showModal();
        return;
      } else if (b.dataset.userPass) {
        const p = prompt(`Nova senha para ${b.dataset.name} (mín. 10 caracteres):`);
        if (!p) return;
        await api('PATCH', `/api/admin/users/${b.dataset.userPass}`, { password: p });
        alert('Senha alterada. As sessões abertas dessa conta foram encerradas: ela precisa entrar de novo.');
      } else if (b.dataset.userTotp) {
        if (!confirm(`Gerar um novo segredo de 2FA para ${b.dataset.name}? O código antigo deixa de valer e as sessões abertas dessa conta são encerradas.`)) return;
        showTotp(await api('PATCH', `/api/admin/users/${b.dataset.userTotp}`, { resetTotp: true }));
      } else if (b.dataset.userNototp) {
        if (!confirm(`Tirar o 2FA de ${b.dataset.name}?`)) return;
        await api('PATCH', `/api/admin/users/${b.dataset.userNototp}`, { removeTotp: true });
      } else if (b.dataset.userToggle) {
        const disabling = b.dataset.disabled !== '1';
        if (disabling && !confirm(`Desativar ${b.dataset.name}?${b.dataset.admin === '1' ? ' É um administrador.' : ''} Ele é desconectado na hora.`)) return;
        await api('PATCH', `/api/admin/users/${b.dataset.userToggle}`, { disabled: disabling });
      } else if (b.dataset.userDel) {
        if (!confirm(`Remover o usuário ${b.dataset.name}?${b.dataset.admin === '1' ? ' É um administrador.' : ''} Ele perde o acesso na hora e isso não tem volta.`)) return;
        await api('DELETE', `/api/admin/users/${b.dataset.userDel}`);
      } else return;
      await loadUsers();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- meu 2FA ----------
  function open2fa() {
    $('#m2Pass').value = ''; $('#m2Old').value = ''; $('#m2Code').value = '';
    show($('#m2CodeWrap'), !!me.twoFactor);
    show($('#my2faStart'), true); show($('#my2faConfirm'), false);
    $('#m2Qr').innerHTML = ''; $('#m2Secret').textContent = '';
    showErr($('#my2faError'), null);
    if (!$('#dlgMy2fa').open) $('#dlgMy2fa').showModal();
  }
  $('#btnMy2fa').addEventListener('click', open2fa);
  $('#need2faBtn').addEventListener('click', open2fa);
  // fechar apaga o QR e o segredo da tela
  $('#dlgMy2fa').addEventListener('close', () => { $('#m2Qr').innerHTML = ''; $('#m2Secret').textContent = ''; });
  $('#my2faStart').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showErr($('#my2faError'), null);
    try {
      const r = await api('POST', '/api/admin/me/2fa', { password: $('#m2Pass').value, code: $('#m2Old').value || undefined });
      $('#m2Pass').value = ''; $('#m2Old').value = '';
      try {
        const qr = window.qrcode(0, 'M'); qr.addData(r.uri); qr.make();
        $('#m2Qr').innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
        const svg = $('#m2Qr svg'); if (svg) { svg.style.width = '220px'; svg.style.height = '220px'; svg.style.display = 'block'; }
      } catch { $('#m2Qr').innerHTML = ''; }   // sem QR, o segredo em texto continua valendo
      $('#m2Secret').textContent = r.secret;
      show($('#my2faStart'), false); show($('#my2faConfirm'), true);
      $('#m2Code').focus();
    } catch (e) {
      if (e.data && e.data.needTotp) show($('#m2CodeWrap'), true);
      if (!(await handleAuthError(e))) showErr($('#my2faError'), e);
    }
  });
  $('#my2faConfirm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showErr($('#my2faError'), null);
    try {
      await api('POST', '/api/admin/me/2fa/confirm', { code: $('#m2Code').value.trim() });
      $('#dlgMy2fa').close();
      alert('2FA ativado. A partir de agora o painel pede o código do aplicativo. As sessões em outros navegadores foram encerradas. Gere os códigos de recuperação para não ficar sem acesso se perder o celular.');
      await startApp();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#my2faError'), e); }
  });

  // ---------- registro de sessões ----------
  let sesNode = null;
  const fmtDur = (sec) => {
    const m = Math.round(sec / 60);
    if (m < 1) return 'menos de 1 min';
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} dias e ${h % 24} h`;
  };
  async function loadSessions() {
    showErr($('#sesError'), null);
    let r;
    try {
      r = await api('GET', `/api/admin/sessions?days=${encodeURIComponent($('#sesDays').value)}${sesNode ? `&node=${encodeURIComponent(sesNode.id)}` : ''}`);
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#sesError'), e); return; }
    $('#sesConnRows').innerHTML = r.connections.length ? r.connections.map((c) => `
      <tr><td class="small">${esc(fmtDate(c.startedAt))}</td>
        <td><b>${esc(c.from.name)}</b><br><code class="muted small">${esc(c.from.ip)}</code></td>
        <td><b>${esc(c.to.name)}</b><br><code class="muted small">${esc(c.to.ip)}</code></td>
        <td class="small">${esc(fmtDur(c.seconds))}</td></tr>`).join('')
      : '<tr><td colspan="4" class="muted small">Nenhuma conexão informada no período. Só aparece o que o app RGConnect 1.5 ou mais novo informa.</td></tr>';
    $('#sesOnlineRows').innerHTML = r.online.length ? r.online.map((o) => `
      <tr><td><span class="dot ${o.online ? 'on' : ''}"></span><b>${esc(o.name)}</b><br><code class="muted small">${esc(o.ip)}</code></td>
        <td class="small">${esc(o.network)}</td>
        <td class="small">${esc(fmtDate(o.startedAt))}</td>
        <td class="small">${o.online ? 'online agora' : esc(fmtDate(o.endedAt))}</td>
        <td class="small">${esc(fmtDur(o.seconds))}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted small">Nada registrado no período.</td></tr>';
  }
  function openSessions(nodeId, name) {
    sesNode = nodeId ? { id: nodeId, name } : null;
    $('#sesFor').textContent = sesNode ? `de ${name}` : '';
    show($('#sesAll'), !!sesNode);
    $('#dlgSessions').showModal();
    loadSessions();
  }
  $('#btnSessions').addEventListener('click', () => openSessions(null));
  $('#sesAll').addEventListener('click', () => openSessions(null));
  $('#sesDays').addEventListener('change', loadSessions);

  // ---------- disponibilidade por loja ----------
  const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
  const nomeMes = (m) => { const [y, mo] = m.split('-'); return `${MESES[Number(mo) - 1]} de ${y}`; };
  const fmtPct = (p) => (p === null ? 'sem medição' : `${p.toLocaleString('pt-BR')}%`);
  const pctClass = (p) => (p === null ? 'muted' : p >= 99 ? 'av-ok' : p >= 95 ? 'av-warn' : 'av-bad');
  const fmtHoras = (ms) => fmtDur(Math.round(ms / 1000));
  function avQuery() {
    const q = new URLSearchParams();
    if ($('#avMonth').value) q.set('month', $('#avMonth').value);
    if ($('#avNet').value) q.set('network', $('#avNet').value);
    return q.toString();
  }
  async function loadAvail() {
    showErr($('#avError'), null);
    let r;
    try { r = await api('GET', `/api/admin/availability?${avQuery()}`); } catch (e) { if (!(await handleAuthError(e))) showErr($('#avError'), e); return; }
    if (!$('#avMonth').options.length) {
      $('#avMonth').innerHTML = r.months.map((m) => `<option value="${esc(m)}">${esc(nomeMes(m))}</option>`).join('');
      $('#avNet').innerHTML = '<option value="">Todas</option>' + r.networks.map((n) => `<option value="${esc(n.id)}">${esc(n.displayName || n.name)}</option>`).join('');
    }
    $('#avMonth').value = r.month;
    $('#avExport').href = `/api/admin/availability.csv?${avQuery()}`;
    const notas = [];
    if (!r.complete) notas.push(`Mês em andamento: a conta vai até agora (${fmtDate(r.to)}).`);
    if (r.historyStart && Date.parse(r.historyStart) > Date.parse(r.from)) notas.push(`O histórico do painel começa em ${fmtDate(r.historyStart)}; antes disso não há medição.`);
    if (!r.historyStart) notas.push('O painel ainda não registrou nenhum período online.');
    $('#avNote').textContent = notas.join(' ');
    $('#avNets').innerHTML = r.networks.length ? r.networks.map((n) => `
      <h3>${esc(n.displayName || n.name)} <span class="${pctClass(n.pct)} small">${esc(fmtPct(n.pct))}</span>
        <span class="muted small">${n.drops === 1 ? '1 queda' : `${esc(n.drops)} quedas`}</span>
        <a class="small" href="/relatorio?rede=${encodeURIComponent(n.id)}&amp;mes=${encodeURIComponent(r.month)}" target="_blank" rel="noopener"
          title="Página do mês para imprimir ou salvar em PDF e mandar ao cliente">Relatório do mês</a></h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Máquina</th><th>Online</th><th>Quedas</th><th>Maior tempo offline</th></tr></thead>
        <tbody>${n.machines.length ? n.machines.map((m) => `
          <tr><td><span class="dot ${m.online ? 'on' : ''}"></span><b>${esc(m.name)}</b><br><code class="muted small">${esc(m.ip)}</code>
            ${m.partial && m.pct !== null ? `<div class="small muted">medido desde ${esc(fmtDate(m.measuredFrom))}</div>` : ''}</td>
            <td class="${pctClass(m.pct)}">${esc(fmtPct(m.pct))}</td>
            <td>${m.pct === null ? '' : esc(m.drops)}</td>
            <td class="small">${m.pct === null ? '' : esc(fmtHoras(m.longestOffline))}</td></tr>`).join('')
          : '<tr><td colspan="4" class="muted small">Nenhuma máquina nesta rede.</td></tr>'}</tbody>
      </table></div>`).join('')
      : '<p class="muted small">Nenhuma rede.</p>';
  }
  // ---------- horas de suporte por cliente ----------
  const fmtHM = (min) => `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
  const fmtBRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  let hrData = null;
  function hrQuery() {
    const q = new URLSearchParams();
    if ($('#hrMonth').value) q.set('month', $('#hrMonth').value);
    if ($('#hrGroup').value) q.set('group', $('#hrGroup').value);
    return q.toString();
  }
  async function loadHours() {
    showErr($('#hrError'), null);
    let r;
    try { r = await api('GET', `/api/admin/support-hours?${hrQuery()}`); } catch (e) { if (!(await handleAuthError(e))) showErr($('#hrError'), e); return; }
    hrData = r;
    if (!$('#hrMonth').options.length) {
      $('#hrMonth').innerHTML = r.months.map((m) => `<option value="${esc(m)}">${esc(nomeMes(m))}</option>`).join('');
      await loadGroups();
      $('#hrGroup').innerHTML = '<option value="">Todos</option>' + groupList.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('');
      $('#hrNet').innerHTML = networks.filter((n) => !n.isSupport).map((n) => `<option value="${esc(n.name)}">${esc(n.displayName)}</option>`).join('');
      $('#hrDay').value = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);
    }
    $('#hrMonth').value = r.month;
    $('#hrExport').href = `/api/admin/support-hours.csv?${hrQuery()}`;
    $('#hrClients').innerHTML = r.clients.length ? r.clients.map((c, ci) => `
      <h3>${esc(c.name)} <span class="small">${esc(fmtHM(c.minutes))}</span>
        ${r.values && c.id ? `<span class="small muted">· ${c.rateCents ? `${esc(fmtBRL(c.rateCents))}/h = <b>${esc(fmtBRL(c.valueCents))}</b>` : 'sem valor por hora'}</span>
          <input data-hrate="${ci}" class="small" style="width:110px;display:inline-block" placeholder="R$/hora" value="${c.rateCents ? esc((c.rateCents / 100).toFixed(2).replace('.', ',')) : ''}">
          <button type="button" class="small secondary" data-hrsave="${ci}">Salvar valor</button>` : ''}</h3>
      ${c.stores.map((st) => `<div class="table-wrap"><table>
        <thead><tr><th>${esc(st.displayName)} · ${esc(fmtHM(st.minutes))}</th><th>Tempo</th><th>Origem</th><th>Motivo</th><th></th></tr></thead>
        <tbody>${st.entries.length ? st.entries.map((e) => `<tr><td class="small">${esc(e.kind === 'auto' ? fmtDate(e.at) : fmtDate(e.at).split(',')[0])}</td>
          <td>${esc(fmtHM(e.minutes))}</td>
          <td class="small">${e.kind === 'auto' ? `${esc(e.from)} → ${esc(e.machines.join(', '))}` : `lançado por ${esc(e.by)}`}</td>
          <td class="small">${esc(e.reason)}${e.kind === 'auto' && e.by ? ` <span class="muted">(${esc(e.by)})</span>` : ''}</td>
          <td>${e.kind === 'manual' && (me.role === 'admin' || e.by === me.username) ? `<button type="button" class="small danger" data-hrdel="${esc(e.id)}">Apagar</button>` : ''}</td></tr>`).join('')
          : '<tr><td colspan="5" class="muted small">Nenhum atendimento no mês.</td></tr>'}</tbody></table></div>`).join('')}`).join('')
      : '<p class="muted small">Nenhum atendimento no mês.</p>';
  }
  $('#btnHours').addEventListener('click', () => { $('#hrMonth').innerHTML = ''; $('#hrGroup').value = ''; $('#dlgHours').showModal(); loadHours(); });
  $('#hrMonth').addEventListener('change', loadHours);
  $('#hrGroup').addEventListener('change', loadHours);
  $('#hrClients').addEventListener('click', async (ev) => {
    const save = ev.target.closest('[data-hrsave]');
    const del = ev.target.closest('[data-hrdel]');
    try {
      if (save) {
        const c = hrData.clients[Number(save.dataset.hrsave)];
        await api('PUT', `/api/admin/groups/${c.id}/rate`, { rate: $(`[data-hrate="${save.dataset.hrsave}"]`).value });
        loadHours();
      } else if (del) {
        if (!confirm('Apagar este lançamento?')) return;
        await api('DELETE', `/api/admin/support-hours/entries/${encodeURIComponent(del.dataset.hrdel)}`);
        loadHours();
      }
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#hrError'), e); }
  });
  $('#hrForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('POST', '/api/admin/support-hours/entries', { network: $('#hrNet').value, day: $('#hrDay').value, minutes: Number($('#hrMin').value), description: $('#hrDesc').value });
      $('#hrMin').value = ''; $('#hrDesc').value = '';
      loadHours();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#hrError'), e); }
  });
  $('#btnAvail').addEventListener('click', () => { $('#avMonth').innerHTML = ''; $('#avNet').value = ''; $('#dlgAvail').showModal(); loadAvail(); });
  $('#avMonth').addEventListener('change', loadAvail);
  $('#avNet').addEventListener('change', loadAvail);

  // ---------- minha senha ----------
  $('#btnMyPass').addEventListener('click', () => {
    $('#mpCurrent').value = ''; $('#mpNew').value = ''; $('#mpNew2').value = '';
    showErr($('#myPassError'), null);
    $('#dlgMyPass').showModal();
  });
  $('#myPassForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      if ($('#mpNew').value !== $('#mpNew2').value) throw new Error('As senhas novas não são iguais.');
      await api('POST', '/api/admin/me/password', { current: $('#mpCurrent').value, password: $('#mpNew').value });
      $('#dlgMyPass').close();
      alert('Senha alterada. Seus outros navegadores e aparelhos foram desconectados.');
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#myPassError'), e); }
  });

  // ---------- mapa de acesso entre redes ----------
  const mapWho = (e) => e.machines ? `só ${e.machines.join(', ')}` : 'todas as máquinas';
  function renderMap(m) {
    const nets = m.networks;
    show($('#mapEmpty'), nets.length === 0);
    const sentences = m.edges.map((e) => {
      const from = esc(e.from.displayName), to = esc(e.to.displayName);
      if (e.kind === 'suporte') return `<li><b>${from}</b> (suporte) inicia conexões para <b>${to}</b>: todas as máquinas.</li>`;
      if (!e.active) return `<li class="muted"><b>${from}</b> → <b>${to}</b>: <b>sem efeito</b>, as máquinas escolhidas saíram da rede (${esc(mapWho(e))}).</li>`;
      const back = m.edges.some((x) => x.active && x.from.id === e.to.id && x.to.id === e.from.id);
      const seen = `${to} enxerga ${e.machines ? 'essas máquinas' : 'as máquinas de ' + from}`;
      return `<li><b>${from}</b> inicia conexões para <b>${to}</b>: ${esc(mapWho(e))}. ${back ? '' : `${seen}, mas não consegue iniciar conexões para ${from}.`}</li>`;
    });
    // redes sem nenhum acesso (nem de saída nem de entrada)
    const touched = new Set(m.edges.filter((e) => e.active).flatMap((e) => [e.from.id, e.to.id]));
    const isolated = nets.filter((n) => !touched.has(n.id));
    if (isolated.length) sentences.push(`<li class="muted">Isoladas (ninguém de fora as alcança, e elas não alcançam ninguém): ${isolated.map((n) => `<b>${esc(n.displayName)}</b>`).join(', ')}.</li>`);
    $('#mapSentences').innerHTML = sentences.join('') || '<li class="muted">Nenhuma ligação: todas as redes estão isoladas.</li>';

    // tabela: linhas = quem inicia, colunas = rede alcançada
    const cell = (a, b) => {
      const lab = `data-label="para ${esc(b.displayName)}"`;
      if (a.id === b.id) return `<td class="muted" ${lab}>mesma rede</td>`;
      const e = m.edges.find((x) => x.from.id === a.id && x.to.id === b.id && x.active) || m.edges.find((x) => x.from.id === a.id && x.to.id === b.id);
      if (!e) return `<td class="muted" ${lab}>isolado</td>`;
      if (!e.active) return `<td class="muted" ${lab}>sem efeito</td>`;
      return `<td ${lab}>${e.kind === 'suporte' ? '<span class="badge support">suporte</span> ' : ''}${esc(mapWho(e))}</td>`;
    };
    $('#mapHead').innerHTML = `<th>Inicia conexões ↓ / para →</th>${nets.map((n) => `<th>${esc(n.displayName)}</th>`).join('')}`;
    $('#mapBody').innerHTML = nets.map((a) => `<tr><td><b>${esc(a.displayName)}</b>${a.isSupport ? ' <span class="badge support">suporte</span>' : ''}<br><span class="muted small">${a.machineCount} máquina(s)</span></td>${nets.map((b) => cell(a, b)).join('')}</tr>`).join('');
  }
  // ---------- saúde do servidor ----------
  // Ao entrar, o administrador já vê ⚠ no menu Administração se algo pede atenção (sem abrir a tela).
  const HEALTH_LABEL = { ok: 'ok', warn: 'atenção', bad: 'resolver', info: '' };
  async function loadHealth(draw = true) {
    let r;
    try { r = await api('GET', '/api/admin/server-health'); } catch (e) {
      if (draw && !(await handleAuthError(e))) showErr($('#healthError'), e);
      return;
    }
    const alert = r.worst === 'bad' ? ' ⚠' : r.worst === 'warn' ? ' •' : '';
    $('#btnHealth').textContent = `Saúde do servidor${alert}`;
    const tog = $('#btnHealth').closest('.menu').querySelector('.menu-toggle');
    tog.classList.toggle('alert', r.worst === 'bad');
    tog.title = r.worst === 'bad' ? 'Administração: a saúde do servidor pede atenção' : 'Administração';
    if (!draw) return;
    showErr($('#healthError'), null);
    $('#healthRows').innerHTML = r.items.map((i) => `<tr>
        <td><b>${esc(i.label)}</b></td>
        <td data-label=""><div class="health-cell">${HEALTH_LABEL[i.level] ? `<span class="badge ${i.level === 'warn' ? 'warn' : i.level}">${esc(HEALTH_LABEL[i.level])}</span> ` : ''}${esc(i.value)}
          ${i.detail ? `<div class="small muted">${esc(i.detail)}</div>` : ''}</div></td>
      </tr>`).join('');
    $('#healthWhen').textContent = `Conferido ${fmtDate(r.checkedAt)}.`;
  }
  $('#btnHealth').addEventListener('click', () => {
    $('#healthRows').innerHTML = '<tr><td colspan="2" class="muted">Conferindo...</td></tr>';
    $('#healthWhen').textContent = '';
    $('#dlgHealth').showModal();
    loadHealth();
  });
  $('#healthReload').addEventListener('click', () => loadHealth());

  $('#btnMap').addEventListener('click', async () => {
    $('#mapSentences').innerHTML = '<li class="muted">Carregando...</li>';
    $('#mapBody').innerHTML = '';
    $('#dlgMap').showModal();
    try { renderMap(await api('GET', '/api/admin/access-map')); }
    catch (e) { if (!(await handleAuthError(e))) $('#mapSentences').innerHTML = `<li class="error">${esc(e.message)}</li>`; }
  });

  // ---------- códigos de recuperação do 2FA ----------
  let rcText = '';
  async function openRecovery() {
    $('#rcPass').value = '';
    showErr($('#recoveryError'), null);
    show($('#rcResult'), false);
    $('#rcCodes').textContent = ''; rcText = '';
    $('#rcStatus').textContent = 'Carregando...';
    $('#dlgRecovery').showModal();
    try {
      const st = await api('GET', '/api/admin/me/recovery-codes');
      $('#rcStatus').textContent = st.remaining > 0
        ? `Você tem ${st.remaining} de ${st.total} códigos válidos${st.generatedAt ? ` (gerados ${fmtAgo(st.generatedAt)})` : ''}.`
        : 'Você ainda não tem códigos de recuperação válidos.';
    } catch (e) { if (!(await handleAuthError(e))) $('#rcStatus').textContent = e.message; }
  }
  $('#btnRecovery').addEventListener('click', openRecovery);
  $('#recoveryBannerBtn').addEventListener('click', openRecovery);
  $('#dlgRecovery').addEventListener('close', () => { $('#rcCodes').textContent = ''; rcText = ''; $('#rcPass').value = ''; });
  $('#recoveryForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    showErr($('#recoveryError'), null);
    try {
      const r = await api('POST', '/api/admin/me/recovery-codes', { password: $('#rcPass').value });
      $('#rcPass').value = '';
      rcText = r.codes.join('\n');
      $('#rcCodes').textContent = rcText;
      show($('#rcResult'), true);
      $('#rcStatus').textContent = `Códigos novos gerados. Os anteriores não valem mais.`;
      recoveryLogin = null;
      me = await api('GET', '/api/admin/me');
      renderRecoveryBanner();
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#recoveryError'), e); }
  });
  $('#rcCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(rcText); $('#rcCopy').textContent = 'Copiado!'; setTimeout(() => { $('#rcCopy').textContent = 'Copiar'; }, 1500); }
    catch { window.prompt('Copie os códigos:', rcText.replace(/\n/g, '  ')); }
  });
  $('#rcSave').addEventListener('click', () => {
    const blob = new Blob([`Códigos de recuperação do 2FA do RGConnect (${me.username})\nCada código vale uma vez.\n\n${rcText}\n`], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `rgconnect-recuperacao-${me.username}.txt`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('#rcPrint').addEventListener('click', () => window.print());

  // ---------- auditoria ----------
  const actionNames = {
    login: 'Login', login_failed: 'Login recusado', join: 'Entrou na rede', join_failed: 'Entrada recusada',
    network_create: 'Rede criada', network_update: 'Rede alterada', network_delete: 'Rede excluída',
    member_rename: 'Máquina renomeada', member_note: 'Anotação da máquina alterada', weekly_summary_send: 'Resumo semanal enviado', member_remove: 'Máquina removida', stale_cleanup: 'Máquinas antigas removidas', key_revoke: 'Chave revogada', audit_export: 'Registro exportado', availability_export: 'Disponibilidade exportada', help_done: 'Pedido de ajuda resolvido', machine_message: 'Mensagem enviada para a máquina', exit_node_on: 'Internet da loja liberada', exit_node_off: 'Internet da loja desligada', invite_create: 'Convite criado', login_recovery: 'Login com código de recuperação', recovery_codes_generate: 'Códigos de recuperação gerados',
    invite_delete: 'Convite cancelado', key_create: 'Chave criada', policy_sync: 'Sincronização',
    join_request: 'Pediu para entrar', join_approve: 'Entrada aprovada', join_reject: 'Entrada recusada',
    user_create: 'Usuário criado', user_update: 'Usuário alterado', user_delete: 'Usuário removido', password_change: 'Trocou a própria senha',
    link_create: 'Redes ligadas', link_delete: 'Ligação removida', route_add: 'Sub-rede adicionada', route_approve: 'Sub-rede aprovada', route_remove: 'Sub-rede removida',
  };

  // ---------- registro de atividades: filtros, "carregar mais" e exportação ----------
  let auditOffset = 0;
  const AUDIT_PAGE = 100;

  function auditQuery(extra = {}) {
    const p = new URLSearchParams();
    const set = (k, v) => { if (v) p.set(k, v); };
    set('action', $('#afAction').value);
    set('actor', $('#afActor').value.trim());
    set('q', $('#afQ').value.trim());
    // os dias escolhidos são do fuso do navegador: viram instantes UTC (o registro guarda em UTC)
    if ($('#afFrom').value) p.set('from', new Date(`${$('#afFrom').value}T00:00:00`).toISOString());
    if ($('#afTo').value) p.set('to', new Date(`${$('#afTo').value}T23:59:59`).toISOString());
    for (const [k, v] of Object.entries(extra)) p.set(k, v);
    return p.toString();
  }

  function auditRow(r) {
    return `
        <tr>
          <td class="small" style="white-space:nowrap">${esc(fmtDate(r.ts.replace(' ', 'T') + 'Z'))}</td>
          <td class="small">${esc(r.actor)}</td>
          <td class="small">${esc(actionNames[r.action] || r.action)}</td>
          <td class="small"><code>${esc(r.detail)}</code></td>
          <td class="small">${esc(r.ip)}</td>
        </tr>`;
  }

  async function loadAudit(append) {
    showErr($('#auditError'), null);
    if (!append) auditOffset = 0;
    try {
      const r = await api('GET', `/api/admin/audit/search?${auditQuery({ limit: AUDIT_PAGE, offset: auditOffset })}`);
      const html = r.rows.map(auditRow).join('');
      if (append) $('#auditRows').insertAdjacentHTML('beforeend', html);
      else $('#auditRows').innerHTML = html || '<tr><td colspan="5" class="muted small">Nada encontrado com esses filtros.</td></tr>';
      auditOffset += r.rows.length;
      $('#auditCount').textContent = `${auditOffset} de ${r.total} registro(s). `;
      show($('#auditMore'), r.hasMore);
      $('#auditExport').href = `/api/admin/audit/export.csv?${auditQuery()}`;
    } catch (e) { if (!(await handleAuthError(e))) showErr($('#auditError'), e); }
  }

  $('#btnAudit').addEventListener('click', async () => {
    try {
      const actions = await api('GET', '/api/admin/audit/actions');
      const keep = $('#afAction').value;
      $('#afAction').innerHTML = '<option value="">Todas</option>' + actions
        .map((a) => `<option value="${esc(a)}">${esc(actionNames[a] || a)}</option>`).join('');
      $('#afAction').value = actions.includes(keep) ? keep : '';
      $('#dlgAudit').showModal();
      await loadAudit(false);
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });
  $('#auditFilter').addEventListener('submit', (ev) => { ev.preventDefault(); loadAudit(false); });
  $('#auditMore').addEventListener('click', () => loadAudit(true));

  // ---------- início ----------
  (async () => {
    try {
      await startApp();
    } catch {
      showLogin();
    }
  })();
})();
