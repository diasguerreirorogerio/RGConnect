// Instalador silencioso: ?convite=CODIGO&silencioso=1 instala e entra na rede sem nenhuma pergunta (vários caixas de uma vez).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './helpers.js';

async function setup() {
  const s = await startServer();
  await s.login();
  const net = await s.req('POST', '/api/admin/networks', { name: 'loja', password: 'senha-da-rede-1' });
  const inv = await s.req('POST', `/api/admin/networks/${net.data.id}/invites`, { hours: 1, maxUses: 5 });
  return { ...s, code: inv.data.code };
}

test('script do Windows: modo silencioso só com convite válido, e o nome passa por lista fechada', async () => {
  const { req, close, code } = await setup();
  try {
    let r = await req('GET', `/entrar.ps1?convite=${code}&silencioso=1&nome=Caixa 01`, null, { admin: false });
    assert.match(r.data, /\$Silent\s+= '1' -eq '1'/);
    assert.match(r.data, /\$HostArg\s+= 'caixa-01'/);
    assert.match(r.data, /Start-Transcript/);
    assert.doesNotMatch(r.data, /__SILENT__|__HOSTNAME__|__INVITE__/);

    r = await req('GET', '/entrar.ps1?silencioso=1', null, { admin: false });
    assert.match(r.data, /\$Silent\s+= '' -eq '1'/, 'sem convite não há modo silencioso (precisaria de senha)');

    r = await req('GET', `/entrar.ps1?convite=${code}`, null, { admin: false });
    assert.match(r.data, /\$Silent\s+= '' -eq '1'/, 'sem o parâmetro continua o script com perguntas');
    assert.match(r.data, /\$HostArg\s+= ''/);

    r = await req('GET', `/entrar.ps1?convite=${code}&silencioso=1&nome=${encodeURIComponent("x';calc;'")}`, null, { admin: false });
    assert.match(r.data, /\$HostArg\s+= 'x-calc'/, 'aspas e ponto e vírgula nunca chegam ao script');
    r = await req('GET', `/entrar.ps1?convite=${code}&nome=${encodeURIComponent("'''")}`, null, { admin: false });
    assert.match(r.data, /\$HostArg\s+= ''/, 'nome que não sobra nada vira vazio (usa o nome do computador)');
  } finally { close(); }
});

// Roda o script do Linux de verdade (bash), contra o painel de teste, numa sessão sem terminal: se ele tentasse perguntar algo,
// falharia. O tailscale e o hostname são falsos e gravam o que receberam. A checagem de root é retirada só para o teste rodar no CI.
async function runLinux(base, query) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-sh-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(dir, 'tailscale.log');
  fs.writeFileSync(path.join(bin, 'tailscale'), `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1" = ip ] && echo 100.64.0.9\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'hostname'), '#!/bin/sh\necho MAQUINA-TESTE\n', { mode: 0o755 });
  const script = (await (await fetch(`${base}/entrar.sh${query}`)).text())
    .replace('if [[ $EUID -ne 0 ]]; then', 'if false; then')
    .replace(/^PANEL_URL=.*$/m, `PANEL_URL='${base}'`);   // o painel de teste anuncia um endereço que não existe
  fs.writeFileSync(path.join(dir, 'entrar.sh'), script);
  const child = spawn('bash', [path.join(dir, 'entrar.sh')], {
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((r) => child.on('exit', r));
  const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  fs.rmSync(dir, { recursive: true, force: true });
  return { code, out, calls };
}

test('script do Linux: modo silencioso entra na rede sem perguntar nada', async () => {
  const { base, hs, close, code } = await setup();
  try {
    let r = await runLinux(base, `?convite=${code}&silencioso=1&nome=servidor-01`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.calls, /^up --login-server=https:\/\/hs\.x --authkey=\S+ --hostname=servidor-01 /m);
    assert.match(r.out, /Conectado a rede 'loja'/);

    r = await runLinux(base, `?convite=${code}&silencioso=1`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.calls, /--hostname=maquina-teste /, 'sem nome, usa o nome do computador');
    assert.equal(hs.state.keys.length >= 2, true, 'cada execução pediu a própria chave ao Headscale');
  } finally { close(); }
});

test('script do Linux: sem o modo silencioso ele pergunta (e sem terminal não segue), e sem convite não há modo silencioso', async () => {
  const { base, close, code } = await setup();
  try {
    let r = await runLinux(base, `?convite=${code}`);
    assert.notEqual(r.code, 0, 'o script com perguntas precisa do terminal');
    assert.equal(r.calls, '', 'não chegou a chamar o tailscale');

    r = await runLinux(base, '?silencioso=1');
    assert.notEqual(r.code, 0, 'sem convite o painel não liga o modo silencioso, e o script pede rede e senha');
    assert.equal(r.calls, '');
  } finally { close(); }
});
