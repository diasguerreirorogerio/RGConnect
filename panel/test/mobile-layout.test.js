import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Teste estático: guarda as peças do layout de celular. A aparência de verdade foi conferida com capturas de
// tela do Chromium em 390x844 (veja o PR); este teste só avisa se alguém remover uma dessas peças sem querer.
const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(here, '..', 'public', ...p), 'utf8');
const css = read('static', 'style.css');
const common = read('static', 'common.js');
const admin = read('static', 'admin.js');
const html = read('admin.html');

test('tabelas viram cartões em tela estreita, com o título da coluna em cada campo', () => {
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*thead \{ display: none; \}/);
  assert.match(css, /td::before \{ content: attr\(data-label\)/);
  // o texto dos <th> é copiado para os <td> (inclusive linhas criadas depois)
  assert.match(common, /td\.dataset\.label/);
  assert.match(common, /MutationObserver/);
});

test('detalhe da rede: botão de voltar e rolagem até o detalhe só em tela estreita', () => {
  assert.match(html, /id="btnBackNets"[^>]*only-narrow/);
  assert.match(css, /\.only-narrow \{ display: none; \}/);
  assert.match(css, /@media \(max-width: 820px\) \{\s*\.only-narrow \{ display: inline-flex; \}/);
  assert.match(admin, /matchMedia\('\(max-width: 820px\)'\)[\s\S]*scrollIntoView/);
});

test('campos de 16px no celular (evita o zoom automático do iOS) e alvos de toque maiores', () => {
  assert.match(css, /@media \(max-width: 640px\)[\s\S]*input, select, textarea \{ font-size: 16px; \}/);
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*button\.small \{ min-height: 40px/);
});

test('todas as tabelas do painel têm cabeçalho (necessário para os títulos nos cartões)', () => {
  const tables = html.match(/<table[\s\S]*?<\/table>/g) || [];
  assert.ok(tables.length >= 5);
  for (const t of tables) assert.match(t, /<thead>[\s\S]*<th/);
});

test('barra de botões ao lado de um título (Membros, Convites) quebra de linha em vez de passar da tela', () => {
  // conferido no Chromium em 360 e 390 px: antes, "Mensagem para a loja · Conexão · Limpar antigas · Atualizar" passava 91 a 121 px
  assert.match(css, /\.row > \.actions \{ max-width: 100%; \}/);
});
