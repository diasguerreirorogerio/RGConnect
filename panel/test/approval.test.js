import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { openDb } from '../src/db.js';

test('aprovação manual de novos membros', async () => {
  const { hs, req, login, close } = await startServer();
  try {
    await login();
    const net = (await req('POST', '/api/admin/networks', { name: 'loja', password: 'abc123-senha', requireApproval: true, maxMembers: 1 })).data;
    assert.equal(net.requireApproval, true);

    // pedido com senha fica pendente, sem chave
    let r = await req('POST', '/api/join', { network: 'loja', password: 'abc123-senha', hostname: 'caixa01' }, { admin: false });
    assert.equal(r.status, 202);
    assert.equal(r.data.pending, true);
    assert.equal(r.data.authKey, undefined);
    const { requestId, token } = r.data;

    // consulta: ainda pendente; token errado não vê nada
    r = await req('GET', `/api/join/requests/${requestId}`, null, { admin: false, headers: { 'X-Join-Token': token } });
    assert.equal(r.status, 202);
    r = await req('GET', `/api/join/requests/${requestId}`, null, { admin: false, headers: { 'X-Join-Token': 'errado' } });
    assert.equal(r.status, 404);

    // aparece no painel
    let ov = (await req('GET', '/api/admin/networks')).data;
    assert.equal(ov[0].pendingCount, 1);
    const list = (await req('GET', `/api/admin/networks/${net.id}/requests`)).data;
    assert.equal(list.length, 1);
    assert.equal(list[0].hostname, 'caixa01');

    // aprova: o cliente recebe a chave uma única vez
    r = await req('POST', `/api/admin/networks/${net.id}/requests/${requestId}`, { approve: true });
    assert.equal(r.status, 200);
    r = await req('GET', `/api/join/requests/${requestId}?token=${token}`, null, { admin: false });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.authKey);
    assert.equal(r.data.siteId, net.id);
    assert.match(r.data.commands.windows, /--authkey=/);
    r = await req('GET', `/api/join/requests/${requestId}?token=${token}`, null, { admin: false });
    assert.equal(r.status, 410);
    hs._registerWithKey(hs.state.keys.at(-1).key, 'caixa01');

    // arquivo .rdp da máquina
    {
      const node = hs.state.nodes.at(-1);
      const rdp = await req('GET', `/api/admin/members/${node.id}/rdp?motivo=teste`);
      assert.equal(rdp.status, 200);
      assert.match(rdp.data, /^full address:s:100\.64\.0\.\d+\r\n/);
      assert.match(rdp.data, /prompt for credentials:i:1/);
    }

    // segundo pedido: recusado
    await req('PATCH', `/api/admin/networks/${net.id}`, { maxMembers: 5 });
    r = await req('POST', '/api/join', { network: 'loja', password: 'abc123-senha', hostname: 'caixa02' }, { admin: false });
    const second = r.data;
    await req('POST', `/api/admin/networks/${net.id}/requests/${second.requestId}`, { approve: false });
    r = await req('GET', `/api/join/requests/${second.requestId}?token=${second.token}`, null, { admin: false });
    assert.equal(r.status, 403);
    assert.match(r.data.error, /recusou/);
    // decidir de novo não é permitido
    r = await req('POST', `/api/admin/networks/${net.id}/requests/${second.requestId}`, { approve: true });
    assert.equal(r.status, 404);

    // convite dispensa a aprovação
    const inv = (await req('POST', `/api/admin/networks/${net.id}/invites`, { hours: 1, maxUses: 1 })).data;
    r = await req('POST', '/api/join', { invite: inv.code, hostname: 'caixa03' }, { admin: false });
    assert.equal(r.status, 200);
    assert.ok(r.data.authKey);

    // auditoria registra pedido, aprovação e recusa
    const audit = (await req('GET', '/api/admin/audit')).data.map((a) => a.action);
    for (const a of ['join_request', 'join_approve', 'join_reject']) assert.ok(audit.includes(a), a);

    ov = (await req('GET', '/api/admin/networks')).data;
    assert.equal(ov[0].pendingCount, 0);
  } finally { close(); }
});

test('migração: banco antigo ganha a coluna require_approval', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-old-'));
  const old = new DatabaseSync(path.join(dir, 'rgconnect.sqlite'));
  old.exec(`CREATE TABLE networks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '', password_hash TEXT NOT NULL, hs_user_id TEXT, is_support INTEGER NOT NULL DEFAULT 0,
    join_enabled INTEGER NOT NULL DEFAULT 1, max_members INTEGER NOT NULL DEFAULT 50, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    INSERT INTO networks (name, display_name, password_hash) VALUES ('antiga', 'Antiga', 'x');`);
  old.close();
  const db = openDb(dir);
  const row = db.prepare('SELECT require_approval FROM networks WHERE name = ?').get('antiga');
  assert.equal(row.require_approval, 0);
});
