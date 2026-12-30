// The app's own API client against the real server: a wrong password and an
// expired session are both 401s, and staff must be told which one they hit.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { initDatabase, closeDatabase, getDb } from '../db';
import { createApp } from '../index';
import { createUser } from '../auth/users';
import { config } from '../config';
import { api, setUnauthorizedHandler } from '../../src/api';

let server: Server;
let dir: string;
let cookie = '';
const onUnauthorized = vi.fn();
const PASSWORD = 'a-real-password-1';

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlj-client-signin-'));
  initDatabase(path.join(dir, 'test.db'));
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const realFetch = globalThis.fetch;
  // Stands in for the browser: same origin, and it keeps the session cookie.
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const res = await realFetch(base + url, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  });
  setUnauthorizedHandler(onUnauthorized);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise((r) => server.close(r));
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  getDb().exec('DELETE FROM users; DELETE FROM login_attempts;');
  cookie = '';
  onUnauthorized.mockClear();
  await createUser({ username: 'staffer', password: PASSWORD, isAdmin: false });
});

describe('sign-in messages', () => {
  it('a wrong password says so, and is not called an expired session', async () => {
    await expect(api.login('staffer', 'wrong')).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/^Incorrect username or password/) });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('the lockout message still comes through as it is', async () => {
    for (let i = 0; i < config.loginMaxAttempts; i++) await api.login('staffer', 'wrong').catch(() => undefined);
    await expect(api.login('staffer', PASSWORD)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/^Too many failed/) });
  });

  it('a session that really expired is called expired and goes back to sign-in', async () => {
    await api.login('staffer', PASSWORD);
    await expect(api.session()).resolves.toMatchObject({ username: 'staffer' });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + config.sessionTtlMs + 1000 });
    try {
      await expect(api.queueStatus()).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/session has expired/) });
    } finally {
      vi.useRealTimers();
    }
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });
});
