// Headscale falso, em memória, com a mesma interface de src/headscale.js.
export function createMockHeadscale() {
  let nextId = 1;
  const users = [];
  const nodes = [];
  const keys = [];
  const state = { policy: '', users, nodes, keys };

  return {
    state,
    health: async () => ({}),
    listUsers: async () => users.map((u) => ({ ...u })),
    createUser: async (name, displayName) => {
      if (users.some((u) => u.name === name)) throw new Error('Headscale: user exists');
      const u = { id: String(nextId++), name, displayName };
      users.push(u);
      return u;
    },
    deleteUser: async (id) => {
      const i = users.findIndex((u) => u.id === String(id));
      if (i >= 0) users.splice(i, 1);
    },
    listNodes: async (user) => nodes.filter((n) => !user || n.user.name === user).map((n) => ({ ...n })),
    deleteNode: async (id) => {
      const i = nodes.findIndex((n) => n.id === String(id));
      if (i < 0) throw new Error('Headscale: node not found');
      nodes.splice(i, 1);
    },
    renameNode: async (id, newName) => {
      const n = nodes.find((x) => x.id === String(id));
      n.givenName = newName;
      return { ...n };
    },
    expireNode: async () => ({}),
    createPreAuthKey: async ({ userId, reusable, expiresAt }) => {
      const u = users.find((x) => x.id === String(userId));
      if (!u) throw new Error('Headscale: user not found');
      const k = { id: String(nextId++), key: `hskey-${nextId}`, user: u, reusable, used: false, expiration: expiresAt.toISOString() };
      keys.push(k);
      return k;
    },
    listPreAuthKeys: async () => keys.map((k) => ({ ...k })),
    expirePreAuthKey: async () => ({}),
    getPolicy: async () => state.policy,
    setPolicy: async (p) => {
      // valida como o Headscale: todo usuário citado precisa existir
      const parsed = JSON.parse(p);
      for (const g of parsed.grants) {
        for (const s of [...g.src, ...g.dst]) {
          if (s.endsWith('@') && !users.some((u) => `${u.name}@` === s)) throw new Error(`Headscale: unknown user ${s}`);
        }
      }
      state.policy = p;
    },
    // auxiliar dos testes: simula uma máquina usando a chave
    _registerWithKey(key, hostname, online = true) {
      const k = keys.find((x) => x.key === key);
      k.used = true;
      const id = String(nextId++);
      const n = {
        id, name: hostname, givenName: hostname, user: { ...k.user }, online,
        ipAddresses: [`100.64.0.${id}`, `fd7a:115c:a1e0::${id}`], lastSeen: new Date().toISOString(),
      };
      nodes.push(n);
      return n;
    },
  };
}
