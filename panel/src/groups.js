// Grupos de lojas (etiquetas): juntam redes de um mesmo cliente para filtrar o painel, mandar a mesma mensagem para a tela de
// todas as máquinas do grupo e pausar os avisos de todas as lojas do grupo de uma vez.
//
// Uma rede pode estar em vários grupos. Só o administrador cria, muda e apaga grupos (e manda mensagem ou pausa para um grupo, como
// a "mensagem para todas"); técnicos veem os grupos e filtram. Contas cliente não veem grupos (são da organização da equipe).
// A rede de suporte não entra em grupo.

export const GROUP_NAME_MAX = 40;
export const MAX_GROUPS = 100;

export class GroupError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

export function cleanGroupName(raw) {
  const s = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) throw new GroupError('Dê um nome ao grupo.');
  if ([...s].length > GROUP_NAME_MAX) throw new GroupError(`Nome do grupo com no máximo ${GROUP_NAME_MAX} caracteres.`);
  return s;
}

export function createGroups(db) {
  const get = (id) => db.prepare('SELECT * FROM network_groups WHERE id = ?').get(Number(id));
  const mustGet = (id) => { const g = get(id); if (!g) throw new GroupError('Grupo não encontrado.', 404); return g; };
  // redes que ainda existem e não são de suporte (apagar uma rede não apaga a linha do grupo: some aqui)
  const membersOf = (id) => db.prepare(`SELECT n.id, n.name, n.display_name FROM network_group_members m JOIN networks n ON n.id = m.network_id
    WHERE m.group_id = ? AND n.is_support = 0 ORDER BY n.display_name COLLATE NOCASE`).all(Number(id));
  const dto = (g) => {
    const nets = membersOf(g.id);
    return { id: g.id, name: g.name, networks: nets.map((n) => n.id), networkNames: nets.map((n) => n.name) };
  };
  const nameTaken = (name, exceptId = 0) => db.prepare('SELECT 1 FROM network_groups WHERE name = ? COLLATE NOCASE AND id <> ?').get(name, Number(exceptId));

  function validNetworks(ids) {
    if (ids === undefined) return null;
    if (!Array.isArray(ids)) throw new GroupError('Lista de redes inválida.');
    const out = [...new Set(ids.map(Number))];
    for (const id of out) {
      const n = db.prepare('SELECT is_support FROM networks WHERE id = ?').get(id);
      if (!n) throw new GroupError('Rede não encontrada.', 404);
      if (n.is_support) throw new GroupError('A rede de suporte não entra em grupo.');
    }
    return out;
  }

  function setMembers(id, ids) {
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM network_group_members WHERE group_id = ?').run(Number(id));
      const ins = db.prepare('INSERT INTO network_group_members (group_id, network_id) VALUES (?, ?)');
      for (const n of ids) ins.run(Number(id), n);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  return {
    list() {
      return db.prepare('SELECT * FROM network_groups ORDER BY name COLLATE NOCASE').all().map(dto);
    },
    get(id) { return dto(mustGet(id)); },
    create({ name, networks = [] }) {
      const n = cleanGroupName(name);
      if (nameTaken(n)) throw new GroupError('Já existe um grupo com esse nome.', 409);
      if (db.prepare('SELECT COUNT(*) AS c FROM network_groups').get().c >= MAX_GROUPS) throw new GroupError(`No máximo ${MAX_GROUPS} grupos.`);
      const ids = validNetworks(networks) || [];
      const r = db.prepare('INSERT INTO network_groups (name) VALUES (?)').run(n);
      setMembers(r.lastInsertRowid, ids);
      return dto(get(r.lastInsertRowid));
    },
    update(id, { name, networks }) {
      const g = mustGet(id);
      const ids = validNetworks(networks);
      if (name !== undefined) {
        const n = cleanGroupName(name);
        if (nameTaken(n, g.id)) throw new GroupError('Já existe um grupo com esse nome.', 409);
        db.prepare('UPDATE network_groups SET name = ? WHERE id = ?').run(n, g.id);
      }
      if (ids) setMembers(g.id, ids);
      return dto(get(g.id));
    },
    remove(id) {
      const g = mustGet(id);
      db.prepare('DELETE FROM network_group_members WHERE group_id = ?').run(g.id);
      db.prepare('DELETE FROM network_groups WHERE id = ?').run(g.id);
      return { id: g.id, name: g.name };
    },
    /** Redes do grupo: [{ id, name, display_name }]. */
    networks(id) { mustGet(id); return membersOf(id); },
    /** Grupos de cada rede: Map(networkId -> [nome do grupo]). */
    byNetwork() {
      const m = new Map();
      for (const r of db.prepare(`SELECT m.network_id, g.name FROM network_group_members m JOIN network_groups g ON g.id = m.group_id
        ORDER BY g.name COLLATE NOCASE`).all()) {
        if (!m.has(r.network_id)) m.set(r.network_id, []);
        m.get(r.network_id).push(r.name);
      }
      return m;
    },
    /** Uma rede apagada sai dos grupos. */
    forgetNetwork(networkId) { db.prepare('DELETE FROM network_group_members WHERE network_id = ?').run(Number(networkId)); },
  };
}
