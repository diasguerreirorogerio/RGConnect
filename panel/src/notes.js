// Anotações da equipe sobre cada máquina: texto livre, curto, visto só por administradores e técnicos.
// Contas cliente não leem nem escrevem (a anotação pode ter informação interna do suporte).

export const NOTE_MAX = 500;

/** Limpa o texto: tira caracteres de controle (menos a quebra de linha), espaços nas pontas e linhas vazias em excesso. */
export function cleanNote(text) {
  if (text === null || text === undefined) return '';
  if (typeof text !== 'string') throw Object.assign(new Error('A anotação precisa ser um texto.'), { status: 400 });
  const t = text
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .split('\n').map((l) => l.replace(/\s+$/, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if ([...t].length > NOTE_MAX) throw Object.assign(new Error(`A anotação pode ter no máximo ${NOTE_MAX} caracteres.`), { status: 400 });
  return t;
}

export function createNotes(db) {
  const toDto = (r) => (r ? { note: r.note, noteBy: r.updated_by, noteAt: r.updated_at.replace(' ', 'T') + 'Z' } : null);
  return {
    get(nodeId) {
      return toDto(db.prepare('SELECT * FROM node_notes WHERE node_id = ?').get(String(nodeId)));
    },
    /** Mapa node_id -> { note, noteBy, noteAt }. */
    all() {
      return new Map(db.prepare('SELECT * FROM node_notes').all().map((r) => [r.node_id, toDto(r)]));
    },
    /** Grava (ou apaga, se vier vazia) a anotação. Devolve a anotação limpa. */
    set(nodeId, text, by) {
      const note = cleanNote(text);
      if (!note) {
        db.prepare('DELETE FROM node_notes WHERE node_id = ?').run(String(nodeId));
        return null;
      }
      db.prepare(`INSERT INTO node_notes (node_id, note, updated_at, updated_by) VALUES (?, ?, datetime('now'), ?)
        ON CONFLICT(node_id) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
        .run(String(nodeId), note, String(by || ''));
      return this.get(nodeId);
    },
    remove(nodeId) {
      db.prepare('DELETE FROM node_notes WHERE node_id = ?').run(String(nodeId));
    },
  };
}
