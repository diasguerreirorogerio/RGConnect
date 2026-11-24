(async function () {
  const params = new URLSearchParams(location.search);
  const invite = (params.get('convite') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const base = location.origin;

  const q = invite ? `?convite=${invite}` : '';
  $('#psCmd').textContent = `irm ${base}/entrar.ps1${q} | iex`;
  $('#dlApp').href = `/download/RGConnect.exe${q}`;
  $('#shCmd').textContent = `curl -fsSL "${base}/entrar.sh${q}" | sudo bash`;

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

  $('#joinForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = ev.submitter || $('#joinForm button[type=submit]');
    const errBox = $('#joinError');
    errBox.classList.add('hidden');
    btn.disabled = true;
    try {
      const useInvite = invite && $('#pwFields').classList.contains('hidden');
      const r = await api('POST', '/api/join', {
        invite: useInvite ? invite : undefined,
        network: useInvite ? undefined : $('#network').value,
        password: useInvite ? undefined : $('#password').value,
        hostname: $('#hostname').value,
      });
      $('#rNet').textContent = r.network;
      $('#rHost').textContent = r.hostname;
      $('#rFqdn').textContent = r.fqdn;
      $('#cWin').textContent = r.commands.windows;
      $('#cLinux').textContent = r.commands.linux;
      $('#cMac').textContent = r.commands.mac;
      $('#result').classList.remove('hidden');
      $('#result').scrollIntoView({ behavior: 'smooth' });
    } catch (e) {
      errBox.textContent = e.message;
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });
})();
