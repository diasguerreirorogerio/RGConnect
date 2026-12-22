// Avisos de disco quase cheio e de problemas que o app encontrou na máquina (Telegram e WhatsApp, redes com "Avisar").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';
import { createMachineAlerts, diskProblems, healthProblems, REMIND_MS } from '../src/machine-alerts.js';
import { createAlerts } from '../src/whatsapp.js';

const SENHA = 'senha-da-rede-1';
const disco = (livreMb, totalMb = 100000, nome = 'C:') => ({ disks: [{ name: nome, totalMb, freeMb: livreMb }] });

test('diskProblems: só disco com menos de 10% livre, com o tamanho no texto', () => {
  assert.deepEqual(diskProblems(disco(20000)), []);
  assert.deepEqual(diskProblems(disco(10000)), [], '10% exatos ainda não é aviso');
  const p = diskProblems({ disks: [{ name: 'C:', totalMb: 102400, freeMb: 5120 }, { name: 'D:', totalMb: 0, freeMb: 0 }] });
  assert.equal(p.length, 1, 'disco de tamanho zero é ignorado');
  assert.equal(p[0].key, 'disco:C:');
  assert.match(p[0].text, /disco C: quase cheio: 5% livre \(5 GB de 100 GB\)/);
  assert.deepEqual(diskProblems(null), []);
});

test('healthProblems: avisa falhas e alertas, não o RDP desligado nem o servidor antigo', () => {
  const keys = healthProblems(['sem_tailscale', 'rdp_desligado', 'servidor_antigo', 'dns', 'rdp_firewall']).map((p) => p.key);
  assert.deepEqual(keys, ['saude:sem_tailscale', 'saude:dns', 'saude:rdp_firewall']);
});

test('WhatsApp recebe os avisos de disco e de problema na máquina (como os de offline)', async () => {
  const wa = [];
  const alerts = createAlerts({ telegram: null, whatsapp: { enabled: true, all: false, send: async (t, o) => { wa.push(o.kind); return true; } } });
  for (const kind of ['disco_cheio', 'problema_maquina', 'link_create']) await alerts.send('<b>x</b>', { kind });
  assert.deepEqual(wa, ['disco_cheio', 'problema_maquina'], 'aviso administrativo continua só no Telegram');
});

// cenário direto no módulo: um Headscale de mentira com uma máquina e um relógio que avança
function modulo({ avisar = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-av-'));
  const db = openDb(dir);
  db.prepare("INSERT INTO networks (name, display_name, password_hash, notify_offline) VALUES ('loja', 'Loja <Centro>', 'x', ?)").run(avisar);
  const hs = { listNodes: async () => [{ givenName: 'caixa01', name: 'caixa01', ipAddresses: ['100.64.0.5', 'fd7a::5'], user: { name: 'loja' } }] };
  const enviados = [];
  const alerts = { enabled: true, send: async (html, o) => { enviados.push({ html, kind: o?.kind }); } };
  let agora = Date.parse('2026-12-17T12:00:00Z');
  const ma = createMachineAlerts({ db, hs, alerts, now: () => agora, log: { error() {} } });
  return { db, ma, enviados, avancar: (ms) => { agora += ms; } };
}

test('disco quase cheio: avisa uma vez, não repete, lembra depois de 7 dias e avisa quando volta', async () => {
  const { ma, enviados, avancar } = modulo();
  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(3000)));
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].kind, 'disco_cheio');
  assert.match(enviados[0].html, /⚠️ <b>caixa01<\/b> \(Loja &lt;Centro&gt;\): disco C: quase cheio: 3% livre/);

  avancar(6 * 3600e3);
  assert.equal(await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(2000))), null, 'mesmo problema, pouco tempo depois: nada');
  assert.equal(enviados.length, 1);

  avancar(REMIND_MS);
  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(2000)));
  assert.equal(enviados.length, 2);
  assert.match(enviados[1].html, /⏰ Continua em <b>caixa01<\/b> .* há mais de 7 dias: disco C:/);
  avancar(3600e3);
  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(2000)));
  assert.equal(enviados.length, 2, 'o lembrete conta a semana de novo');

  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(40000)));
  assert.equal(enviados.length, 3);
  assert.match(enviados[2].html, /✅ <b>caixa01<\/b> .*o disco C: voltou a ter espaço/);
  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(40000)));
  assert.equal(enviados.length, 3, 'resolvido não se repete');

  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(1000)));
  assert.equal(enviados.length, 4, 'voltou a encher: avisa de novo');
});

test('problemas da máquina: avisa os novos e os resolvidos, sem misturar com os de disco', async () => {
  const { ma, enviados } = modulo();
  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(1000)));
  await ma.evaluate('100.64.0.5', 'saude:', healthProblems(['servico_parado', 'rdp_desligado']));
  assert.equal(enviados.length, 2);
  assert.equal(enviados[1].kind, 'problema_maquina');
  assert.match(enviados[1].html, /serviço do Tailscale parado/);
  assert.doesNotMatch(enviados[1].html, /RDP desligado/);
  assert.doesNotMatch(enviados[1].html, /disco/, 'a verificação não mexe no aviso de disco');

  await ma.evaluate('100.64.0.5', 'saude:', healthProblems(['dns']));
  assert.equal(enviados.length, 3);
  assert.match(enviados[2].html, /⚠️ .*nomes não resolvem/);
  assert.match(enviados[2].html, /✅ .*resolvido: serviço do Tailscale parado/);
  assert.doesNotMatch(enviados[2].html, /disco/, 'a verificação não apaga o aviso de disco');
});

test('rede sem "Avisar": não manda nada, mas guarda o estado (ligar o aviso depois não dispara tudo de uma vez)', async () => {
  const { db, ma, enviados } = modulo({ avisar: 0 });
  assert.equal(await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(1000))), null);
  assert.equal(enviados.length, 0);
  db.prepare("UPDATE networks SET notify_offline = 1 WHERE name = 'loja'").run();
  await ma.evaluate('100.64.0.5', 'disco:', diskProblems(disco(1000)));
  assert.equal(enviados.length, 0, 'o problema já era conhecido');
});

test('IP desconhecido ou sem canal de aviso: nada acontece', async () => {
  const { db, ma, enviados } = modulo();
  assert.equal(await ma.evaluate('100.64.9.9', 'disco:', diskProblems(disco(1000))), null);
  assert.equal(enviados.length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM machine_alerts').get().n, 0);
  const desligado = createMachineAlerts({ db, hs: { listNodes: async () => { throw new Error('não devia consultar'); } }, alerts: { enabled: false } });
  assert.equal(await desligado.evaluate('100.64.0.5', 'disco:', []), null);
});

test('banco antigo: a migração cria a tabela dos avisos de máquina', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-av-old-'));
  const velho = new DatabaseSync(path.join(dir, 'panel.db'));
  velho.exec('CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL, password_hash TEXT NOT NULL)');
  velho.close();
  const db = openDb(dir);
  const cols = db.prepare('PRAGMA table_info(machine_alerts)').all().map((c) => c.name);
  assert.deepEqual(cols, ['ip', 'cond', 'since', 'notified_at']);
});

test('pelas rotas do app: inventário com disco cheio e verificação com problema viram aviso; app antigo não muda nada', async () => {
  const enviados = [];
  const notifier = { enabled: true, send: async (html) => { enviados.push(html); return true; } };
  const s = await startServer({}, { notifier });
  try {
    await s.login();
    await s.req('POST', '/api/admin/networks', { name: 'loja', password: SENHA, notifyOffline: true });
    const j = (await s.req('POST', '/api/join', { network: 'loja', password: SENHA, hostname: 'caixa01' }, { admin: false })).data;
    const ip = s.hs._registerWithKey(j.authKey, 'caixa01').ipAddresses.find((x) => x.includes('.'));
    const app = (rota, body) => s.req('POST', `/api/app/${rota}`, body, { admin: false });
    const espera = async (n) => { for (let i = 0; i < 50 && enviados.length < n; i++) await new Promise((r) => setTimeout(r, 20)); };
    const inicio = enviados.length;

    assert.equal((await app('inventory', { ip, inventory: { os: 'Windows 11', ...disco(2000) } })).status, 200);
    await espera(inicio + 1);
    assert.equal(enviados.length, inicio + 1);
    assert.match(enviados.at(-1), /caixa01.*disco C: quase cheio/);

    await app('report', { ip, version: '1.6.0', health: ['rdp_firewall'] });
    await espera(inicio + 2);
    assert.equal(enviados.length, inicio + 2);
    assert.match(enviados.at(-1), /RDP bloqueado no firewall/);

    await app('report', { ip, version: '1.6.0' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(enviados.length, inicio + 2, 'app que não manda a verificação não dá o problema por resolvido');

    await app('report', { ip, version: '1.6.0', health: [] });
    await espera(inicio + 3);
    assert.match(enviados.at(-1), /resolvido: RDP bloqueado no firewall/);

    await app('report', { ip: '100.64.9.9', version: '1.6.0', health: ['sem_tailscale'] });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(enviados.length, inicio + 3, 'IP que não é da VPN não avisa');
  } finally { s.close(); }
});
