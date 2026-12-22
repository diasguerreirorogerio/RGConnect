// Tocador das gravações da tela pelo navegador: /gravacao?id=N. Só administradores (o painel recusa o arquivo para os outros).
// Usa o Guacamole.SessionRecording do guacamole-common-js (Apache 2.0) que vem dentro do painel (static/vendor).
(() => {
  const id = new URLSearchParams(location.search).get('id') || '';
  const err = (msg) => { $('#gvError').textContent = msg; $('#gvError').classList.remove('hidden'); $('#gvTime').textContent = ''; };
  const clock = (ms) => { const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60);
    return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`; };

  async function start() {
    if (!/^\d+$/.test(id)) return err('Abra a gravação pela lista de gravações, no painel.');
    let info;
    try {
      const list = await api('GET', '/api/admin/recordings?limit=1000');
      info = list.rows.find((r) => String(r.id) === id);
    } catch (e) { return err(e.status === 401 ? 'Entre no painel e abra a gravação de novo.' : e.message); }
    if (info) {
      $('#gvTitle').textContent = `${info.name} (${info.network})`;
      $('#gvInfo').textContent = `Aberta por ${info.actor} em ${fmtDate(info.startedAt)}. Motivo: ${info.reason || '-'}`;
    }
    let blob;
    try {
      const res = await fetch(`/api/admin/recordings/${encodeURIComponent(id)}/file`, { credentials: 'same-origin' });
      if (!res.ok) {
        let msg = `Erro ${res.status}`;
        try { msg = (await res.json()).error || msg; } catch { /* sem corpo */ }
        return err(msg);
      }
      blob = await res.blob();
    } catch (e) { return err(e.message); }
    if (typeof Guacamole === 'undefined' || !Guacamole.SessionRecording) return err('O tocador não carregou.');

    const rec = new Guacamole.SessionRecording(blob);
    const display = rec.getDisplay();
    const el = display.getElement();
    $('#gvScreen').appendChild(el);
    const fit = () => {
      const w = display.getWidth();
      if (w) display.scale(Math.min(1, $('#gvScreen').clientWidth / w));
    };
    display.onresize = fit;
    window.addEventListener('resize', fit);
    let seeking = false;
    rec.onprogress = (duration) => {
      $('#gvSeek').max = String(duration);
      $('#gvTime').textContent = `carregando... ${clock(duration)}`;
    };
    rec.onload = () => {
      $('#gvPlay').disabled = false;
      $('#gvSeek').disabled = false;
      $('#gvSeek').max = String(rec.getDuration());
      $('#gvTime').textContent = `0:00 / ${clock(rec.getDuration())}`;
    };
    rec.onerror = (message) => err(`Não deu para ler a gravação: ${message}`);
    rec.onplay = () => { $('#gvPlay').textContent = 'Pausar'; };
    rec.onpause = () => { $('#gvPlay').textContent = 'Tocar'; };
    rec.onseek = (position) => {
      if (!seeking) $('#gvSeek').value = String(position);
      $('#gvTime').textContent = `${clock(position)} / ${clock(rec.getDuration())}`;
    };
    $('#gvPlay').addEventListener('click', () => (rec.isPlaying() ? rec.pause() : rec.play()));
    $('#gvSeek').addEventListener('input', () => { seeking = true; });
    $('#gvSeek').addEventListener('change', () => { rec.seek(Number($('#gvSeek').value), () => { seeking = false; }); });
    rec.connect();
  }
  start();
})();
