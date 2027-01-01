// The website catalogue: three product angle photos per piece, no model photo,
// no optional fourth photo, and no video.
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
import { buildAnglePrompt, buildCheckPrompt, knownMistakes, readCheck, CATALOGUE_CHECKS } from '../ai/cataloguePrompts';
import { cataloguePlanFor, catalogueViewsFor, ANGLE_SLOTS, MEDIA_SLOTS } from '../catalog/catalogueViews';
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
  picture = await sharp({ create: { width: 200, height: 200, channels: 3, background: '#c9973b' } }).extend({top:30,bottom:30,left:30,right:30,background:'white'}).jpeg().toBuffer();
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
async function complete(id: string): Promise<void> {
  expect((await make(id, ['angle1'])).status).toBe(202);
  await drain();
  expect((await approve((await look(id)).slots.angle1.id)).status).toBe(200);
  expect((await make(id, ANGLES.slice(1))).status).toBe(202);
  await drain();
  const c = await look(id);
  for (const s of ANGLES.slice(1)) expect((await approve(c.slots[s].id)).status).toBe(200);
}

describe('the steps', () => {
  it('completes a piece once all three product angle photos are approved', async () => {
    const id = piece();
    expect((await look(id)).complete).toBe(false);
    await complete(id);
    const c = await look(id);
    expect(c).toMatchObject({ anglesApproved: true, complete: true });
    expect(new Set(ANGLES.map((s) => c.slots[s].photoId)).size).toBe(3);
    expect(Object.keys(c.slots)).toEqual(['angle1', 'angle2', 'angle3']);
    expect(c.model).toBeUndefined();
    expect(c.modelApproved).toBeUndefined();
    const list = (await request(app).get('/api/catalogue/pieces').set('Cookie', manager)).body.pieces;
    expect(list[0]).toMatchObject({ approvedPhotos: 3, complete: true, busy: false });
    expect(list[0].modelApproved).toBeUndefined();
  });

  it.each(['model', 'extra', 'video'])('refuses unsupported %s slot and keeps only three product photos', async (badSlot) => {
    expect(MEDIA_SLOTS).toEqual(['angle1', 'angle2', 'angle3']);
    expect(MEDIA_SLOTS).not.toContain(badSlot);
    const id = piece();
    await complete(id);
    expect((await make(id, [badSlot])).status).toBe(400);
    expect(listMedia(id)).toHaveLength(3);
  });

  it('has no model route at all', async () => {
    const id = piece();
    const res = await post(`/products/${id}/catalogue/model`, { who: 'male' });
    expect(res.status).toBe(404);
  });

  it('is not complete until all three angle photos are approved one by one', async () => {
    const id = piece();

    expect((await make(id, ['angle2'])).body.code).toBe('LOCKED');
    await make(id, ['angle1']);
    await drain();
    let c = await look(id);
    expect((await make(id, ['angle3'])).body.code).toBe('LOCKED');
    expect(c).toMatchObject({ anglesApproved: false, complete: false });
    await approve(c.slots.angle1.id);
    const first=c.slots.angle1.photoId;
    expect((await make(id, ANGLES.slice(1))).status).toBe(202);
    await drain();
    c=await look(id);
    expect(c.slots.angle1.photoId).toBe(first);
    expect((await look(id)).complete).toBe(false);
    await approve(c.slots.angle2.id);
    expect((await look(id)).complete).toBe(false);
    await approve(c.slots.angle3.id);
    expect(await look(id)).toMatchObject({ anglesApproved: true, complete: true });
  });

  it('queues three views on a single Review approval without a numeric size or side reference', async () => {
    const id = piece({ status: 'awaiting_review', size: 'DEFAULT', side: false });
    expect((await post(`/products/${id}/approve`, {})).status).toBe(200);
    expect(listMedia(id)).toHaveLength(3);
    expect((await post(`/products/${id}/approve`, {})).status).toBe(409);
    expect(listMedia(id)).toHaveLength(3);
    await drain();
    const state = await look(id);
    for (const slot of ANGLES) expect(state.slots[slot].status).toBe('ready');
  });

  it('needs Review, a real size and a real photo of the hidden side first', async () => {
    for (const [over, code] of [[{ status: 'awaiting_review' }, 'review'], [{ side: false }, 'reference']] as const) {
      const id = piece(over);
      expect((await look(id)).missing.map((m: { code: string }) => m.code)).toEqual([code]);
      expect((await make(id, ['angle1'])).body.code).toBe('LOCKED');
      expect(listMedia(id)).toHaveLength(0);
    }
  });

  it('accepts a labelled photo or the close-up substitute for angle3, with only 3 total slots', async () => {
    const a = piece({ side: false });
    const added = await post(`/products/${a}/catalogue/reference`, { view: 'ring_profile', imageBase64: `data:image/jpeg;base64,${picture.toString('base64')}` }, photographer);
    expect(added.status).toBe(201);
    expect(added.body.catalogue.missing).toEqual([]);
    expect((await post(`/products/${a}/catalogue/reference`, { view: 'nonsense', imageBase64: 'x' })).status).toBe(400);

    const b = piece({ side: false });
    const close = await post(`/products/${b}/catalogue/third-view`, { closeUp: true });
    expect(close.body.catalogue).toMatchObject({ missing: [], usingCloseUp: true });
    expect(Object.keys(close.body.catalogue.slots)).toEqual(ANGLE_SLOTS);
    expect(close.body.catalogue.slots.angle3.label).toBe('Close-up of the top');
    await complete(b);
    expect(await look(b)).toMatchObject({ anglesApproved: true, complete: true });
    expect(listMedia(b)).toHaveLength(3);
  });
});

describe('people', () => {
  it('lets only a manager or admin make, approve or switch angle3 to close-up', async () => {
    const id = piece();
    expect((await make(id, ANGLES, {}, photographer)).status).toBe(403);
    expect((await post(`/products/${id}/catalogue/third-view`, { closeUp: true }, photographer)).status).toBe(403);
    await make(id, ['angle1']);
    await drain();
    const media = (await look(id)).slots.angle1.id;
    expect((await approve(media, true, photographer)).status).toBe(403);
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
    expect(c).toMatchObject({ anglesApproved: false, complete: false });
    expect(ANGLES.map((s) => c.slots[s].status)).toEqual(['empty', 'empty', 'empty']);
    expect((await approve(old)).body.code).toBe('OUTDATED');
  });

  it('one photo made again clears complete until re-approved, but keeps the other two', async () => {
    const id = piece();
    await complete(id);
    await make(id, ['angle2'], { issues: ['stones'] });
    await drain();
    let c = await look(id);
    expect(ANGLES.map((s) => c.slots[s].status)).toEqual(['approved', 'ready', 'approved']);
    expect(c).toMatchObject({ anglesApproved: false, complete: false });
    await approve(c.slots.angle2.id);
    c = await look(id);
    expect(c).toMatchObject({ anglesApproved: true, complete: true });
  });

  it('going back to the earlier photo restores complete status', async () => {
    const id = piece();
    await complete(id);
    await make(id, ['angle2'], { note: 'test fail' });
    await drain();
    const failed = (await look(id)).slots.angle2;
    expect(failed).toMatchObject({ status: 'failed', canGoBack: true, photoId: null });
    expect(failed.error).toContain('Nothing was saved');
    expect((await look(id)).complete).toBe(false);
    expect((await post(`/catalogue/media/${failed.id}/go-back`)).status).toBe(200);
    expect(await look(id)).toMatchObject({ anglesApproved: true, complete: true });
  });

  it('switching angle3 to close-up puts only angle3 out of date and keeps angle1 and angle2 approved', async () => {
    const id = piece();
    await complete(id);
    const res = await post(`/products/${id}/catalogue/third-view`, { closeUp: true });
    expect(res.body.catalogue).toMatchObject({ usingCloseUp: true, anglesApproved: false, complete: false });
    expect(ANGLES.map((s) => res.body.catalogue.slots[s].status)).toEqual(['approved', 'approved', 'empty']);
    expect(res.body.catalogue.slots.angle3.outdated).toBe(1);
    await make(id, ['angle3']);
    await drain();
    await approve((await look(id)).slots.angle3.id);
    expect(await look(id)).toMatchObject({ anglesApproved: true, complete: true });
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

  it('saves tags and staff note entered while shooting and passes them into the angle prompt', async () => {
    const res = await post('/products', { itemType: 'Ring', gender: "women's", size: '22', tags: ['gents'], staffNote: 'oval top' });
    expect(res.status).toBe(201);
    const id = res.body.product.id as string;
    const saved = getProduct(id)!;
    expect(saved).toMatchObject({ tags: ['gents'], staffNote: 'oval top' });
    const prompt = buildAnglePrompt({ product: saved, sources: [{ label: 'main photo', origin: 'store' }], view: cataloguePlanFor('Ring').views[0] });
    expect(prompt).toContain('oval top');
  });
});

describe('views per jewellery family', () => {
  it.each([
    ['Ladies Ring', 'ring_face', 'ring_shoulder', 'ring_profile', 'ring_detail'],
    ['Gents Ring', 'ring_face', 'ring_shoulder', 'ring_profile', 'ring_detail'],
    ['Jhumka', 'ear_front', 'ear_quarter', 'ear_back', 'ear_detail'],
    ['Chain', 'neck_full', 'neck_quarter', 'neck_clasp', 'neck_detail'],
    ['Bunch Pote Long', 'mangal_full', 'mangal_quarter', 'mangal_clasp', 'mangal_detail'],
    ['Kada', 'wrist_front', 'wrist_quarter', 'wrist_side', 'wrist_detail'],
    ['Nath', 'nose_front', 'nose_quarter', 'nose_side', 'nose_detail'],
    ['Something Unknown', 'front', 'quarter', 'side', 'detail'],
  ])('%s maps to 3 distinct angles plus close-up substitute for angle3', (itemType, v1, v2, v3, closeCode) => {
    const standard = catalogueViewsFor(itemType, '');
    expect([standard.angle1.code, standard.angle2.code, standard.angle3.code]).toEqual([v1, v2, v3]);
    const swapped = catalogueViewsFor(itemType, closeCode);
    expect([swapped.angle1.code, swapped.angle2.code, swapped.angle3.code]).toEqual([v1, v2, closeCode]);
  });
});

describe('what the AI is told', () => {
  const product = (itemType: string, gender = '') => ({ ...getProduct(piece({ itemType, side: false }))!, gender });
  const sources = [{ label: 'main photo', origin: 'store' as const }];

  it('builds product-only angle prompts with identity lock and white framing, never a model', () => {
    for (const itemType of CATEGORY_TYPES) {
      const plan = cataloguePlanFor(itemType);
      for (const view of [...plan.views, plan.closeUp]) {
        const prompt = buildAnglePrompt({ product: product(itemType), sources, view });
        expect(prompt).toContain(view.instruction);
        expect(prompt).toContain('Product only');
        expect(prompt).toContain('actual metal tone');
        expect(prompt).toContain(view === plan.closeUp || view.code.endsWith('_clasp') ? 'Centre the requested detail' : 'Keep the complete piece');
      }
      const text = buildAnglePrompt({ product: product(itemType), sources, view: plan.views[0] });
      expect(text).toContain('IDENTITY LOCK');
      expect(text).toContain('Pure white background');
      expect(text).not.toContain('Indian man');
      expect(text).not.toContain('Indian woman');
      expect(text).not.toContain('Modestly dressed');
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

  it('flags on one wrong answer and has no model-only checks', () => {
    expect(CATALOGUE_CHECKS).not.toHaveProperty('rightModel');
    expect(CATALOGUE_CHECKS).not.toHaveProperty('trueSize');
    const all = Object.fromEntries(Object.keys(CATALOGUE_CHECKS).map((k) => [k, true]));
    expect(readCheck({ checks: all }).status).toBe('passed');
    expect(readCheck({ checks: { ...all, beadsAndTassels: false } }).status).toBe('flagged');
    expect(readCheck({ checks: { ...all, samePiece: null } }).status).toBe('flagged');
    expect(readCheck({ checks: { ...all, hookMatches: null } })).toMatchObject({ status: 'passed', unseen: ['hookMatches'] });
    expect(readCheck(null).status).toBe('unchecked');
    const checkPrompt = buildCheckPrompt({ product: product('Ladies Ring'), sources, wanted: 'x' });
    expect(checkPrompt).not.toContain('rightModel');
    expect(checkPrompt).not.toContain('trueSize');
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

  it('sends the store photos, frames all three alike, and marks complete after 3 approvals', async () => {
    const id = piece({ itemType: 'Gents Ring', gender: "women's" });
    await make(id, ['angle1']);
    await drain();
    let c = await look(id);
    for (const s of ANGLES) {
      if(s==='angle2'){
        expect(ai.enhanceImage).toHaveBeenCalledTimes(1);
        expect((await make(id, ANGLES.slice(1))).status).toBe(202);
        await drain();
        c=await look(id);
      }
      const meta = await sharp(readImageBuffer(getPhoto(c.slots[s].photoId)!)).metadata();
      expect([meta.width, meta.height]).toEqual([1200, 1200]);
      expect(c.slots[s]).toMatchObject({ status: 'ready', isTest: false, check: { status: 'passed' } });
      expect((await approve(c.slots[s].id, false)).status).toBe(200);
    }
    expect(ai.enhanceImage).toHaveBeenCalledTimes(3);
    expect(ai.enhanceImage.mock.calls[0][6]).toHaveLength(1);
    c = await look(id);
    expect(c).toMatchObject({ anglesApproved: true, complete: true });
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
    expect((await look(id)).slots.angle1.error).toBe('The AI answered without a picture. Try again.');
    await make(id, ['angle1']);
    await drain();
    const c = await look(id);
    expect(c.slots.angle1.error).toContain('refused');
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
