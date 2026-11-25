import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', 'public', 'entrar.html'), 'utf8');
const entrar_js = fs.readFileSync(path.join(here, '..', 'public', 'static', 'entrar.js'), 'utf8');

const input = (id) => {
  const m = html.match(new RegExp(`<input[^>]*\\bid="${id}"[^>]*>`));
  assert.ok(m, `campo #${id} não encontrado`);
  return m[0];
};

test('página de entrada não deixa o navegador preencher o login do painel', () => {
  // o painel e esta página ficam no mesmo endereço: o Chrome ignora autocomplete="off" e usaria o login salvo
  assert.match(input('password'), /autocomplete="new-password"/);
  assert.match(input('network'), /autocomplete="off"/);
  assert.match(input('hostname'), /autocomplete="off"/);
  // nomes que não lembram usuário/senha de login
  assert.doesNotMatch(input('network'), /name="(username|user|login|network)"/);
  assert.doesNotMatch(input('password'), /name="password"/);
});

test('o script da página lê os campos pelo id (renomear o name não quebra)', () => {
  assert.match(entrar_js, /\$\('#network'\)\.value/);
  assert.match(entrar_js, /\$\('#password'\)\.value/);
  assert.match(entrar_js, /\$\('#hostname'\)/);
});
