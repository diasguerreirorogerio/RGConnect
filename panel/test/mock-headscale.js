// Headscale falso, em memória, com a mesma interface de src/headscale.js.
export function createMockHeadscale() {
  let nextId = 1;
  const users = [];
  const nodes = [];
  const keys = [];
  const state = { policy: '', users, nodes, keys, authRequests: new Map() };

  return {
    state,
    health: async () => ({}),
    version: async () => ({ version: 'v0.0.0-simulado' }),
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
    // como o Headscale: a chave da máquina vence agora e ela cai (o registro continua)
    expireNode: async (id) => {
      const n = nodes.find((x) => x.id === String(id));
      if (!n) throw new Error('Headscale: node not found');
      n.expiry = new Date().toISOString();
      n.online = false;
      return { node: { ...n } };
    },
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
    // Registro pelo navegador (celular): imita as respostas do Headscale 0.29.7 real (conferidas contra ele).
    authRegister: async (user, authId) => {
      const fail = (m) => { const e = new Error(`Headscale: ${m}`); e.status = 500; throw e; };
      if (!/^hskey-authreq-/.test(String(authId))) fail('auth ID has invalid prefix: expected prefix "hskey-authreq-"');
      const u = users.find((x) => x.name === user);
      if (!u) fail('looking up user: user not found');
      const pend = state.authRequests.get(authId);
      if (!pend) fail('node not found in registration cache');
      state.authRequests.delete(authId);
      const id = String(nextId++);
      const n = {
        id, name: pend.hostname, givenName: pend.hostname, user: { ...u }, online: true,
        ipAddresses: [`100.64.0.${id}`, `fd7a:115c:a1e0::${id}`], lastSeen: new Date().toISOString(),
        availableRoutes: [], approvedRoutes: [], subnetRoutes: [],
      };
      nodes.push(n);
      return { ...n };
    },
    // auxiliar dos testes: o celular abriu a página do Headscale e ficou com este código
    _addAuthRequest(authId, hostname = 'celular') { state.authRequests.set(authId, { hostname }); },
    // auxiliar dos testes: simula uma máquina usando a chave
    _registerWithKey(key, hostname, online = true) {
      const k = keys.find((x) => x.key === key);
      k.used = true;
      const id = String(nextId++);
      const n = {
        id, name: hostname, givenName: hostname, user: { ...k.user }, online,
        ipAddresses: [`100.64.0.${id}`, `fd7a:115c:a1e0::${id}`], lastSeen: new Date().toISOString(),
        createdAt: new Date().toISOString(), expiry: '0001-01-01T00:00:00Z',
        // o Headscale informa a chave que a máquina usou para entrar (sem o valor)
        preAuthKey: { id: k.id, reusable: k.reusable, used: true },
        availableRoutes: [], approvedRoutes: [], subnetRoutes: [],
      };
      nodes.push(n);
      return n;
    },
  };
}
