// Gravação das sessões da tela pelo navegador (Guacamole).
//
// Quando a gravação está ligada (padrão, com a tela pelo navegador configurada; GUACAMOLE_GRAVAR=0 desliga), cada conexão aberta pelo
// painel leva ao Guacamole os parâmetros de gravação: o guacd grava a sessão (o que aparece na tela e o mouse, sem as teclas digitadas)
// num arquivo em /recordings dentro do contêiner, que é a pasta data/panel/gravacoes do VPS, a mesma que o painel vê em DATA_DIR/gravacoes.
// O painel guarda quem abriu, qual máquina, quando e o motivo, e apaga os arquivos com mais de GUACAMOLE_GRAVACOES_DIAS dias (padrão 7).
// Só administradores assistem (no navegador, pela página /gravacao, que toca o arquivo com o guacamole-common-js do próprio painel), e
// cada vez que alguém assiste vai para o registro de atividades.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sqlTime, isoTime } from './sessions-log.js';

export const GUACD_RECORDING_PATH = '/recordings';
const NAME_RE = /^rgc-\d{13}-[0-9a-f]{12}$/;
const KEEP_ROWS_DAYS = 180;

export class RecordingError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

/** Configuração: gravar ou não, a pasta que o painel vê e por quantos dias guardar. */
export function recordingConfig(env = {}, dataDir = './data') {
  const off = String(env.GUACAMOLE_GRAVAR ?? '').trim() === '0';
  const d = Number(env.GUACAMOLE_GRAVACOES_DIAS || 7);
  const days = Number.isInteger(d) && d >= 1 && d <= 30 ? d : 7;
  return { enabled: !off, dir: path.join(dataDir, 'gravacoes'), days };
}

export function createRecordings({ db, cfg, now = () => Date.now(), log = console }) {
  if (cfg.enabled) {
    // a pasta é criada pelo painel (usuário 1000 no contêiner, o mesmo do guacd), para o guacd conseguir gravar nela
    try { fs.mkdirSync(cfg.dir, { recursive: true, mode: 0o770 }); } catch (e) { log.error(`Gravações: não deu para criar ${cfg.dir}: ${e.message}`); }
  }
  const fileOf = (name) => path.join(cfg.dir, name);
  const statOf = (name) => { try { return fs.statSync(fileOf(name)); } catch { return null; } };

  /** Nome do arquivo para uma conexão nova (o guacd grava com esse nome). */
  function newName() {
    return `rgc-${String(now()).padStart(13, '0')}-${crypto.randomBytes(6).toString('hex')}`;
  }

  /** Registra a conexão que vai ser gravada. */
  function record({ name, actor, nodeId, nodeName, network, reason }) {
    if (!NAME_RE.test(name)) throw new RecordingError('Nome de gravação inválido.');
    const r = db.prepare(`INSERT INTO screen_recordings (name, actor, node_id, node_name, network, reason, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(name, String(actor || ''), String(nodeId || ''), String(nodeName || ''), String(network || ''), String(reason || ''), sqlTime(now()));
    return Number(r.lastInsertRowid);
  }

  const dto = (r) => {
    const st = r.deleted_at ? null : statOf(r.name);
    return {
      id: r.id, actor: r.actor, nodeId: r.node_id, name: r.node_name, network: r.network, reason: r.reason, startedAt: isoTime(r.started_at),
      // o guacd escreve até a conexão terminar: a última escrita é o fim aproximado
      endedAt: st ? st.mtime.toISOString() : null, bytes: st ? st.size : 0, available: !!st && st.size > 0,
      deletedAt: r.deleted_at ? isoTime(r.deleted_at) : null,
    };
  };

  function list({ limit = 200 } = {}) {
    const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
    return db.prepare('SELECT * FROM screen_recordings ORDER BY id DESC LIMIT ?').all(n).map(dto);
  }

  /** Caminho do arquivo de uma gravação que ainda existe (para o painel entregar ao administrador). */
  function file(id) {
    const r = db.prepare('SELECT * FROM screen_recordings WHERE id = ?').get(Number(id));
    if (!r) throw new RecordingError('Gravação não encontrada.', 404);
    const st = r.deleted_at ? null : statOf(r.name);
    if (!st || !st.size) throw new RecordingError(r.deleted_at ? 'Esta gravação já foi apagada (passou do prazo).' : 'O arquivo desta gravação não existe (a sessão não chegou a abrir, ou a pasta de gravações não está ligada no guacd).', 404);
    return { path: fileOf(r.name), row: dto(r) };
  }

  /** Apaga as gravações que passaram do prazo (e arquivos com o nosso formato de nome que ficaram sem registro). Roda de hora em hora. */
  function sweep() {
    const t = now();
    const limit = t - cfg.days * 86400e3;
    let removed = 0;
    for (const r of db.prepare('SELECT id, name FROM screen_recordings WHERE deleted_at IS NULL AND started_at < ?').all(sqlTime(limit))) {
      const st = statOf(r.name);
      // conexão longa: conta a partir da última escrita, para não apagar uma gravação que ainda está sendo feita
      if (st && st.mtimeMs >= limit) continue;
      try { fs.rmSync(fileOf(r.name), { force: true }); } catch (e) { log.error(`Gravações: ${e.message}`); continue; }
      db.prepare('UPDATE screen_recordings SET deleted_at = ? WHERE id = ?').run(sqlTime(t), r.id);
      removed += 1;
    }
    let names = [];
    try { names = fs.readdirSync(cfg.dir); } catch { names = []; }
    const known = new Set(db.prepare('SELECT name FROM screen_recordings WHERE deleted_at IS NULL').all().map((r) => r.name));
    for (const name of names) {
      if (!NAME_RE.test(name) || known.has(name)) continue;
      const st = statOf(name);
      if (st && st.isFile() && st.mtimeMs < limit) { try { fs.rmSync(fileOf(name), { force: true }); removed += 1; } catch { /* tenta na próxima */ } }
    }
    db.prepare('DELETE FROM screen_recordings WHERE started_at < ?').run(sqlTime(t - KEEP_ROWS_DAYS * 86400e3));
    return removed;
  }

  return { enabled: cfg.enabled, days: cfg.days, newName, record, list, file, sweep };
}
