// Histórico dos avisos pelo Telegram: o que foi enviado, o que falhou e por quê.
// O painel só descobre que o Telegram parou quando alguém olha o log do servidor; aqui isso aparece no próprio painel.

const KEEP_ROWS = 1000;
const KEEP_DAYS = 90;

export function createNoticeLog(db) {
  const insert = db.prepare('INSERT INTO notice_log (kind, ok, text, error) VALUES (?, ?, ?, ?)');

  function record({ kind, ok, text = '', error = '' }) {
    insert.run(String(kind || 'aviso').slice(0, 30), ok ? 1 : 0, String(text).slice(0, 300), String(error).slice(0, 200));
    db.prepare("DELETE FROM notice_log WHERE ts < datetime('now', ?)").run(`-${KEEP_DAYS} days`);
    db.prepare('DELETE FROM notice_log WHERE id <= (SELECT MAX(id) FROM notice_log) - ?').run(KEEP_ROWS);
  }

  const iso = (ts) => (ts ? `${ts.replace(' ', 'T')}Z` : null);

  function list(limit = 100) {
    const n = Math.max(1, Math.min(Number(limit) || 100, 500));
    return db.prepare('SELECT * FROM notice_log ORDER BY id DESC LIMIT ?').all(n)
      .map((r) => ({ id: r.id, ts: iso(r.ts), kind: r.kind, ok: !!r.ok, text: r.text, error: r.error }));
  }

  /** Resumo para o painel: último sucesso, última falha e falhas nas últimas 24 h. "Falhando" = a última tentativa foi uma falha. */
  function health() {
    const lastOk = db.prepare('SELECT ts FROM notice_log WHERE ok = 1 ORDER BY id DESC LIMIT 1').get();
    const lastFail = db.prepare('SELECT ts, id FROM notice_log WHERE ok = 0 ORDER BY id DESC LIMIT 1').get();
    const last = db.prepare('SELECT ok FROM notice_log ORDER BY id DESC LIMIT 1').get();
    const failures24h = db.prepare("SELECT COUNT(*) AS c FROM notice_log WHERE ok = 0 AND ts > datetime('now', '-1 day')").get().c;
    return {
      lastOkAt: iso(lastOk?.ts), lastFailAt: iso(lastFail?.ts), failures24h,
      failing: !!(last && !last.ok),
    };
  }

  return { record, list, health };
}
