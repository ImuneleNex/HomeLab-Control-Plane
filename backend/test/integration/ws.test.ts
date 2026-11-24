import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { createTestApp, registerUser, type TestApp, type TestUser } from '../helpers/testApp.js';

describe('websocket hub auth (P1.7)', () => {
  let t: TestApp;
  let user: TestUser;

  beforeAll(async () => {
    t = await createTestApp();
    user = await registerUser(t.app, 'wsuser');
  });

  afterAll(async () => {
    await t.close();
  });

  it('authenticates via the first auth message', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const connected = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for ws.connected')), 5000);
      ws.on('message', (data) => {
        clearTimeout(timer);
        resolve(data.toString());
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'auth', token: user.accessToken }));
    const msg = await connected;
    expect((JSON.parse(msg) as { type: string }).type).toBe('ws.connected');
    ws.close();
  });

  it('rejects a connection that never sends a valid auth message', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'ping' }));
    const code = await closed;
    expect(code).toBe(4401);
  });

  it('rejects an invalid token in the auth message', async () => {
    const ws = await t.app.injectWS('/api/ws');
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise((r) => setTimeout(r, 50));
    ws.send(JSON.stringify({ type: 'auth', token: 'not.a.jwt' }));
    const code = await closed;
    expect(code).toBe(4401);
  });
});
