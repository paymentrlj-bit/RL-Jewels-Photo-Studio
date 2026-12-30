// The website catalogue: what may be made, when, from what, and who wears it.
// No test here reaches a paid service: test mode draws its own pictures, and
// the "live" tests replace every AI call.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import sharp from 'sharp';
import type express from 'express';

const ai = vi.hoisted(() => ({ enhanceImage: vi.fn(), callJson: vi.fn(), analyzeDetail: vi.fn() }));
vi.mock('../ai/operations', async (orig) => ({ ...(await orig<typeof import('../ai/operations')>()), enhanceImage: ai.enhanceImage }));
vi.mock('../ai/inventory', async (orig) => ({ ...(await orig<typeof import('../ai/inventory')>()), callJson: ai.callJson, analyzeDetail: ai.analyzeDetail }));

import { config as realConfig, catalogueMode } from '../config';
import { initDatabase, closeDatabase, getDb } from '../db';
import { createApp } from '../index';
import { createUser } from '../auth/users';
import { createProduct, getProduct, setProductStatus, updateProduct } from '../db/products';
import { getMedia, listMedia, MAX_TRIES_PER_SLOT } from '../db/catalogueMedia';
import { claimNextJob, getJob, failJob } from '../queue/jobs';
import { runCatalogueMediaJob, CHANGED_MESSAGE } from '../queue/catalogueMediaWorker';
import { reportBlockingIssue, clearBlockingIssue } from '../queue/systemStatus';
import { getPhoto, readImageBuffer, saveImage } from '../storage/images';
import { setMaintenance } from '../maintenance';
import { buildAnglePrompt, buildModelPrompt, buildCheckPrompt, knownMistakes, readCheck, CATALOGUE_CHECKS } from '../ai/cataloguePrompts';
import { cataloguePlanFor, modelFor, MEDIA_SLOTS } from '../catalog/catalogueViews';
import { CATEGORY_TYPES, PRODUCT_FAMILIES } from '../catalog/taxonomy';

const config = realConfig as unknown as Record<string, unknown>;
const before = { ...config };
const PASSWORD = 'a-real-password-1';
const ANGLES = ['angle1', 'angle2', 'angle3'];
let app: express.Express;
let dir: string;
let picture: Buffer;
let manager: string;
let admin: string;
let photographer: string;
let ownerId: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rlj-catalogue-test-'));
  config.imageDir = path.join(dir, 'images');
  initDatabase(path.join(dir, 'test.db'));
  app = createApp();
  picture = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#c9973b' } }).jpeg().toBuffer();
  const signIn = async (username: string, isAdmin: boolean, role?: 'manager' | 'photographer') => {
    await createUser({ username, password: PASSWORD, isAdmin, ...(role ? { role } : {}) });
    return (await request(app).post('/api/login').send({ username, password: PASSWORD })).headers['set-cookie'][0] as string;
  };
  admin = await signIn('boss', true);
  manager = await signIn('manager', false, 'manager');
  photographer = await signIn('photo', false, 'photographer');
  ownerId = (getDb().prepare("SELECT id FROM users WHERE username = 'boss'").get() as { id: string }).id;
});

afterAll(() => {
  closeDatabase();
  Object.assign(config, before);
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  getDb().exec('DELETE FROM jobs; DELETE FROM photos; DELETE FROM products;');
  setMaintenance(false, 'boss');
  clearBlockingIssue();
  Object.assign(config, { catalogueMedia: 'test', geminiApiKey: '', detailInventory: false });
  vi.clearAllMocks();
});

function piece(over: { itemType?: string; size?: string; gender?: string; tags?: string[]; status?: 'approved' | 'awaiting_review'; side?: boolean } = {}): string {
  const p = createProduct({ createdBy: ownerId, cpc: 'CPC-1', itemType: over.itemType ?? 'Ladies Ring', size: over.size ?? '14', purity: '22kt', ...(over.gender === undefined ? {} : { gender: over.gender }), tags: over.tags ?? [] } as never);
  saveImage({ productId: p.id, kind: 'original', data: picture, mimeType: 'image/jpeg' });
  if (over.side !== false) {
    const photo = saveImage({ productId: p.id, kind: 'angle', data: picture, mimeType: 'image/jpeg' });
    getDb().prepare("INSERT INTO catalogue_references (photo_id, product_id, view, created_at) VALUES (?, ?, ?, 'x')").run(photo.id, p.id, cataloguePlanFor(p.itemType).views[2].code);
  }
  setProductStatus(p.id, over.status ?? 'approved');
  return p.id;
}

const look = async (id: string) => (await request(app).get(`/api/products/${id}/catalogue`).set('Cookie', manager)).body.catalogue;
const post = (url: string, body: object = {}, cookie = manager) => request(app).post(`/api${url}`).set('Cookie', cookie).send(body);
const make = async (id: string, slots: string[], extra: object = {}, cookie = manager) =>
  post(`/products/${id}/catalogue/make`, { slots, version: (await look(id)).version, ...extra }, cookie);
const approve = (mediaId: string, compared = true, cookie = manager) => post(`/catalogue/media/${mediaId}/approve`, { compared }, cookie);
async function drain(): Promise<void> {
  for (let job = claimNextJob('t'); job; job = claimNextJob('t')) await runCatalogueMediaJob(job, 't');
}
async function threeApproved(id: string): Promise<void> {
  expect((await make(id, ANGLES)).status).toBe(202);
  await drain();
  const c = await look(id);
  for (const s of ANGLES) expect((await approve(c.slots[s].id)).status).toBe(200);
}
async function complete(id: string): Promise<void> {
  await threeApproved(id);
  expect((await make(id, ['model'])).status).toBe(202);
  await drain();
  expect((await approve((await look(id)).slots.model.id)).status).toBe(200);
}

describe('the steps', () => {
  it('runs from three photos to one approved model photo, and ends there', async () => {
    const id = piece();
    expect((await look(id)).slots.model.status).toBe('locked');
    await complete(id);
    const c = await look(id);
    expect(c).toMatchObject({ anglesApproved: true, modelApproved: true });
    expect(new Set([...ANGLES, 'model'].map((s) => c.slots[s].photoId)).size).toBe(4);
    expect(Object.keys(c.slots)).toEqual(['angle1', 'angle2', 'angle3', 'extra', 'model']);
    const list = (await request(app).get('/api/catalogue/pieces').set('Cookie', manager)).body.pieces;
    expect(list[0]).toMatchObject({ approvedPhotos: 3, modelApproved: true, busy: false });
  });

  it('has no video step at all', async () => {
    expect(MEDIA_SLOTS).not.toContain('video');
    const id = piece();
    await complete(id);
    expect((await make(id, ['video'])).status).toBe(400);
    expect(listMedia(id)).toHaveLength(4);
  });

  it('keeps the model photo shut until all three are approved, one by one', async () => {
    const id = piece();
    await make(id, ANGLES);
    await drain();
    const c = await look(id);
    expect((await make(id, ['model'])).body.code).toBe('LOCKED');
    await approve(c.slots.angle1.id);
    await approve(c.slots.angle2.id);
    expect((await make(id, ['model'])).body.code).toBe('LOCKED');
    await approve(c.slots.angle3.id);
    expect((await make(id, ['model'])).status).toBe(202);
  });

  it('needs Review, a real size and a real photo of the hidden side first', async () => {
    for (const [over, code] of [[{ status: 'awaiting_review' }, 'review'], [{ size: 'DEFAULT' }, 'size'], [{ side: false }, 'reference']] as const) {
      const id = piece(over);
      expect((await look(id)).missing.map((m: { code: string }) => m.code)).toEqual([code]);
      expect((await make(id, ['angle1'])).body.code).toBe('LOCKED');
      expect(listMedia(id)).toHaveLength(0);
    }
  });

  it('accepts a labelled photo or the close-up for the third view', async () => {
    const a = piece({ side: false });
    const added = await post(`/products/${a}/catalogue/reference`, { view: 'ring_profile', imageBase64: `data:image/jpeg;base64,${picture.toString('base64')}` }, photographer);
    expect(added.status).toBe(201);
    expect(added.body.catalogue.missing).toEqual([]);
    expect((await post(`/products/${a}/catalogue/reference`, { view: 'nonsense', imageBase64: 'x' })).status).toBe(400);
    const b = piece({ side: false });
    const close = await post(`/products/${b}/catalogue/third-view`, { closeUp: true });
    expect(close.body.catalogue).toMatchObject({ missing: [], usingCloseUp: true });
    expect(close.body.catalogue.slots.extra.status).toBe('locked');
  });
});

describe('people', () => {
  it('lets only a manager or admin make, approve or choose the model', async () => {
    const id = piece();
    expect((await make(id, ANGLES, {}, photographer)).status).toBe(403);
    await make(id, ANGLES);
    await drain();
    const media = (await look(id)).slots.angle1.id;
    expect((await approve(media, true, photographer)).status).toBe(403);
    expect((await post(`/products/${id}/catalogue/model`, { who: 'male' }, photographer)).status).toBe(403);
    expect((await request(app).get('/api/catalogue/pieces')).status).toBe(401);
  });

  it('asks to compare before approving a picture the check did not pass', async () => {
    const id = piece();
    await make(id, ['angle1'], { note: 'test flag' });
    await drain();
    const slot = (await look(id)).slots.angle1;
    expect(slot.check.status).toBe('flagged');
    const res = await approve(slot.id, false);
    expect(res.body).toMatchObject({ code: 'COMPARE_FIRST', problems: slot.check.problems });
    expect((await approve(slot.id, true)).status).toBe(200);
    expect((await approve(slot.id, true)).status).toBe(409);
  });

  it('stops spending after the set number of tries, except for an admin', async () => {
    const id = piece();
    for (let i = 0; i < MAX_TRIES_PER_SLOT; i++) { expect((await make(id, ['angle1'])).status).toBe(202); await drain(); }
    expect((await make(id, ['angle1'])).body.code).toBe('OUT_OF_TRIES');
    expect((await make(id, ['angle1'], {}, admin)).status).toBe(202);
  });

  it('refuses a second press and a screen that is out of date', async () => {
    const id = piece();
    const { version } = await look(id);
    expect((await make(id, ['angle1'])).status).toBe(202);
    expect((await make(id, ['angle1'])).body.code).toBe('BUSY');
    updateProduct(id, { size: '16' });
    expect((await make(id, ['angle2'], { version })).body.code).toBe('CHANGED');
    expect((await make(id, [])).status).toBe(400);
  });
});

describe('when something changes', () => {
  it.each([
    ['a new photo', (id: string) => { saveImage({ productId: id, kind: 'angle', data: picture, mimeType: 'image/jpeg' }); }],
    ['the size', (id: string) => { updateProduct(id, { size: '18' }); }],
    ['the purity', (id: string) => { updateProduct(id, { purity: '18kt' }); }],
    ['the tags', (id: string) => { getDb().prepare("UPDATE products SET tags = '[\"meena\"]' WHERE id = ?").run(id); }],
  ])('%s ends every approval', async (_name, change) => {
    const id = piece();
    await complete(id);
    const old = (await look(id)).slots.angle1.id;
    change(id);
    const c = await look(id);
    expect(c).toMatchObject({ anglesApproved: false, modelApproved: false });
    expect(ANGLES.map((s) => c.slots[s].status)).toEqual(['empty', 'empty', 'empty']);
    expect((await approve(old)).body.code).toBe('OUTDATED');
  });

  it('one photo made again ends the model photo but keeps the other two', async () => {
    const id = piece();
    await complete(id);
    await make(id, ['angle2'], { issues: ['stones'] });
    await drain();
    let c = await look(id);
    expect(ANGLES.map((s) => c.slots[s].status)).toEqual(['approved', 'ready', 'approved']);
    expect(c.slots.model.status).toBe('locked');
    await approve(c.slots.angle2.id);
    c = await look(id);
    expect(c.slots.model).toMatchObject({ status: 'empty', outdated: 1 });
  });

  it('going back to the earlier photo brings back what was approved on it', async () => {
    const id = piece();
    await complete(id);
    await make(id, ['angle2'], { note: 'test fail' });
    await drain();
    const failed = (await look(id)).slots.angle2;
    expect(failed).toMatchObject({ status: 'failed', canGoBack: true, photoId: null });
    expect(failed.error).toContain('Nothing was saved');
    expect((await post(`/catalogue/media/${failed.id}/go-back`)).status).toBe(200);
    expect(await look(id)).toMatchObject({ modelApproved: true });
  });

  it('sends nothing when the piece changed while the picture waited', async () => {
    const id = piece();
    await make(id, ['angle1']);
    updateProduct(id, { size: '20' });
    await drain();
    expect(listMedia(id)[0]).toMatchObject({ status: 'failed', error: CHANGED_MESSAGE, photoId: null });
  });

  it('a stopped job shows as failed, never as being made for ever', async () => {
    const id = piece();
    await make(id, ['angle1']);
    failJob(claimNextJob('t')!.id, 'stopped', false);
    expect((await look(id)).slots.angle1.status).toBe('failed');
  });

  it('never moves the piece itself', async () => {
    const id = piece();
    await make(id, ['angle1'], { note: 'test fail' });
    await drain();
    expect(getProduct(id)!.status).toBe('approved');
  });
});

describe('who wears it', () => {
  it.each([
    ['gents field', { itemType: 'Chain', gender: "men's", tags: [] }, 'male', 'gents'],
    ['gents name, empty gender', { itemType: 'GENTS CASTING ANGUTHI', gender: '', tags: [] }, 'male', 'gents'],
    ['gents name, ring saved as women\'s by default', { itemType: 'Gents Ring', gender: "women's", tags: [] }, 'male', 'gents'],
    ['gents tag, ring saved as women\'s by default', { itemType: 'Ring', gender: "women's", tags: ['gents'] }, 'male', 'gents'],
    ["men's in the name", { itemType: "Men's Bracelet", gender: 'unisex', tags: [] }, 'male', 'gents'],
    ['always worn by men', { itemType: 'Janwa', gender: '', tags: [] }, 'male', 'gents'],
    ['ladies field', { itemType: 'Chain', gender: "women's", tags: [] }, 'female', 'ladies'],
    ['ladies name', { itemType: 'Ladies Ring', gender: 'unisex', tags: [] }, 'female', 'ladies'],
    ['ladies by kind, empty gender', { itemType: 'Jhumka', gender: '', tags: [] }, 'female', 'ladies'],
    ['nothing says it', { itemType: 'Pendant', gender: '', tags: [] }, 'female', 'not_marked'],
    ['unisex', { itemType: 'Kada', gender: 'unisex', tags: ['plain'] }, 'female', 'not_marked'],
    ['kids field', { itemType: 'Kada', gender: "kids'", tags: [] }, 'female', 'kids'],
    ['kids name, gents tag', { itemType: 'Baby Boy Kada', gender: "men's", tags: ['gents'] }, 'female', 'kids'],
  ])('%s', (_name, input, who, from) => {
    expect(modelFor(input, '')).toEqual({ who, from });
  });

  it('a gents tag picked while shooting is saved, and decides the model', async () => {
    const res = await post('/products', { itemType: 'Ring', gender: "women's", size: '22', tags: ['gents'], staffNote: 'oval top' });
    expect(res.status).toBe(201);
    const id = res.body.product.id as string;
    expect(getProduct(id)).toMatchObject({ tags: ['gents'], staffNote: 'oval top' });
    expect((await look(id)).model).toEqual({ who: 'male', from: 'gents' });
  });

  it("a manager's choice wins, and changing it puts only the model photo out of date", async () => {
    const id = piece({ itemType: 'Ring', gender: "women's" });
    expect((await look(id)).model).toEqual({ who: 'female', from: 'ladies' });
    await complete(id);
    const female = (await look(id)).slots.model;
    expect(female.label).toBe('Worn by a female model');
    const { version } = await look(id);

    expect((await post(`/products/${id}/catalogue/model`, { who: 'child' })).status).toBe(400);
    const res = await post(`/products/${id}/catalogue/model`, { who: 'male' });
    expect(res.body.catalogue).toMatchObject({ model: { who: 'male', from: 'manager' }, anglesApproved: true, modelApproved: false });
    expect(res.body.catalogue.slots.model).toMatchObject({ status: 'empty', outdated: 1, label: 'Worn by a male model' });
    // Someone still looking at the female version cannot order the other one by accident.
    expect((await make(id, ['model'], { version })).body.code).toBe('CHANGED');
    expect((await approve(female.id)).body.code).toBe('OUTDATED');
    expect((await make(id, ['model'])).status).toBe(202);
  });

  it('a change while the model photo waits means it is not made', async () => {
    const id = piece();
    await threeApproved(id);
    await make(id, ['model']);
    await post(`/products/${id}/catalogue/model`, { who: 'male' });
    await drain();
    expect(listMedia(id)[0]).toMatchObject({ slot: 'model', status: 'failed', error: CHANGED_MESSAGE });
  });

  it('keeps the close-up choice and the model choice apart', async () => {
    const id = piece({ side: false });
    await post(`/products/${id}/catalogue/model`, { who: 'male' });
    expect((await look(id)).usingCloseUp).toBe(false);
    await post(`/products/${id}/catalogue/third-view`, { closeUp: true });
    expect(await look(id)).toMatchObject({ usingCloseUp: true, model: { who: 'male' } });
  });
});

describe('what the AI is told', () => {
  const product = (itemType: string, gender = '') => ({ ...getProduct(piece({ itemType, side: false }))!, gender });
  const sources = [{ label: 'main photo', origin: 'store' as const }];

  it('asks for a modestly dressed adult for every kind of piece, and never a child', () => {
    for (const itemType of CATEGORY_TYPES) {
      for (const who of ['female', 'male'] as const) {
        const text = buildModelPrompt({ product: product(itemType, "kids'"), sources, worn: cataloguePlanFor(itemType).worn, who });
        expect(text).toContain(who === 'male' ? 'an adult Indian man,' : 'an adult Indian woman,');
        expect(text).not.toContain(who === 'male' ? 'Indian woman' : 'Indian man');
        expect(text).toContain('Modestly dressed');
        expect(text).toContain('Never a child');
        expect(text).toContain('TRUE SIZE');
      }
    }
  });

  it('names the mistakes sent back before on Jhumka and Bunch Pote Long', () => {
    const jhumka = buildAnglePrompt({ product: product('Jhumka'), sources, view: cataloguePlanFor('Jhumka').views[0] });
    for (const words of ['JHUMKA BEADS AND TASSELS', 'every hanging tassel', 'JHUMKA ENGRAVING', 'same number of repeats']) expect(jhumka).toContain(words);
    const pote = buildAnglePrompt({ product: product('Bunch Pote Long'), sources, view: cataloguePlanFor('Bunch Pote Long').views[0] });
    for (const words of ['Never clip a strand', 'CHAIN PATTERN', 'Never replace an S hook', 'black beads stay black']) expect(pote).toContain(words);
    expect(knownMistakes('Ladies Ring')).toEqual([]);
  });

  it('gives each kind of piece three different views', () => {
    for (const itemType of [...CATEGORY_TYPES, 'something unknown']) {
      expect(new Set(cataloguePlanFor(itemType).views.map((v) => v.instruction)).size).toBe(3);
    }
    expect(PRODUCT_FAMILIES.length).toBe(7);
  });

  it('flags on one wrong answer, and checks the person only on the model photo', () => {
    const all = Object.fromEntries(Object.keys(CATALOGUE_CHECKS).map((k) => [k, true]));
    expect(readCheck({ checks: all }, 'model').status).toBe('passed');
    expect(readCheck({ checks: { ...all, rightModel: false } }, 'model').status).toBe('flagged');
    expect(readCheck({ checks: { ...all, rightModel: false } }, 'angle').status).toBe('passed');
    expect(readCheck({ checks: { ...all, beadsAndTassels: false } }, 'angle').status).toBe('flagged');
    expect(readCheck({ checks: { ...all, samePiece: null } }, 'angle').status).toBe('flagged');
    expect(readCheck({ checks: { ...all, hookMatches: null } }, 'angle')).toMatchObject({ status: 'passed', unseen: ['hookMatches'] });
    expect(readCheck(null, 'angle').status).toBe('unchecked');
    expect(buildCheckPrompt({ product: product('Ladies Ring'), sources, slot: 'angle', wanted: 'x' })).not.toContain('rightModel');
  });
});

describe('switches', () => {
  it('is off unless set, and test pictures are refused in production', () => {
    expect(catalogueMode(undefined, false)).toBe('off');
    expect(catalogueMode('test', false)).toBe('test');
    expect(catalogueMode('test', true)).toBe('off');
    expect(catalogueMode('live', true)).toBe('live');
  });

  it('makes nothing when off, without a key, without credit or in maintenance', async () => {
    const id = piece();
    config.catalogueMedia = 'off';
    expect((await make(id, ['angle1'])).body.code).toBe('CATALOGUE_OFF');
    config.catalogueMedia = 'live';
    expect((await make(id, ['angle1'])).status).toBe(503);
    config.geminiApiKey = 'fake';
    reportBlockingIssue('billing_cap', 'no credit');
    expect((await make(id, ['angle1'])).body.code).toBe('NO_CREDIT');
    clearBlockingIssue();
    setMaintenance(true, 'boss');
    expect((await post(`/products/${id}/catalogue/make`, { slots: ['angle1'], version: 'x' })).status).toBe(503);
    expect(listMedia(id)).toHaveLength(0);
    expect(ai.enhanceImage).not.toHaveBeenCalled();
  });

  it('a test request never turns into a paid one', async () => {
    const id = piece();
    await make(id, ['angle1']);
    Object.assign(config, { catalogueMedia: 'live', geminiApiKey: 'fake' });
    await drain();
    expect(listMedia(id)[0].status).toBe('failed');
    expect(ai.enhanceImage).not.toHaveBeenCalled();
  });
});

describe('real pictures, with the AI replaced', () => {
  const passed = { checks: Object.fromEntries(Object.keys(CATALOGUE_CHECKS).map((k) => [k, true])) };
  beforeEach(() => {
    Object.assign(config, { catalogueMedia: 'live', geminiApiKey: 'fake' });
    ai.enhanceImage.mockResolvedValue({ imageBase64: picture.toString('base64'), mimeType: 'image/jpeg' });
    ai.callJson.mockResolvedValue(passed);
  });

  it('sends the store photos, frames all three alike, and gives the model step the approved photos', async () => {
    const id = piece({ itemType: 'Gents Ring', gender: "women's" });
    await make(id, ANGLES);
    await drain();
    let c = await look(id);
    for (const s of ANGLES) {
      const meta = await sharp(readImageBuffer(getPhoto(c.slots[s].photoId)!)).metadata();
      expect([meta.width, meta.height]).toEqual([1200, 1200]);
      expect((await approve(c.slots[s].id, false)).status).toBe(200);
    }
    expect(ai.enhanceImage.mock.calls[0][6]).toHaveLength(1);
    await make(id, ['model']);
    await drain();
    const call = ai.enhanceImage.mock.calls.at(-1)!;
    expect(call[4]).toContain('an adult Indian man');
    expect(call[5]).toBe('3:4');
    expect(call[6]).toHaveLength(4);
    expect(JSON.stringify(ai.callJson.mock.calls.at(-1)![2])).toContain('on an adult Indian man who is modestly dressed');
    c = await look(id);
    expect(c.slots.model).toMatchObject({ status: 'ready', isTest: false, check: { status: 'passed' } });
  });

  it('keeps a paid picture when only the check failed, and says so', async () => {
    ai.callJson.mockRejectedValue(new Error('boom'));
    const id = piece();
    await make(id, ['angle1']);
    await drain();
    expect((await look(id)).slots.angle1).toMatchObject({ status: 'ready', check: { status: 'unchecked' } });
  });

  it('says plainly when the AI refuses or gives nothing', async () => {
    const id = piece();
    ai.enhanceImage.mockResolvedValueOnce(null);
    await make(id, ['angle1']);
    await drain();
    ai.enhanceImage.mockRejectedValueOnce(new Error('400 INVALID_ARGUMENT'));
    await make(id, ['angle2']);
    await drain();
    const c = await look(id);
    expect(c.slots.angle1.error).toBe('The AI answered without a picture. Try again.');
    expect(c.slots.angle2.error).toContain('refused');
  });

  it('out of credit holds the picture instead of failing it', async () => {
    ai.enhanceImage.mockRejectedValue(new Error('429 RESOURCE_EXHAUSTED: Your prepayment credits are depleted.'));
    const id = piece();
    await make(id, ['angle1']);
    const job = claimNextJob('t')!;
    await expect(runCatalogueMediaJob(job, 't')).rejects.toThrow();
    const media = listMedia(id)[0];
    expect(getMedia(media.id)!.status).toBe('pending');
    expect(getJob(job.id)!.status).toBe('running');
  });
});
