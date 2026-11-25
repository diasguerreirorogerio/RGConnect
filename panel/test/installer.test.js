import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ps1 = fs.readFileSync(path.join(here, '..', 'clients', 'windows', 'entrar-rgconnect.ps1'), 'utf8');

test('script do Windows confere a assinatura do MSI antes de instalar', () => {
  const sig = ps1.indexOf('Get-AuthenticodeSignature');
  const run = ps1.indexOf('msiexec.exe');
  assert.ok(sig > 0, 'o script deveria chamar Get-AuthenticodeSignature');
  assert.ok(sig < run, 'a conferência precisa vir antes do msiexec');
  assert.match(ps1, /\$sig\.Status -ne 'Valid'/);
  // quando recusa, apaga o arquivo e interrompe (throw) antes de instalar
  const block = ps1.slice(sig, run);
  assert.match(block, /Remove-Item \$msi/);
  assert.match(block, /throw /);
});

test('padrão de editor do script aceita só a Tailscale Inc.', () => {
  const m = ps1.match(/-notmatch '([^']+)'/);
  assert.ok(m, 'padrão de editor não encontrado');
  const re = new RegExp(m[1]);
  assert.ok(re.test('CN=Tailscale Inc., O=Tailscale Inc., L=Toronto, S=Ontario, C=CA'));
  assert.ok(re.test('CN=Tailscale Inc.'));
  assert.ok(re.test('O="Tailscale Inc.", C=CA'));
  assert.ok(!re.test(''));
  assert.ok(!re.test('CN=Evil Corp, O=Not Tailscale Inc., C=US'));
  assert.ok(!re.test('CN=Evil Corp, OU=Tailscale Inc.'));
  assert.ok(!re.test('CN=Tailscale Inc.x, O=Evil'));
  assert.ok(!re.test('CN=Evil, L=Tailscale Inc.'));
});
