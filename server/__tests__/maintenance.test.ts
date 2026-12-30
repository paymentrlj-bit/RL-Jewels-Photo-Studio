import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import type express from 'express';
import { initDatabase, closeDatabase, getDb } from '../db';
import { createApp } from '../index';
import { createUser } from '../auth/users';
import { setSetting } from '../settings';
import { getMaintenance, setMaintenance } from '../maintenance';
import { enqueueJob, getJob, queueDepth } from '../queue/jobs';
import { startWorkers, stopWorkers } from '../queue/worker';
import { getBlockingIssue } from '../queue/systemStatus';

let app: express.Express;
let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlj-maintenance-test-'));
  initDatabase(path.join(dir, 'test.db'));
  app = createApp();
});

afterAll(async () => {
  await stopWorkers();
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  getDb().exec("DELETE FROM jobs; DELETE FROM photos; DELETE FROM products; DELETE FROM batches; DELETE FROM users; DELETE FROM login_attempts; DELETE FROM settings;");
});

const PASSWORD = 'a-real-password-1';
async function signIn(username: string, isAdmin: boolean, role?: 'manager' | 'photographer'): Promise<string> {
  await createUser({ username, password: PASSWORD, isAdmin, ...(role ? { role } : {}) });
  const res = await request(app).post('/api/login').send({ username, password: PASSWORD });
  return res.headers['set-cookie'][0];
}

// Every kind of staff operation, called directly rather than through the app.
const STAFF_ROUTES: ['get' | 'post' | 'patch' | 'delete', string][] = [
  ['get', '/api/products'],
  ['get', '/api/queue/status'],
  ['get', '/api/photos/anything'],
  ['get', '/api/batches/current'],
  ['get', '/api/cpc-lookup?cpc=1'],
  ['get', '/api/export/mappings'],
  ['get', '/api/export/drive-status'],
  ['post', '/api/shoot'],
  ['post', '/api/products'],
  ['post', '/api/products/x/photo'],
  ['post', '/api/products/x/approve'],
  ['post', '/api/products/x/requeue'],
  ['patch', '/api/products/x'],
  ['delete', '/api/products/x'],
];

describe('maintenance mode', () => {
  it('is off by default and says so on the public health check', async () => {
    expect((await request(app).get('/api/health')).body.maintenance).toBe(false);
  });

  it('shuts out a session that was already open, on every staff route, and lets it back in afterwards', async () => {
    const photographer = await signIn('photo', false, 'photographer');
    const manager = await signIn('manager', false, 'manager');
    expect((await request(app).get('/api/products').set('Cookie', photographer)).status).toBe(200);

    setMaintenance(true, 'boss');
    expect((await request(app).get('/api/health')).body.maintenance).toBe(true);
    for (const cookie of [photographer, manager]) {
      for (const [method, url] of STAFF_ROUTES) {
        const res = await request(app)[method](url).set('Cookie', cookie);
        expect(`${method} ${url} ${res.status} ${res.body.code}`).toBe(`${method} ${url} 503 MAINTENANCE`);
      }
    }

    setMaintenance(false, 'boss');
    expect((await request(app).get('/api/products').set('Cookie', photographer)).status).toBe(200);
    expect((await request(app).get('/api/health')).body.maintenance).toBe(false);
  });

  it('only an admin can switch it, and an admin can sign in during maintenance to end it', async () => {
    const staff = await signIn('manager', false, 'manager');
    expect((await request(app).put('/api/admin/maintenance').send({ on: true })).status).toBe(401);
    expect((await request(app).put('/api/admin/maintenance').set('Cookie', staff).send({ on: true })).status).toBe(403);
    expect(getMaintenance().on).toBe(false);

    setMaintenance(true, 'boss');
    expect((await request(app).put('/api/admin/maintenance').set('Cookie', staff).send({ on: false })).status).toBe(503);
    expect(getMaintenance().on).toBe(true);

    const admin = await signIn('boss', true);
    expect((await request(app).get('/api/products').set('Cookie', admin)).status).toBe(200);
    expect((await request(app).put('/api/admin/maintenance').set('Cookie', admin).send({ on: 'no' })).status).toBe(400);
    const off = await request(app).put('/api/admin/maintenance').set('Cookie', admin).send({ on: false });
    expect(off.status).toBe(200);
    expect(off.body.on).toBe(false);
  });

  it('keeps signing in, signing out and the anonymous 401 working', async () => {
    const staff = await signIn('photo', false, 'photographer');
    setMaintenance(true, 'boss');
    expect((await request(app).get('/api/session').set('Cookie', staff)).status).toBe(200);
    expect((await request(app).post('/api/logout').set('Cookie', staff)).status).toBe(200);
    expect((await request(app).get('/api/products')).status).toBe(401);
  });

  it('survives a restart, keeps its start time, and never locks the shop out over a damaged value', () => {
    const first = setMaintenance(true, 'boss');
    closeDatabase();
    initDatabase(path.join(dir, 'test.db'));
    expect(getMaintenance()).toEqual(first);
    expect(setMaintenance(true, 'someone-else')).toEqual(first);
    setSetting('maintenance_mode', '{broken');
    expect(getMaintenance().on).toBe(false);
  });

  it('holds the queue without touching a waiting job, then carries on by itself', async () => {
    const db = getDb();
    const now = new Date().toISOString();
    const admin = await signIn('boss', true);
    const batch = (await request(app).get('/api/batches/current').set('Cookie', admin)).body.batch;
    db.prepare("INSERT INTO products (id, batch_id, status, created_by, created_at, updated_at) VALUES ('p1', ?, 'queued', (SELECT id FROM users), ?, ?)").run(batch.id, now, now);
    setMaintenance(true, 'boss');
    const job = enqueueJob({ productId: 'p1', type: 'enhance' });
    startWorkers();
    await new Promise((r) => setTimeout(r, 2500));
    expect(getJob(job.id)).toEqual(job);
    expect(queueDepth()).toMatchObject({ queued: 1, running: 0 });
    // A person's switch, not an out-of-credit alarm.
    expect(getBlockingIssue()).toBeNull();

    // With no Gemini key here the job is picked up and stops at the key check:
    // proof it was dispatched, with no call to any paid service.
    setMaintenance(false, 'boss');
    await expect.poll(() => getJob(job.id)?.status, { timeout: 5000 }).not.toBe('queued');
  }, 20_000);
});
