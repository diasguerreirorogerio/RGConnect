/* Painel instalável: registra o service worker (só página "sem conexão", nenhum dado é guardado) e mostra o botão
   "Instalar" quando o navegador oferece a instalação (Chrome e Edge; no iPhone é Compartilhar > Adicionar à Tela de Início). */
(function () {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () { /* sem service worker o painel segue normal */ });
    });
  }
  var adiado = null;
  var botao = function () { return document.getElementById('btnInstall'); };
  window.addEventListener('beforeinstallprompt', function (ev) {
    ev.preventDefault();
    adiado = ev;
    var b = botao();
    if (b) b.classList.remove('hidden');
  });
  document.addEventListener('click', function (ev) {
    var b = botao();
    if (!b || ev.target !== b || !adiado) return;
    adiado.prompt();
    adiado.userChoice.then(function () { adiado = null; b.classList.add('hidden'); });
  });
  window.addEventListener('appinstalled', function () { var b = botao(); if (b) b.classList.add('hidden'); });
})();
