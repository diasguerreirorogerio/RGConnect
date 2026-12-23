// Cliente mínimo da API REST do Headscale 0.29 (grpc-gateway).
// Os ids uint64 chegam como string no JSON.

export class HeadscaleError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export function createHeadscale({ baseUrl, apiKey, fetchImpl = fetch }) {
  async function call(method, path, body) {
    const res = await fetchImpl(baseUrl.replace(/\/$/, '') + path, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { raw: text }; }
    }
    if (!res.ok) {
      const msg = data.message || data.raw || `HTTP ${res.status}`;
      throw new HeadscaleError(`Headscale: ${msg}`, res.status, data);
    }
    return data;
  }

  const enc = encodeURIComponent;

  return {
    health: () => call('GET', '/api/v1/health'),
    // { version: 'v0.29.7', commit, ... }: só para mostrar na tela de saúde do servidor
    version: () => call('GET', '/version'),

    listUsers: async () => (await call('GET', '/api/v1/user')).users || [],
    createUser: async (name, displayName) =>
      (await call('POST', '/api/v1/user', { name, displayName })).user,
    deleteUser: (id) => call('DELETE', `/api/v1/user/${enc(id)}`),

    listNodes: async (user) =>
      (await call('GET', '/api/v1/node' + (user ? `?user=${enc(user)}` : ''))).nodes || [],
    deleteNode: (id) => call('DELETE', `/api/v1/node/${enc(id)}`),
    renameNode: async (id, newName) =>
      (await call('POST', `/api/v1/node/${enc(id)}/rename/${enc(newName)}`)).node,
    expireNode: (id) => call('POST', `/api/v1/node/${enc(id)}/expire`, {}),
    setApprovedRoutes: async (id, routes) =>
      (await call('POST', `/api/v1/node/${enc(id)}/approve_routes`, { routes })).node,

    createPreAuthKey: async ({ userId, reusable = false, ephemeral = false, expiresAt }) =>
      (await call('POST', '/api/v1/preauthkey', {
        user: String(userId),
        reusable,
        ephemeral,
        expiration: expiresAt.toISOString(),
        aclTags: [],
      })).preAuthKey,
    listPreAuthKeys: async () => (await call('GET', '/api/v1/preauthkey')).preAuthKeys || [],
    expirePreAuthKey: (id) => call('POST', '/api/v1/preauthkey/expire', { id: String(id) }),

    // Registra uma máquina que pediu entrada pelo navegador (celular): o código hskey-authreq-... aparece na página do
    // Headscale aberta pelo app. É o mesmo que `headscale auth register --auth-id ... --user ...` (0.28 ou mais novo).
    authRegister: async (user, authId) =>
      (await call('POST', '/api/v1/auth/register', { user: String(user), authId: String(authId) })).node,
    getPolicy: async () => (await call('GET', '/api/v1/policy')).policy || '',
    setPolicy: (policy) => call('PUT', '/api/v1/policy', { policy }),
  };
}
