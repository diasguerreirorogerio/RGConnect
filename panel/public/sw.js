/* Service worker do RGConnect.
 *
 * Serve para duas coisas só: deixar o painel instalável no celular e mostrar uma página "sem conexão" quando a rede cai.
 * NÃO guarda páginas do painel, respostas da API, listas de máquinas nem nada que venha da sessão: tudo continua vindo
 * sempre da rede. O que fica guardado são só a página offline e o ícone, que são públicos e fixos. */
const CACHE = 'rgconnect-offline-v1';
const OFFLINE = '/offline.html';
const FIXOS = [OFFLINE, '/static/icons/icon-192.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FIXOS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((nomes) => Promise.all(nomes.filter((n) => n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  // Só navegação (abrir uma página). Scripts, estilos, imagens e a API passam direto pela rede, sem o service worker no meio.
  if (req.mode !== 'navigate' || req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // downloads e exportações são navegações para a API: deixa o navegador mostrar o erro dele
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/download/')) return;
  event.respondWith(fetch(req).catch(() => caches.match(OFFLINE)));
});
