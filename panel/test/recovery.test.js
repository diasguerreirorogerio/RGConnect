import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { totpCode } from '../src/auth.js';
import { normalizeRecovery, formatRecovery, RECOVERY_COUNT } from '../src/users.js';

const SEGREDO_DONO = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const SENHA_DONO = 'senha-muito-forte';
const SENHA = 'senha-longa-123';

// Um "navegador" com a própria sessão.
function navegador(base) {
  let cookie = '';
  const f = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-RGConnect': '1', Cookie: cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  f.entrar = (username, password, totp) => f('POST', '/api/auth/login', { username, password, totp });
  f.vivo = async () => (await f('GET', '/api/admin/me')).status === 200;
  return f;
}

// O dono (ADMIN_TOTP_SECRET no .env) com 2FA ligado, já logado, e um aviso do Telegram falso para conferir.
async function cenarioDono() {
  const avisos = [];
  const notifier = { enabled: true, send: async (html, o) => { avisos.push({ html, kind: o && o.kind }); return true; }, setListener() {}, check() {} };
  const s = await startServer({ ADMIN_TOTP_SECRET: SEGREDO_DONO }, { notifier });
  const dono = navegador(s.base);
  assert.equal((await dono.entrar('admin', SENHA_DONO, totpCode(SEGREDO_DONO))).status, 200);
  return { s, dono, avisos };
}
const gerar = (nav, password = SENHA_DONO) => nav('POST', '/api/admin/me/recovery-codes', { password });
const login = (s, user, pass, code) => navegador(s.base).entrar(user, pass, code);

test('normalizeRecovery: tolera minúsculas, espaços e hífen; 6 dígitos do aplicativo nunca viram código de recuperação', () => {
  assert.equal(normalizeRecovery('abcde-fghij'), 'ABCDEFGHIJ');
  assert.equal(normalizeRecovery(' ABCDE FGHIJ '), 'ABCDEFGHIJ');
  assert.equal(normalizeRecovery('ABCDEFGHIJ'), 'ABCDEFGHIJ');
  assert.equal(normalizeRecovery('123456'), null);
  assert.equal(normalizeRecovery('ABCDE-FGHI0'), null, '0 não existe no alfabeto');
  assert.equal(normalizeRecovery('ABCDE-FGHIJK'), null);
  assert.equal(normalizeRecovery(''), null);
  assert.equal(normalizeRecovery(null), null);
  assert.equal(formatRecovery('ABCDEFGHIJ'), 'ABCDE-FGHIJ');
});

test('gerar: 10 códigos de uso único, exige senha, e só aparecem uma vez (no banco fica só o hash)', async () => {
  const { s, dono } = await cenarioDono();
  try {
    let st = (await dono('GET', '/api/admin/me/recovery-codes')).data;
    assert.deepEqual({ t: st.twoFactor, r: st.remaining, n: st.total, g: st.generatedAt }, { t: true, r: 0, n: RECOVERY_COUNT, g: null });
    assert.equal((await dono('GET', '/api/admin/me')).data.recoveryLeft, 0, '/me avisa que não há códigos (a tela mostra o aviso)');

    assert.equal((await gerar(dono, 'senha-errada')).status, 403, 'senha atual errada: recusa');
    assert.equal((await gerar(dono, '')).status, 403);
    const r = await gerar(dono);
    assert.equal(r.status, 200);
    assert.equal(r.data.codes.length, RECOVERY_COUNT);
    assert.ok(r.data.codes.every((c) => /^[A-Z2-7]{5}-[A-Z2-7]{5}$/.test(c)), 'formato XXXXX-XXXXX');
    assert.equal(new Set(r.data.codes).size, RECOVERY_COUNT, 'todos diferentes');

    st = (await dono('GET', '/api/admin/me/recovery-codes')).data;
    assert.equal(st.remaining, RECOVERY_COUNT);
    assert.ok(st.generatedAt);
    assert.ok(!JSON.stringify(st).match(/[A-Z2-7]{5}-[A-Z2-7]{5}/), 'a consulta nunca devolve os códigos');
    assert.equal((await dono('GET', '/api/admin/me')).data.recoveryLeft, RECOVERY_COUNT);

    const linhas = s.parts.db.prepare('SELECT code_hash FROM recovery_codes').all();
    assert.equal(linhas.length, RECOVERY_COUNT);
    for (const c of r.data.codes) {
      const crua = c.replace('-', '');
      assert.ok(linhas.every((l) => !l.code_hash.includes(crua) && !l.code_hash.includes(c)), 'o banco não guarda o código em texto');
    }
    const audit = (await dono('GET', '/api/admin/audit')).data;
    assert.ok(audit.some((a) => a.action === 'recovery_codes_generate'));
    assert.ok(!JSON.stringify(audit).includes(r.data.codes[0]), 'o registro de atividades não leva os códigos');
  } finally { s.close(); }
});

test('entrar com código de recuperação: vale uma vez, exige a senha, avisa no registro e no Telegram', async () => {
  const { s, dono, avisos } = await cenarioDono();
  try {
    const { codes } = (await gerar(dono)).data;

    // sem a senha certa, o código sozinho não entra
    assert.equal((await login(s, 'admin', 'errada-errada', codes[0])).status, 401);
    assert.equal((await dono('GET', '/api/admin/me/recovery-codes')).data.remaining, RECOVERY_COUNT, 'senha errada não gasta o código');

    const cel = navegador(s.base);
    const r = await cel.entrar('admin', SENHA_DONO, codes[0]);
    assert.equal(r.status, 200);
    assert.equal(r.data.recoveryUsed, true);
    assert.equal(r.data.recoveryLeft, RECOVERY_COUNT - 1);
    assert.ok(await cel.vivo());

    // o mesmo código não vale de novo; os outros valem
    const reuso = await login(s, 'admin', SENHA_DONO, codes[0]);
    assert.equal(reuso.status, 401);
    assert.equal(reuso.data.needTotp, true);
    assert.match(reuso.data.error, /incorreto ou já usado/);
    assert.equal((await login(s, 'admin', SENHA_DONO, codes[1])).status, 200);
    assert.equal((await dono('GET', '/api/admin/me/recovery-codes')).data.remaining, RECOVERY_COUNT - 2);

    const audit = (await dono('GET', '/api/admin/audit')).data;
    const usos = audit.filter((a) => a.action === 'login_recovery');
    assert.equal(usos.length, 2);
    assert.ok(usos.every((a) => !JSON.stringify(a).includes(codes[0].replace('-', ''))), 'o registro não leva o código');
    assert.equal(avisos.filter((a) => a.kind === 'login_recovery').length, 2, 'avisa no Telegram a cada uso');
    assert.match(avisos.find((a) => a.kind === 'login_recovery').html, /código de recuperação/);
    assert.ok(!avisos.some((a) => a.html.includes(codes[0])), 'o aviso não leva o código');

    // login normal (aplicativo) segue igual, e não conta como recuperação
    const normal = await login(s, 'admin', SENHA_DONO, totpCode(SEGREDO_DONO, Date.now() + 30000));
    assert.equal(normal.status, 200);
    assert.equal(normal.data.recoveryUsed, undefined);
  } finally { s.close(); }
});

test('formas de digitar: minúsculas, sem hífen, com espaço; código errado não entra e não gasta nada', async () => {
  const { s, dono } = await cenarioDono();
  try {
    const { codes } = (await gerar(dono)).data;
    assert.equal((await login(s, 'admin', SENHA_DONO, codes[0].toLowerCase())).status, 200);
    assert.equal((await login(s, 'admin', SENHA_DONO, codes[1].replace('-', ' '))).status, 200);
    assert.equal((await login(s, 'admin', SENHA_DONO, codes[2].replace('-', ''))).status, 200);
    const ruim = await login(s, 'admin', SENHA_DONO, 'AAAAA-AAAAA');
    assert.equal(ruim.status, 401);
    assert.equal((await dono('GET', '/api/admin/me/recovery-codes')).data.remaining, RECOVERY_COUNT - 3);
    // 6 dígitos errados seguem sendo tratados como código do aplicativo
    const dig = await login(s, 'admin', SENHA_DONO, '000000');
    assert.equal(dig.status, 401);
    assert.match(dig.data.error, /autenticador/);
  } finally { s.close(); }
});

test('gerar de novo invalida os códigos antigos', async () => {
  const { s, dono } = await cenarioDono();
  try {
    const antigos = (await gerar(dono)).data.codes;
    const novos = (await gerar(dono)).data.codes;
    assert.equal(s.parts.db.prepare('SELECT COUNT(*) AS c FROM recovery_codes').get().c, RECOVERY_COUNT);
    assert.equal((await login(s, 'admin', SENHA_DONO, antigos[0])).status, 401, 'o código antigo não vale mais');
    assert.equal((await login(s, 'admin', SENHA_DONO, novos[0])).status, 200);
  } finally { s.close(); }
});

test('sem 2FA ativo não há como gerar códigos (e o código de recuperação não substitui a senha)', async () => {
  const s = await startServer();
  try {
    await s.login();
    const resp = await s.req('POST', '/api/admin/me/recovery-codes', { password: SENHA_DONO });
    assert.equal(resp.status, 409);
    assert.match(resp.data.error, /Ative o 2FA/);
    assert.equal((await s.req('GET', '/api/admin/me')).data.recoveryLeft, null, 'sem 2FA a tela não cobra códigos');
  } finally { s.close(); }
});

test('contas de técnicos: cada uma tem os seus códigos; um código de outra conta não entra', async () => {
  const { s, dono } = await cenarioDono();
  try {
    const maria = (await dono('POST', '/api/admin/users', { username: 'maria', password: SENHA, role: 'tecnico', totp: true })).data;
    const joao = (await dono('POST', '/api/admin/users', { username: 'joao', password: SENHA, role: 'tecnico', totp: true })).data;
    const m = navegador(s.base); const j = navegador(s.base);
    assert.equal((await m.entrar('maria', SENHA, totpCode(maria.totpSecret))).status, 200);
    assert.equal((await j.entrar('joao', SENHA, totpCode(joao.totpSecret))).status, 200);

    const cm = (await gerar(m, SENHA)).data.codes;
    const cj = (await gerar(j, SENHA)).data.codes;
    assert.equal((await gerar(m, 'errada-errada')).status, 403);
    assert.equal((await login(s, 'maria', SENHA, cj[0])).status, 401, 'código do João não entra na conta da Maria');
    assert.equal((await login(s, 'joao', SENHA, cm[0])).status, 401, 'nem o contrário');
    const ok = await login(s, 'maria', SENHA, cm[0]);
    assert.equal(ok.status, 200);
    assert.equal(ok.data.recoveryLeft, RECOVERY_COUNT - 1);

    const lista = (await dono('GET', '/api/admin/users')).data;
    assert.equal(lista.find((u) => u.username === 'maria').recoveryLeft, RECOVERY_COUNT - 1, 'a lista de usuários mostra quantos restam');
    assert.equal(lista.find((u) => u.username === 'joao').recoveryLeft, RECOVERY_COUNT);
    assert.equal(lista.find((u) => u.owner).recoveryLeft, 0);

    // redefinir o 2FA, tirar o 2FA ou remover a conta apagam os códigos
    await dono('PATCH', `/api/admin/users/${maria.id}`, { resetTotp: true });
    assert.equal(s.parts.db.prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE username = 'maria'").get().c, 0);
    assert.equal((await login(s, 'maria', SENHA, cm[1])).status, 401, 'depois de redefinir o 2FA, os códigos antigos não valem');
    await dono('PATCH', `/api/admin/users/${joao.id}`, { removeTotp: true });
    assert.equal(s.parts.db.prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE username = 'joao'").get().c, 0);
    assert.equal((await login(s, 'joao', SENHA)).status, 200, 'sem 2FA entra só com a senha');
    // conta nova com o mesmo nome não herda códigos
    const ana = (await dono('POST', '/api/admin/users', { username: 'ana', password: SENHA, role: 'tecnico', totp: true })).data;
    const a = navegador(s.base); await a.entrar('ana', SENHA, totpCode(ana.totpSecret));
    await gerar(a, SENHA);
    await dono('DELETE', `/api/admin/users/${ana.id}`);
    assert.equal(s.parts.db.prepare("SELECT COUNT(*) AS c FROM recovery_codes WHERE username = 'ana'").get().c, 0);
  } finally { s.close(); }
});

test('só dá para gerar com sessão aberta (sem login: 401) e tentativas de senha têm limite', async () => {
  const { s, dono } = await cenarioDono();
  try {
    const anon = navegador(s.base);
    assert.equal((await anon('POST', '/api/admin/me/recovery-codes', { password: SENHA_DONO })).status, 401);
    assert.equal((await anon('GET', '/api/admin/me/recovery-codes')).status, 401);
    let ultimo;
    for (let i = 0; i < 12; i++) ultimo = await gerar(dono, 'errada-' + i);
    assert.equal(ultimo.status, 429, 'depois de 10 tentativas, bloqueia por alguns minutos');
    assert.equal((await gerar(dono)).status, 429, 'mesmo com a senha certa, enquanto bloqueado');
  } finally { s.close(); }
});

test('o código de recuperação não deixa passar do segundo fator para outro lugar: o TOTP usado antes continua de uso único', async () => {
  const { s, dono } = await cenarioDono();
  try {
    const { codes } = (await gerar(dono)).data;
    const passo = totpCode(SEGREDO_DONO, Date.now() + 30000);
    assert.equal((await login(s, 'admin', SENHA_DONO, passo)).status, 200);
    assert.equal((await login(s, 'admin', SENHA_DONO, passo)).status, 401, 'TOTP repetido segue recusado');
    assert.equal((await login(s, 'admin', SENHA_DONO, codes[0])).status, 200, 'e o código de recuperação funciona independente disso');
  } finally { s.close(); }
});
