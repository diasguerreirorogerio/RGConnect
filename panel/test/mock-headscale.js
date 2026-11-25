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
    setApprovedRoutes: async (id, routes) => {
      const n = nodes.find((x) => x.id === String(id));
      if (!n) throw new Error('Headscale: node not found');
      n.approvedRoutes = [...new Set(routes)].sort();
      n.subnetRoutes = n.approvedRoutes.filter((r) => (n.availableRoutes || []).includes(r));
      return { ...n };
    },
    createPreAuthKey: async ({ userId, reusable, expiresAt }) => {
      const u = users.find((x) => x.id === String(userId));
      if (!u) throw new Error('Headscale: user not found');
      const k = { id: String(nextId++), key: `hskey-${nextId}`, user: u, reusable, used: false, createdAt: new Date().toISOString(), expiration: expiresAt.toISOString() };
      keys.push(k);
      return k;
    },
    // como o Headscale real: o valor da chave só vem na criação; a lista traz o início mascarado (verificado em teste de integração)
    listPreAuthKeys: async () => keys.map((k) => ({ ...k, key: `${k.key.slice(0, 16)}***` })),
    // como o Headscale real: expirar um id que não existe é aceito em silêncio
    expirePreAuthKey: async (id) => {
      const k = keys.find((x) => x.id === String(id));
      if (k) k.expiration = new Date().toISOString();
      return {};
    },
    getPolicy: async () => state.policy,
    setPolicy: async (p) => {
      // valida como o Headscale: todo usuário citado precisa existir
      const parsed = JSON.parse(p);
      for (const g of parsed.grants) {
        for (const s of [...g.src, ...g.dst]) {
          if (s.includes('/') && !/^[0-9a-f.:]+\/\d+$/.test(s)) throw new Error(`Headscale: invalid prefix ${s}`);
          if (s.endsWith('@') && !users.some((u) => `${u.name}@` === s)) throw new Error(`Headscale: unknown user ${s}`);
        }
      }
      state.policy = p;
    },
    // auxiliar dos testes: simula a máquina anunciando rotas (tailscale set --advertise-routes)
    _advertise(nodeId, routes) {
      const n = nodes.find((x) => x.id === String(nodeId));
      n.availableRoutes = routes;
      n.subnetRoutes = (n.approvedRoutes || []).filter((r) => routes.includes(r));
    },
    // auxiliar dos testes: simula uma máquina usando a chave
    _registerWithKey(key, hostname, online = true) {
      const k = keys.find((x) => x.key === key);
      k.used = true;
      const id = String(nextId++);
      const n = {
        id, name: hostname, givenName: hostname, user: { ...k.user }, online,
        ipAddresses: [`100.64.0.${id}`, `fd7a:115c:a1e0::${id}`], lastSeen: new Date().toISOString(),
        availableRoutes: [], approvedRoutes: [], subnetRoutes: [],
      };
      nodes.push(n);
      return n;
    },
  };
}
