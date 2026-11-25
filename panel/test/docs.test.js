import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Guarda contra a documentação envelhecer: o guia de operação cita scripts, variáveis, links internos e checks do CI,
// e tudo isso precisa continuar existindo.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const guia = read('docs', 'OPERACAO.md');
const readme = read('README.md');
const envExample = read('.env.example');

test('os scripts citados nos guias existem', () => {
  for (const [nome, texto] of [['OPERACAO.md', guia], ['README.md', readme]]) {
    const citados = new Set([...texto.matchAll(/(?:\.\/)?(scripts\/[a-z0-9-]+\.sh)/g)].map((m) => m[1]));
    assert.ok(citados.size > 0 || nome === 'README.md');
    for (const s of citados) assert.ok(fs.existsSync(path.join(root, s)), `${nome} cita ${s}, que não existe`);
  }
  assert.ok(fs.existsSync(path.join(root, 'install.sh')));
});

test('as variáveis do .env citadas no guia existem no .env.example', () => {
  const naoSaoDoEnv = new Set(['AGE_IDENTITY']);       // variável de um comando, não do .env
  const citadas = new Set([...guia.matchAll(/`([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?:=[^`]*)?`/g)].map((m) => m[1]));
  assert.ok(citadas.size >= 8, 'o guia deveria citar várias variáveis');
  for (const v of citadas) {
    if (naoSaoDoEnv.has(v)) continue;
    assert.match(envExample, new RegExp(`^${v}=`, 'm'), `${v} está no guia mas não no .env.example`);
  }
});

test('os links internos do guia apontam para títulos que existem', () => {
  const slug = (t) => t.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-');
  const titulos = new Set([...guia.matchAll(/^#{1,4} (.+)$/gm)].map((m) => slug(m[1])));
  const links = [...guia.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 8);
  for (const l of links) assert.ok(titulos.has(l), `link #${l} não aponta para nenhum título`);
});

test('os checks do CI citados no guia são jobs dos workflows', () => {
  const dir = path.join(root, '.github', 'workflows');
  const workflows = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  for (const job of ['test', 'build', 'exe-confere', 'scripts', 'headscale-real']) {
    assert.match(workflows, new RegExp(`^  ${job}:\\s*$`, 'm'), `o guia cita o check ${job}, que não existe nos workflows`);
    assert.ok(guia.includes(`\`${job}\``), `o guia deveria citar o check ${job}`);
  }
});

test('o README aponta para o guia de operação', () => {
  assert.match(readme, /docs\/OPERACAO\.md/);
});
