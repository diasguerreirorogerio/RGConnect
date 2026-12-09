(async function () {
  const params = new URLSearchParams(location.search);
  const invite = (params.get('convite') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  // endereço do servidor para colar no app
  try {
    const info = await api('GET', '/api/public/info');
    $('#srv').textContent = info.loginServer;
  } catch { $('#srv').textContent = 'Não consegui ler o endereço. Peça ao administrador.'; }

  if (invite) {
    try {
      const info = await api('GET', `/api/public/invite/${invite}`);
      $('#inviteBox').innerHTML = `Convite para a rede <b>${esc(info.network)}</b>. Não é preciso senha.`;
      $('#pwFields').classList.add('hidden');
    } catch {
      $('#inviteBox').textContent = 'Este convite é inválido ou expirou. Informe o nome e a senha da rede.';
    }
    $('#inviteBox').classList.remove('hidden');
  }

  function showResult(r) {
    $('#rNet').textContent = r.network;
    $('#rHost').textContent = r.hostname || 'celular';
    $('#rIp').textContent = r.ip || '';
    $('#rIpWrap').classList.toggle('hidden', !r.ip);
    $('#phoneForm').closest('.card').classList.add('hidden');
    $('#result').classList.remove('hidden');
    $('#result').scrollIntoView({ behavior: 'smooth' });
  }

  // Rede com aprovação: o pedido fica pendente e esta página consulta até o administrador decidir.
  async function waitApproval(p) {
    $('#wNet').textContent = p.network;
    $('#waiting').classList.remove('hidden');
    $('#phoneForm').closest('.card').classList.add('hidden');
    $('#waiting').scrollIntoView({ behavior: 'smooth' });
    const started = Date.now();
    for (;;) {
      await new Promise((res) => setTimeout(res, 4000));
      const res = await fetch(`/api/join/requests/${p.requestId}`, { headers: { 'X-Join-Token': p.token } });
      const data = await res.json().catch(() => ({}));
      if (res.status === 200) { $('#waiting').classList.add('hidden'); return data; }
      if (res.status !== 202 && res.status !== 429) {
        $('#waiting').classList.add('hidden');
        $('#phoneForm').closest('.card').classList.remove('hidden');
        throw new Error(data.error || `Erro ${res.status}`);
      }
      const min = Math.floor((Date.now() - started) / 60000);
      $('#wStatus').textContent = `Ainda aguardando${min ? ` (${min} min)` : ''}...`;
    }
  }

  $('#phoneForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || $('#phoneForm button[type=submit]');
    const errBox = $('#phoneError');
    errBox.classList.add('hidden');
    btn.disabled = true;
    try {
      const useInvite = invite && $('#pwFields').classList.contains('hidden');
      let r = await api('POST', '/api/join/phone', {
        invite: useInvite ? invite : undefined,
        network: useInvite ? undefined : $('#network').value,
        password: useInvite ? undefined : $('#password').value,
        code: $('#code').value,
      });
      if (r.pending) r = await waitApproval(r);
      $('#password').value = '';
      showResult(r);
    } catch (e) {
      errBox.textContent = e.message;
      errBox.classList.remove('hidden');
    } finally { btn.disabled = false; }
  });
})();
