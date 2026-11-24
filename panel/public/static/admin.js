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

  // ---------- login ----------
  async function showLogin() {
    clearInterval(refreshTimer);
    show($('#appView'), false);
    show($('#btnLogout'), false);
    show($('#btnAudit'), false);
    show($('#loginView'), true);
    try {
      const cfg = await api('GET', '/api/auth/config');
      show($('#totpField'), cfg.totpRequired);
    } catch { /* ignora */ }
    $('#lUser').focus();
  }

  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api('POST', '/api/auth/login', {
        username: $('#lUser').value, password: $('#lPass').value, totp: $('#lTotp').value,
      });
      $('#lPass').value = ''; $('#lTotp').value = '';
      showErr($('#loginError'), null);
      await startApp();
    } catch (e) {
      showErr($('#loginError'), e);
    }
  });

  $('#btnLogout').addEventListener('click', async () => {
    try { await api('POST', '/api/admin/logout', {}); } catch { /* ignora */ }
    current = null;
    showLogin();
  });

  // ---------- app ----------
  async function startApp() {
    show($('#loginView'), false);
    show($('#appView'), true);
    show($('#btnLogout'), true);
    show($('#btnAudit'), true);
    await loadNetworks();
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible') { loadNetworks(true); if (current) loadMembers(); }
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
    ul.innerHTML = networks.map((n) => `
      <li data-id="${n.id}" class="${current && current.id === n.id ? 'active' : ''}">
        <span><b>${esc(n.displayName)}</b>${n.isSupport ? ' <span class="badge support">suporte</span>' : ''}<br>
          <span class="muted small">${esc(n.name)}</span></span>
        <span class="badge" title="online / total">${n.onlineCount}/${n.memberCount}</span>
      </li>`).join('');
    show($('#noNets'), networks.length === 0);
    if (current) {
      const fresh = networks.find((n) => n.id === current.id);
      if (fresh) { current = fresh; renderDetailHeader(); } else { selectNetwork(null); }
    }
  }

  $('#netList').addEventListener('click', (ev) => {
    const li = ev.target.closest('li[data-id]');
    if (li) selectNetwork(Number(li.dataset.id));
  });

  function selectNetwork(id) {
    current = networks.find((n) => n.id === id) || null;
    $$('#netList li').forEach((li) => li.classList.toggle('active', current && Number(li.dataset.id) === current.id));
    show($('#emptyDetail'), !current);
    show($('#detail'), !!current);
    if (current) { renderDetailHeader(); loadMembers(); loadInvites(); }
  }

  function renderDetailHeader() {
    $('#dTitle').textContent = current.displayName;
    $('#dName').textContent = current.name;
    $('#dDesc').textContent = current.description || '';
    $('#dCount').textContent = `(${current.onlineCount} online de ${current.memberCount}, limite ${current.maxMembers})`;
    $('#dFlags').innerHTML = [
      current.joinEnabled ? '<span class="badge">aceitando novos membros</span>' : '<span class="badge">entrada fechada</span>',
      current.isSupport ? '<span class="badge support">rede de suporte: acessa todas as redes</span>' : '',
    ].join(' ');
  }

  async function loadMembers() {
    if (!current) return;
    const id = current.id;
    let list;
    try { list = await api('GET', `/api/admin/networks/${id}/members`); } catch (e) {
      if (await handleAuthError(e)) return;
      $('#memberRows').innerHTML = `<tr><td colspan="5" class="error">${esc(e.message)}</td></tr>`;
      return;
    }
    if (!current || current.id !== id) return;
    $('#memberRows').innerHTML = list.map((m) => `
      <tr>
        <td><span class="dot ${m.online ? 'on' : ''}"></span><b>${esc(m.name)}</b>
          ${m.hostname && m.hostname !== m.name ? `<br><span class="muted small">${esc(m.hostname)}</span>` : ''}</td>
        <td><code>${esc(m.ipv4)}</code> <button class="small secondary" data-copy="${esc(m.ipv4)}">Copiar</button></td>
        <td class="small"><code>${esc(m.fqdn)}</code></td>
        <td class="small">${m.online ? 'online agora' : esc(fmtAgo(m.lastSeen))}</td>
        <td style="white-space:nowrap">
          <button class="small secondary" data-rename="${esc(m.id)}" data-name="${esc(m.name)}">Renomear</button>
          <button class="small danger" data-remove="${esc(m.id)}" data-name="${esc(m.name)}">Remover</button>
        </td>
      </tr>`).join('');
    show($('#noMembers'), list.length === 0);
  }

  $('#btnRefresh').addEventListener('click', () => { loadNetworks(); loadMembers(); });

  $('#memberRows').addEventListener('click', async (ev) => {
    const r = ev.target.closest('[data-rename]');
    const d = ev.target.closest('[data-remove]');
    try {
      if (r) {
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
    $('#nfSupport').checked = net ? net.isSupport : false;
    showErr($('#netFormError'), null);
    $('#dlgNet').showModal();
  }

  $('#btnNewNet').addEventListener('click', () => openNetForm(null));
  $('#btnEditNet').addEventListener('click', () => openNetForm(current));

  $('#netForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const body = {
      displayName: $('#nfDisplay').value,
      description: $('#nfDesc').value,
      maxMembers: Number($('#nfMax').value),
      joinEnabled: $('#nfJoin').checked,
      isSupport: $('#nfSupport').checked,
    };
    if ($('#nfPass').value) body.password = $('#nfPass').value;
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
    if (!current) return;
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
        <td class="small">${esc(i.note)}</td>
        <td><button class="small danger" data-del-invite="${i.id}">Cancelar</button></td>
      </tr>`).join('') : '<tr><td colspan="5" class="muted small">Nenhum convite ativo.</td></tr>';
  }

  $('#btnInvite').addEventListener('click', () => {
    showErr($('#inviteError'), null);
    $('#dlgInvite').showModal();
  });

  $('#inviteForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const inv = await api('POST', `/api/admin/networks/${current.id}/invites`, {
        hours: Number($('#ivHours').value), maxUses: Number($('#ivUses').value), note: $('#ivNote').value,
      });
      $('#dlgInvite').close();
      $('#ivNote').value = '';
      $('#siLink').textContent = inv.link;
      $('#siApp').textContent = `${location.origin}/download/RGConnect.exe?convite=${inv.code}`;
      $('#siPs').textContent = `irm ${location.origin}/entrar.ps1?convite=${inv.code} | iex`;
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
    } catch (e) {
      if (!(await handleAuthError(e))) showErr($('#keyError'), e);
    }
  });

  // ---------- auditoria ----------
  const actionNames = {
    login: 'Login', login_failed: 'Login recusado', join: 'Entrou na rede', join_failed: 'Entrada recusada',
    network_create: 'Rede criada', network_update: 'Rede alterada', network_delete: 'Rede excluída',
    member_rename: 'Máquina renomeada', member_remove: 'Máquina removida', invite_create: 'Convite criado',
    invite_delete: 'Convite cancelado', key_create: 'Chave criada', policy_sync: 'Sincronização',
  };

  $('#btnAudit').addEventListener('click', async () => {
    try {
      const rows = await api('GET', '/api/admin/audit?limit=300');
      $('#auditRows').innerHTML = rows.map((r) => `
        <tr>
          <td class="small" style="white-space:nowrap">${esc(fmtDate(r.ts.replace(' ', 'T') + 'Z'))}</td>
          <td class="small">${esc(r.actor)}</td>
          <td class="small">${esc(actionNames[r.action] || r.action)}</td>
          <td class="small"><code>${esc(r.detail)}</code></td>
          <td class="small">${esc(r.ip)}</td>
        </tr>`).join('');
      $('#dlgAudit').showModal();
    } catch (e) { if (!(await handleAuthError(e))) alert(e.message); }
  });

  // ---------- início ----------
  (async () => {
    try {
      await api('GET', '/api/admin/me');
      await startApp();
    } catch {
      showLogin();
    }
  })();
})();
