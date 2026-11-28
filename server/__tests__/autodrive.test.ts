// An approved piece goes to Google Drive by itself, after its catalogue copy
// has had its chance to be written.
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import type express from 'express';
import { initDatabase, closeDatabase, getDb } from '../db';
import { createApp } from '../index';
import { createUser } from '../auth/users';
import { config } from '../config';
import { enqueueJob, getJob } from '../queue/jobs';
import { runDriveExportJob } from '../queue/driveExportWorker';

let app: express.Express;
let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlj-autodrive-test-'));
  initDatabase(path.join(dir, 'test.db'));
  app = createApp();
});
afterAll(() => {
  config.drive.clientId = undefined;
  config.drive.clientSecret = undefined;
  config.drive.refreshToken = undefined;
  config.drive.rootFolderId = undefined;
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  getDb().exec('DELETE FROM product_vectors; DELETE FROM fix_requests; DELETE FROM jobs; DELETE FROM photos; DELETE FROM products; DELETE FROM batches; DELETE FROM users; DELETE FROM login_attempts; DELETE FROM events;');
});

async function manager() {
  await createUser({ username: 'boss', password: 'a-real-password-1', isAdmin: false, role: 'manager' });
  return (await request(app).post('/api/login').send({ username: 'boss', password: 'a-real-password-1' })).headers['set-cookie']![0];
}
async function awaitingReview(cookie: string) {
  const id = (await request(app).post('/api/products').set('Cookie', cookie).send({ itemType: 'Ring' })).body.product.id as string;
  getDb().prepare("UPDATE products SET status = 'awaiting_review', description = 'A ring.' WHERE id = ?").run(id);
  return id;
}
const exportJobs = (id: string) => getDb().prepare("SELECT status FROM jobs WHERE product_id = ? AND type = 'drive_export'").all(id) as { status: string }[];

describe('automatic Drive upload on approval', () => {
  it('does nothing when Drive is not set up', async () => {
    const cookie = await manager();
    const id = await awaitingReview(cookie);
    await request(app).post(`/api/products/${id}/approve`).set('Cookie', cookie).send({});
    expect(exportJobs(id)).toHaveLength(0);
  });

  it('queues one upload when a piece is approved and Drive is set up', async () => {
    config.drive.clientId = 'id'; config.drive.clientSecret = 'secret'; config.drive.refreshToken = 'token'; config.drive.rootFolderId = 'root';
    const cookie = await manager();
    const id = await awaitingReview(cookie);
    expect((await request(app).post(`/api/products/${id}/approve`).set('Cookie', cookie).send({})).status).toBe(200);
    expect(exportJobs(id)).toEqual([{ status: 'queued' }]);
  });

  it('waits while the catalogue copy is still being written, without using an attempt', async () => {
    config.drive.clientId = 'id'; config.drive.clientSecret = 'secret'; config.drive.refreshToken = 'token'; config.drive.rootFolderId = 'root';
    const cookie = await manager();
    const id = await awaitingReview(cookie);
    enqueueJob({ productId: id, type: 'copy' });
    const exportJob = enqueueJob({ productId: id, type: 'drive_export', payload: { mapping: 'generic' } });
    getDb().prepare("UPDATE jobs SET status = 'running', attempts = 1 WHERE id = ?").run(exportJob.id);
    await runDriveExportJob(getJob(exportJob.id)!, 'w1');
    const after = getDb().prepare('SELECT status, attempts, available_at FROM jobs WHERE id = ?').get(exportJob.id) as { status: string; attempts: number; available_at: string };
    expect(after.status).toBe('queued');
    expect(after.attempts).toBe(0);
    expect(Date.parse(after.available_at)).toBeGreaterThan(Date.now());
  });
});
