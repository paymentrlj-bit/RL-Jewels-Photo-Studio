// Independent end-to-end check of the catalogue flow in free TEST mode.
// Copied into a throwaway copy's server/__tests__ and run there: no keys, empty database.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import sharp from 'sharp';
import type express from 'express';
import { initDatabase, closeDatabase } from '../db';
import { createApp } from '../index';
import { config } from '../config';
import { createUser } from '../auth/users';
import { createProduct, setProductStatus } from '../db/products';
import { saveImage } from '../storage/images';
import { startWorkers, stopWorkers } from '../queue/worker';

let app: express.Express;
let dir: string;
let cookie: string;
let staff: string;
let picture: Buffer;
let owner: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlj-catalogue-check-'));
  Object.assign(config,{catalogueMedia:'test',geminiApiKey:undefined,dataDir:dir});
  initDatabase(path.join(dir, 'test.db'));
  app = createApp();
  picture = await sharp({ create: { width: 600, height: 600, channels: 3, background: '#d4a55a' } }).jpeg().toBuffer();
  const signIn = async (username: string, role: 'manager' | 'photographer') => {
    owner = (await createUser({ username, password: 'a-real-password-1', isAdmin: false, role })).id;
    return (await request(app).post('/api/login').send({ username, password: 'a-real-password-1' })).headers['set-cookie'][0];
  };
  cookie = await signIn('manager', 'manager');
  staff = await signIn('photo', 'photographer');
  startWorkers();
});

afterAll(async () => {
  await stopWorkers();
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

const get = async (id: string) => (await request(app).get(`/api/products/${id}/catalogue`).set('Cookie', cookie)).body.catalogue;
const make = (id: string, slots: string[], version: string, who = cookie, extra = {}) =>
  request(app).post(`/api/products/${id}/catalogue/make`).set('Cookie', who).send({ slots, version, ...extra });
const approve = (mediaId: string) =>
  request(app).post(`/api/catalogue/media/${mediaId}/approve`).set('Cookie', cookie).send({ compared: true });

async function settled(id: string, slots: string[], want = 'ready') {
  for (let i = 0; i < 100; i++) {
    const c = await get(id);
    if (slots.every((s) => c.slots[s].status === want)) return c;
    await new Promise((r) => setTimeout(r, 200));
  }
  const c = await get(id);
  throw new Error('not settled: ' + JSON.stringify(slots.map((s) => [s, c.slots[s].status, c.slots[s].error])) + ' held=' + c.held);
}

describe('catalogue flow, end to end', () => {
  it('runs without keys, in test mode', () => {
    expect(config.catalogueMedia).toBe('test');
    expect(config.geminiApiKey).toBeUndefined();
  });

  const pieces: [string, string, string[]][] = [
    ['Ring', "women's", []],
    ['Ring', "men's", []],
    ['Ring', "women's", ['gents']],
    ['Necklace', "women's", []],
    ['Earrings', '', []],
    ['Bangle', "women's", []],
    ['Chain', "men's", []],
  ];
  for (const [itemType, gender, tags] of pieces) {
    it(`${itemType} / ${gender || 'no gender'} / ${tags.join() || 'no tag'}: three angles, approvals, complete`, async () => {
      const p = createProduct({ createdBy: owner, itemType, gender, tags, purity: '22kt', size: '14', cpc: `CHK-${itemType}-${gender}-${tags.join()}` } as never);
      setProductStatus(p.id, 'approved');
      saveImage({ productId: p.id, kind: 'original', data: picture, mimeType: 'image/jpeg' });
      let c = await get(p.id);
      if (c.missing.some((m: { code: string }) => m.code === 'reference')) {
        expect((await make(p.id, ['angle1'], c.version)).status).toBe(409);
        const added = await request(app).post(`/api/products/${p.id}/catalogue/reference`).set('Cookie', cookie)
          .send({ view: c.thirdView.code, imageBase64: `data:image/jpeg;base64,${picture.toString('base64')}` });
        expect(added.status).toBe(201);
        c = await get(p.id);
      }
      expect(c.missing).toEqual([]);
      const angles = ['angle1', 'angle2', 'angle3'];
      expect(Object.keys(c.slots)).toEqual(angles);
      expect(new Set(angles.map((s) => c.slots[s].label)).size).toBe(3);
      expect((await make(p.id, angles, c.version, staff)).status).toBe(403);
      expect((await make(p.id, ['model'], c.version)).status).toBe(400);
      expect((await make(p.id, ['extra'], c.version)).status).toBe(400);
      expect((await make(p.id, ['video'], c.version)).status).toBe(400);
      expect((await make(p.id, angles, c.version)).status).toBe(409);
      expect((await make(p.id, ['angle1'], c.version)).status).toBe(202);
      c=await settled(p.id,['angle1']);
      expect((await make(p.id, angles.slice(1), c.version)).status).toBe(409);
      expect((await approve(c.slots.angle1.id)).status).toBe(200);
      c=await get(p.id);
      expect((await make(p.id, angles.slice(1), c.version)).status).toBe(202);
      c = await settled(p.id, angles.slice(1));
      for (const s of angles.slice(1, 2)) {
        expect((await approve(c.slots[s].id)).status).toBe(200);
        expect((await get(p.id)).complete).toBe(false);
      }
      expect((await approve(c.slots.angle3.id)).status).toBe(200);
      c = await get(p.id);
      expect(c.complete).toBe(true);
      expect(angles.map((s) => [c.slots[s].status, c.slots[s].isTest])).toEqual(Array(3).fill(['approved', true]));

      // Remaking an approved angle clears complete; going back restores it.
      expect((await make(p.id, ['angle1'], c.version)).status).toBe(202);
      c = await settled(p.id, ['angle1']);
      expect(c.complete).toBe(false);
      expect((await request(app).post(`/api/catalogue/media/${c.slots.angle1.id}/go-back`).set('Cookie', cookie)).status).toBe(200);
      c = await get(p.id);
      expect([c.slots.angle1.status, c.complete]).toEqual(['approved', true]);
    }, 60000);
  }
});
