// Teste das telas no navegador (Chromium, pelo Playwright): abre o painel como administrador, técnico e cliente, em
// desktop e celular, claro e escuro, abre cada diálogo do cabeçalho, da rede e de uma máquina, e falha com:
// erro de JavaScript, erro no console, resposta 5xx, rolagem lateral da página, diálogo maior que a tela ou conteúdo
// passando da largura do diálogo (botão cortado). Foi assim, à mão, que apareceram os defeitos de celular dos PRs #37 e #81.
//
// Roda com: npm run test:ui   (precisa do pacote playwright e do Chromium; no CI, o job "test" instala os dois)
// Capturas de cada tela vão para test/ui/capturas/ (o CI guarda quando falha).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startServer } from '../helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SHOTS = path.join(here, 'capturas');
const SR = 'senha-da-rede-1';
const SENHA = 'senha-longa-123';

let chromium = null;
try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { /* sem playwright: veja abaixo */ }
const semNavegador = !chromium && !process.env.CI ? 'sem o pacote playwright (no CI ele é instalado; aqui: npm i --no-save playwright)' : false;

const VIEWS = [
  { tag: 'desktop-claro', viewport: { width: 1280, height: 860 }, colorScheme: 'light' },
  { tag: 'celular-escuro', viewport: { width: 390, height: 820 }, colorScheme: 'dark' },
  { tag: 'celular-pequeno-claro', viewport: { width: 360, height: 740 }, colorScheme: 'light' },
];

// Botões que não abrem diálogo ou que alteram algo de verdade: não são clicados.
const SKIP_IDS = new Set(['btnLogout', 'btnInstall', 'btnTestNotify', 'btnBackNets', 'btnDelNet', 'btnRefresh', 'btnClearSearch']);
const SKIP_ROW = /^(Remover|Revogar chave|Encerrar acesso|RDP|Copiar|Reiniciar|Ver a tela|Mais [▾▴])$/;

/** Dados de exemplo: duas redes (nomes compridos), máquinas (uma temporária), ligação, convite, técnico e cliente. */
async function seed(s) {
  await s.login();
  const nca = (await s.req('POST', '/api/admin/networks', { name: 'nca', displayName: 'NCA Supermercado Central', password: SR })).data;
  const rog = (await s.req('POST', '/api/admin/networks', { name: 'rederogerio', displayName: 'Rede do Rogério', password: SR })).data;
  const ips = [];
  for (const h of ['caixa-01', 'servidor-pdv-matriz-com-nome-bem-comprido']) {
    const r = await s.req('POST', '/api/join', { network: 'nca', password: SR, hostname: h }, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const node = s.hs._registerWithKey(r.data.authKey, r.data.hostname);
    ips.push(node.ipAddresses.find((x) => x.includes('.')));
  }
  // medições como as do app 1.13, uma por hora nas últimas 3 horas, para o diálogo Conexão desenhar o gráfico
  // (o painel guarda no máximo uma a cada 10 minutos; o relógio volta ao normal no fim)
  for (const [i, ms] of [23, 31, 180, 26].entries()) {
    s.clock.skew = (i - 3) * 3600e3;
    for (const ip of ips) {
      const m = await s.req('POST', '/api/app/metrics', { ip, metrics: { cpu: 12, mem: 48, uptime: 3 * 86400, net: { derpMs: ms, udp: true, hardNat: false, direct: i === 2 ? 0 : 1, relay: i === 2 ? 1 : 0 } } }, { admin: false });
      assert.equal(m.status, 200, JSON.stringify(m.data));
    }
  }
  s.clock.skew = 0;
  const inv = await s.req('POST', `/api/admin/networks/${nca.id}/invites`, { uses: 1, hours: 24, accessHours: 4 });
  const code = inv.data.code || inv.data.invite?.code;
  const j = await s.req('POST', '/api/join', { network: 'nca', invite: code, hostname: 'suporte-temporario' }, { admin: false });
  if (j.status === 200) s.hs._registerWithKey(j.data.authKey, j.data.hostname);
  await s.req('POST', `/api/admin/networks/${nca.id}/invites`, { uses: 5, hours: 48, note: 'caixas da loja centro' });
  assert.equal((await s.req('POST', '/api/admin/links', { fromId: rog.id, toId: nca.id })).status, 201);
  await s.req('POST', '/api/admin/users', { username: 'tecnico1', password: SENHA, role: 'tecnico' });
  await s.req('POST', '/api/admin/users', { username: 'cliente1', password: SENHA, role: 'cliente', networks: [nca.id] });
  return { nca, rog };
}

async function login(p, base, user, pass) {
  await p.goto(base + '/admin');
  await p.fill('#lUser', user);
  await p.fill('#lPass', pass);
  await p.click('#loginForm button[type=submit]');
  await p.waitForSelector('#loginView', { state: 'hidden' });
  await p.waitForTimeout(500);
}

/** Abre tudo o que dá numa tela e devolve a lista de problemas. */
async function sweep(browser, base, view, who) {
  const problems = [];
  const tag = `${who.user}/${view.tag}`;
  const ctx = await browser.newContext({ viewport: view.viewport, colorScheme: view.colorScheme });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => problems.push(`${tag}: erro de JavaScript: ${e.message}`));
  // respostas 4xx são recusas que a própria tela explica (sessão, permissão, "já há um pedido aberto"): não contam
  p.on('console', (m) => { if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) problems.push(`${tag}: console: ${m.text().slice(0, 200)}`); });
  p.on('response', (r) => { if (r.status() >= 500) problems.push(`${tag}: HTTP ${r.status()} em ${new URL(r.url()).pathname}`); });
  p.on('dialog', (d) => d.dismiss().catch(() => {}));
  const shot = (name) => p.screenshot({ path: path.join(SHOTS, `${who.user}-${view.tag}-${name}.png`), fullPage: true }).catch(() => {});
  const overflow = async (where) => {
    const o = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (o > 1) { problems.push(`${tag}: ${where}: a página rola ${o}px para o lado`); await shot(`rolagem-${where.replace(/\W+/g, '-')}`); }
  };
  const openedDialog = async (label) => {
    await p.waitForTimeout(350);
    const d = await p.evaluate(() => {
      const dlg = [...document.querySelectorAll('dialog[open]')].pop();
      if (!dlg) return null;
      const r = dlg.getBoundingClientRect();
      const wide = [...dlg.querySelectorAll('*')]
        .filter((e) => e.offsetParent && e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().right > r.right + 1)
        .map((e) => e.tagName.toLowerCase() + (e.id ? `#${e.id}` : '') + (e.textContent.trim() ? ` "${e.textContent.trim().slice(0, 30)}"` : ''))
        .slice(0, 3);
      return { id: dlg.id, sw: dlg.scrollWidth, cw: dlg.clientWidth, left: r.left, right: r.right, vw: window.innerWidth, wide };
    });
    if (!d) return false;
    if (d.left < -1 || d.right > d.vw + 1) problems.push(`${tag}: ${d.id} (${label}) é mais largo que a tela`);
    if (d.sw > d.cw + 1 || d.wide.length) problems.push(`${tag}: ${d.id} (${label}): conteúdo passa da largura do diálogo ${d.wide.join(', ')}`);
    await p.screenshot({ path: path.join(SHOTS, `${who.user}-${view.tag}-${d.id}.png`) }).catch(() => {});
    await p.keyboard.press('Escape');
    await p.waitForTimeout(150);
    await p.evaluate(() => document.querySelectorAll('dialog[open]').forEach((x) => x.close()));
    return true;
  };

  try {
    await login(p, base, who.user, who.pass);
    await overflow('início');
    await shot('inicio');
    await p.click('text=NCA Supermercado Central');
    await p.waitForTimeout(700);
    await overflow('página da rede');
    await shot('rede');

    // cabeçalho: fechado, mostra poucos botões; cada menu abre sem passar da tela
    const head = await p.evaluate(() => ({
      n: [...document.querySelectorAll('header.top button')].filter((b) => b.offsetParent).length,
      h: Math.round(document.querySelector('header.top').getBoundingClientRect().height),
    }));
    if (head.n > 7) problems.push(`${tag}: o cabeçalho mostra ${head.n} botões com os menus fechados`);
    if (view.viewport.width < 500 && head.h > 160) problems.push(`${tag}: o cabeçalho ocupa ${head.h}px de altura no celular`);
    for (const tog of await p.locator('header .menu:not(.hidden) .menu-toggle').all()) {
      await tog.click();
      const r = await p.evaluate(() => {
        const panel = document.querySelector('.menu-panel:not([hidden])');
        if (!panel) return null;
        const b = panel.getBoundingClientRect();
        return { left: b.left, right: b.right, vw: window.innerWidth, items: [...panel.children].filter((x) => x.offsetParent).length };
      });
      const label = (await tog.textContent()).trim();
      if (!r) problems.push(`${tag}: o menu "${label}" não abriu`);
      else {
        if (r.left < 0 || r.right > r.vw) problems.push(`${tag}: o menu "${label}" passa da tela`);
        if (!r.items) problems.push(`${tag}: o menu "${label}" abriu vazio`);
      }
      await shot(`menu-${label.replace(/\W+/g, '-')}`);
      await p.keyboard.press('Escape');
    }
    if (await p.locator('.menu-panel:not([hidden])').count()) problems.push(`${tag}: Esc não fechou o menu do cabeçalho`);

    // botões do cabeçalho (dentro dos menus também) e da rede
    const ids = await p.evaluate(() => [...document.querySelectorAll('button[id^=btn]')].filter((b) => !b.closest('.hidden') && !b.disabled).map((b) => b.id));
    const all = await p.evaluate(() => [...document.querySelectorAll('[id]')].map((e) => e.id));
    const dup = [...new Set(all.filter((x, i) => all.indexOf(x) !== i))];
    if (dup.length) problems.push(`${tag}: id repetido na página: ${dup.join(', ')}`);
    for (const id of ids) {
      if (SKIP_IDS.has(id)) continue;
      try {
        if (!(await p.isVisible('#' + id))) {
          const tog = p.locator(`.menu:has(#${id}) .menu-toggle`);
          if (await tog.count()) await tog.click();
        }
        if (!(await p.isVisible('#' + id))) continue;
        await p.click('#' + id, { timeout: 2000 });
        if (id === 'btnQuality') {
          // com as medições do seed, o gráfico de latência precisa ser desenhado (não só "sem medição")
          const ok = await p.waitForSelector('#qRows svg.q-spark circle', { timeout: 3000 }).then(() => true, () => false);
          if (!ok) problems.push(`${tag}: Conexão: o gráfico de latência não foi desenhado`);
        }
        if (!(await openedDialog(id))) await overflow(`depois de ${id}`);
      } catch (e) { problems.push(`${tag}: ${id}: ${e.message.split('\n')[0]}`); }
    }

    // botões da primeira máquina da lista
    // (os do "Mais ▾" também: abre o menu antes, e confere a tela com ele aberto)
    const row = p.locator('#memberRows tr').first();
    // fechado, a linha mostra só os botões de todo dia; quem não pode usar um botão nem o recebe na página
    const shown = (await row.locator('td:last-child button:visible').allTextContents()).map((t) => t.trim());
    if (shown.length > 6) problems.push(`${tag}: a máquina mostra ${shown.length} botões sem abrir o "Mais": ${shown.join(', ')}`);
    const forbidden = who.role === 'cliente' ? '.staff-only, .admin-only' : who.role === 'tecnico' ? '.admin-only' : null;
    if (forbidden && await row.locator(forbidden).count()) problems.push(`${tag}: a linha da máquina tem botões que este perfil não pode usar`);
    if (await row.locator('[data-more]').count()) {
      await row.locator('[data-more]').click();
      await overflow('"Mais" aberto');
      await shot('mais-aberto');
      await row.locator('[data-more]').click();
    }
    const labels = (await row.locator('button').allTextContents()).map((t) => t.trim()).filter((t) => t && !SKIP_ROW.test(t));
    for (const label of [...new Set(labels)]) {
      try {
        const btn = row.locator('button', { hasText: label }).first();
        if (!(await btn.isVisible())) await row.locator('[data-more]').click();
        await btn.click({ timeout: 2000 });
        if (!(await openedDialog(`máquina: ${label}`))) await overflow(`depois de "${label}"`);
      } catch (e) { problems.push(`${tag}: máquina "${label}": ${e.message.split('\n')[0]}`); }
    }
    await overflow('fim');
  } catch (e) {
    // a tela travou (ex.: o JavaScript quebrou e o login nem apareceu): registra e segue, para a lista mostrar o erro de JavaScript junto
    problems.push(`${tag}: parou: ${e.message.split('\n')[0]}`);
  } finally { await ctx.close(); }
  return problems;
}

test('telas do painel no Chromium: sem erro, sem rolagem lateral e sem botão cortado', { skip: semNavegador, timeout: 600e3 }, async () => {
  assert.ok(chromium, 'o pacote playwright não foi encontrado (no CI ele precisa estar instalado)');
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });
  const clock = { skew: 0 };
  const s = await startServer({}, { now: () => Date.now() + clock.skew });
  s.clock = clock;
  const browser = await chromium.launch();
  try {
    await seed(s);
    const people = [
      { user: 'admin', pass: 'senha-muito-forte', role: 'admin' },
      { user: 'tecnico1', pass: SENHA, role: 'tecnico' },
      { user: 'cliente1', pass: SENHA, role: 'cliente' },
    ];
    const problems = [];
    for (const who of people) {
      for (const view of VIEWS) {
        // técnico e cliente: um desktop e um celular bastam (as telas são as mesmas, com menos botões)
        if (who.user !== 'admin' && view.tag === 'celular-pequeno-claro') continue;
        problems.push(...await sweep(browser, s.base, view, who));
      }
    }
    assert.deepEqual([...new Set(problems)], [], `Problemas nas telas (capturas em test/ui/capturas/):\n${[...new Set(problems)].join('\n')}`);
  } finally {
    await browser.close();
    s.close();
  }
});
