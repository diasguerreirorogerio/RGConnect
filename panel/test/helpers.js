import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { openDb } from '../src/db.js';
import { createMockHeadscale } from './mock-headscale.js';

export async function startServer(envExtra = {}, extraOpts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgc-'));
  const hs = createMockHeadscale();
  const parts = createApp({
    env: {
      HEADSCALE_URL: 'http://mock', HEADSCALE_API_KEY: 'x', LOGIN_SERVER: 'https://hs.x', PUBLIC_URL: 'http://vpn.x',
      ADMIN_USER: 'admin', ADMIN_PASSWORD: 'senha-muito-forte', SESSION_SECRET: 's', ...envExtra,
    },
    db: openDb(dir), hs, dataDir: dir, ...extraOpts,
  });
  const { app, svc } = parts;
  await svc.startupSync();
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const req = async (method, url, body, { admin = true, headers = {} } = {}) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(admin ? { 'X-RGConnect': '1', Cookie: cookie } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  const login = () => req('POST', '/api/auth/login', { username: 'admin', password: 'senha-muito-forte' });
  return { hs, req, base, login, dir, parts, cookie: () => cookie, close: () => server.close() };
}
