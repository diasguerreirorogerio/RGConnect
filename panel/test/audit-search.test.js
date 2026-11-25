import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { csvCell } from '../src/audit-search.js';

// O painel apaga registros com mais de 180 dias a cada gravação na auditoria: as datas de teste são relativas a hoje.
// D(n) = o dia "n" de uma sequência que termina 22 dias atrás (D(1) é o mais antigo).
const D = (n) => new Date(Date.now() - (30 - n) * 86400e3).toISOString().slice(0, 10);

// grava linhas de teste direto no banco, com data, autor, ação, detalhe e IP conhecidos
function semear(db, linhas) {
  const ins = db.prepare('INSERT INTO audit_log (ts, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)');
  for (const [ts, actor, action, detail, ip] of linhas) ins.run(ts, actor, action, detail, ip);
}

async function cenario() {
  const s = await startServer();
  await s.login();
  const db = s.parts.db;
  db.exec('DELETE FROM audit_log');
  semear(db, [
    [`${D(1)} 10:00:00`, 'admin', 'login', '', '10.0.0.1'],
    [`${D(2)} 23:30:00`, 'joao', 'login_failed', '', '203.0.113.9'],
    [`${D(3)} 08:15:00`, 'admin', 'network_create', '{"name":"loja-centro"}', '10.0.0.1'],
    [`${D(4)} 12:00:00`, 'entrada:pc-100%', 'join_request', '{"network":"loja"}', '198.51.100.7'],
    [`${D(5)} 09:00:00`, 'telegram:@maria', 'join_approve', '{"via":"telegram"}', ''],
    [`${D(6)} 18:00:00`, 'admin', 'login', '', '10.0.0.2'],
  ]);
  const busca = async (qs) => (await s.req('GET', `/api/admin/audit/search?${qs}`));
  return { s, busca };
}

test('filtros por ação, autor, texto, IP e período', async () => {
  const { s, busca } = await cenario();
  try {
    let r = await busca('action=login');
    assert.deepEqual(r.data.rows.map((x) => x.ts.slice(0, 10)), [D(6), D(1)], 'mais recente primeiro');
    assert.equal(r.data.total, 2);

    r = await busca('actor=JOAO');
    assert.deepEqual(r.data.rows.map((x) => x.action), ['login_failed'], 'autor sem diferenciar maiúsculas');

    r = await busca('q=loja-centro');
    assert.deepEqual(r.data.rows.map((x) => x.action), ['network_create'], 'texto livre no detalhe');
    r = await busca('q=198.51.100');
    assert.deepEqual(r.data.rows.map((x) => x.action), ['join_request'], 'texto livre no IP');
    r = await busca('q=telegram');
    assert.deepEqual(r.data.rows.map((x) => x.action), ['join_approve'], 'texto livre no autor e no detalhe da mesma linha: aparece uma vez');
    r = await busca('q=maria');
    assert.equal(r.data.total, 1, 'texto livre no autor');

    r = await busca(`from=${D(3)}&to=${D(5)}`);
    assert.deepEqual(r.data.rows.map((x) => x.ts.slice(0, 10)), [D(5), D(4), D(3)], '"até" com só a data inclui o dia inteiro');
    r = await busca(`from=${D(2)}T00:00:00Z&to=${D(2)}T23:00:00Z`);
    assert.equal(r.data.total, 0, 'com hora, o limite é exato (23:30 fica de fora)');
    r = await busca(`from=${D(2)}T00:00:00Z&to=${D(2)}T23:45:00Z`);
    assert.equal(r.data.total, 1);

    r = await busca(`action=login&actor=admin&from=${D(5)}`);
    assert.equal(r.data.total, 1, 'filtros se combinam');
  } finally { s.close(); }
});

test('% e _ no texto são literais, não curingas', async () => {
  const { s, busca } = await cenario();
  try {
    let r = await busca('q=' + encodeURIComponent('%'));
    assert.deepEqual(r.data.rows.map((x) => x.action), ['join_request'], 'só a linha que tem % de verdade');
    r = await busca('actor=' + encodeURIComponent('_'));
    assert.equal(r.data.total, 0, '_ não casa qualquer letra');
  } finally { s.close(); }
});

test('paginação com total e hasMore, e limite máximo', async () => {
  const { s, busca } = await cenario();
  try {
    let r = await busca('limit=4');
    assert.equal(r.data.rows.length, 4);
    assert.equal(r.data.total, 6);
    assert.equal(r.data.hasMore, true);
    r = await busca('limit=4&offset=4');
    assert.equal(r.data.rows.length, 2);
    assert.equal(r.data.hasMore, false);
    r = await busca('limit=999999');
    assert.equal(r.data.limit, 500);
    r = await busca('limit=0&offset=-5');
    assert.ok(r.data.limit >= 1 && r.data.offset === 0);
  } finally { s.close(); }
});

test('datas inválidas dão erro 400 e a lista de ações vem sem repetição', async () => {
  const { s, busca } = await cenario();
  try {
    assert.equal((await busca('from=ontem')).status, 400);
    assert.equal((await busca('to=32/13/2026')).status, 400);
    const r = await s.req('GET', '/api/admin/audit/actions');
    assert.deepEqual(r.data, ['join_approve', 'join_request', 'login', 'login_failed', 'network_create']);
  } finally { s.close(); }
});

test('exportação CSV: BOM, ponto e vírgula, aspas, filtros e registro da exportação', async () => {
  const { s } = await cenario();
  try {
    semear(s.parts.db, [[`${D(7)} 10:00:00`, 'admin', 'note', 'linha1\nlinha2 "aspas"; ponto e vírgula', '']]);
    const res = await fetch(`${s.base}/api/admin/audit/export.csv?action=note`, { headers: { Cookie: await cookieDe(s) } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    assert.match(res.headers.get('content-disposition'), /attachment; filename="rgconnect-atividades-\d{4}-\d{2}-\d{2}\.csv"/);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.deepEqual([...bytes.subarray(0, 3)], [0xEF, 0xBB, 0xBF], 'BOM para o Excel abrir os acentos');
    const text = bytes.toString('utf8').slice(1);
    const linhas = text.split('\r\n');
    assert.equal(linhas[0], 'Data (UTC);Quem;Acao;Detalhes;IP');
    assert.equal(linhas[1], `${D(7)}T10:00:00Z;admin;note;"linha1\nlinha2 ""aspas""; ponto e vírgula";`);

    // sem filtro, traz todas as linhas
    const tudo = Buffer.from(await (await fetch(`${s.base}/api/admin/audit/export.csv`, { headers: { Cookie: await cookieDe(s) } })).arrayBuffer()).toString('utf8');
    assert.ok(tudo.split('\r\n').filter(Boolean).length >= 8, 'cabeçalho + as 7 semeadas (+ a exportação anterior)');

    const log = (await s.req('GET', '/api/admin/audit/search?action=audit_export')).data.rows;
    assert.ok(log.length >= 1, 'exportar fica registrado');
  } finally { s.close(); }
});

test('CSV: texto que começaria uma fórmula é neutralizado (injeção em planilha)', () => {
  assert.equal(csvCell('=cmd|\' /C calc\'!A0'), '\'=cmd|\' /C calc\'!A0');
  assert.equal(csvCell('+1+1'), '\'+1+1');
  assert.equal(csvCell('-2+3'), '\'-2+3');
  assert.equal(csvCell('@SUM(A1)'), '\'@SUM(A1)');
  assert.equal(csvCell('\t=x'), "'\t=x");
  assert.equal(csvCell('texto normal'), 'texto normal');
  assert.equal(csvCell('a;b'), '"a;b"');
  assert.equal(csvCell('diz "oi"'), '"diz ""oi"""');
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(42), '42');
});

test('hostname malicioso de um pedido de entrada não vira fórmula no CSV exportado', async () => {
  const { s } = await cenario();
  try {
    semear(s.parts.db, [[`${D(8)} 10:00:00`, '=HYPERLINK("http://x")', 'join_request', '=1+1', '']]);
    const bytes = Buffer.from(await (await fetch(`${s.base}/api/admin/audit/export.csv?q=HYPERLINK`, { headers: { Cookie: await cookieDe(s) } })).arrayBuffer());
    const linha = bytes.toString('utf8').slice(1).split('\r\n')[1];
    assert.ok(linha.includes('"\'=HYPERLINK(""http://x"")"'), `o autor foi neutralizado: ${linha}`);
    assert.ok(linha.includes(';\'=1+1;'), 'o detalhe também');
    assert.ok(!/(^|;)[=+\-@]/.test(linha.replace(/^[^;]*;/, '')), 'nenhuma célula começa com caractere de fórmula');
  } finally { s.close(); }
});

test('só administradores buscam e exportam', async () => {
  const { s } = await cenario();
  try {
    await s.req('POST', '/api/admin/users', { username: 'joao', password: 'senha-do-joao-1', role: 'tecnico' });
    const t = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'joao', password: 'senha-do-joao-1' }) });
    const cookie = t.headers.get('set-cookie').split(';')[0];
    for (const url of ['/api/admin/audit/search', '/api/admin/audit/actions', '/api/admin/audit/export.csv']) {
      assert.equal((await fetch(s.base + url, { headers: { Cookie: cookie } })).status, 403, url);
    }
  } finally { s.close(); }
});

// cookie de sessão do administrador do cenário (o helper guarda o cookie internamente)
async function cookieDe(s) {
  const res = await fetch(`${s.base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'senha-muito-forte' }),
  });
  return res.headers.get('set-cookie').split(';')[0];
}
