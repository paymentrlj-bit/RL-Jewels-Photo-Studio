// Website catalogue: three product photos, then one worn by a model.
//
// Each step opens only when a person has approved the one before it. The rules
// live in db/catalogueMedia.ts and are applied here on every request, so the
// buttons on the screen are a convenience and never the safeguard.

import express from 'express';
import sharp from 'sharp';
import { requireAuth, requireManager, type AuthenticatedRequest } from '../auth/session';
import { config, isGeminiConfigured } from '../config';
import { listProducts } from '../db/products';
import {
  approveMedia, catalogueState, createMedia, dismissMedia, getMedia, labelReference, setAngle3Choice, setModelChoice, updateMedia, whyNot,
  CATALOGUE_STATUSES, MAX_TRIES_PER_SLOT,
  type CatalogueState, type SlotState,
} from '../db/catalogueMedia';
import { ANGLE_SLOTS, MEDIA_SLOTS, isMediaSlot, type MediaSlot } from '../catalog/catalogueViews';
import { cleanNote, isFixCode } from '../catalog/fixes';
import { parseDataUrl, saveImage } from '../storage/images';
import { enqueueJob, getJob } from '../queue/jobs';
import { getBlockingIssue } from '../queue/systemStatus';
import { expectedCostUsd } from '../queue/catalogueMediaWorker';
import { isMaintenanceOn } from '../maintenance';
import { logEvent, actorFrom } from '../logging';

export const catalogueMediaRouter = express.Router();
catalogueMediaRouter.use(requireAuth);

const OFF = 'Website catalogue pictures are not switched on yet.';

function presentSlot(slot: SlotState) {
  const m = slot.media;
  return {
    slot: slot.slot, label: slot.label, status: slot.status, ahead: slot.ahead, tries: slot.tries,
    canGoBack: slot.canGoBack, outdated: slot.outdated,
    id: m?.id ?? null, photoId: m?.photoId ?? null, error: m?.error ?? '', check: m?.check ?? null,
    isTest: m?.isTest ?? false, stage: slot.status === 'working' ? getJob(m!.jobId)?.stage ?? '' : '',
  };
}

/** What the screen was showing. Sent back with a request, so nobody pays for something other than what they saw. */
function seen(state: CatalogueState): string {
  return `${state.version}:${state.model.who}`;
}

function present(state: CatalogueState) {
  const { product } = state;
  const usd = expectedCostUsd();
  const issue = getBlockingIssue();
  return {
    mode: config.catalogueMedia,
    aiReady: config.catalogueMedia === 'test' || isGeminiConfigured(),
    // Pictures that are waiting will not move while either of these is true.
    held: isMaintenanceOn() ? 'Maintenance is on, so nothing new is being made.'
      : issue && config.catalogueMedia === 'live' && issue.code !== 'escalation_model_missing' ? 'The AI account has no credit left, so nothing new is being made.' : '',
    piece: {
      id: product.id, cpc: product.cpc, itemType: product.itemType, purity: product.purity, status: product.status,
      size: [product.measuredSize, product.size].find((v) => /\d/.test(v)) ?? '', weight: product.netWeightGrams || product.grossWeightGrams,
    },
    version: seen(state),
    model: state.model,
    originalPhotoId: state.original?.id ?? null,
    references: state.references.map((r) => ({ photoId: r.photo.id, view: r.view })),
    thirdView: { code: state.views.angle3.code, label: state.views.angle3.label, askFor: state.views.angle3.askFor ?? '' },
    closeUp: { code: state.closeUp.code, label: state.closeUp.label },
    usingCloseUp: state.usingCloseUp,
    missing: state.missing,
    anglesApproved: state.anglesApproved,
    modelApproved: state.modelApproved,
    maxTries: MAX_TRIES_PER_SLOT,
    costInr: usd === null ? null : Math.round(usd * config.usdToInrRate * 10) / 10,
    slots: Object.fromEntries(MEDIA_SLOTS.map((s) => [s, presentSlot(state.slots[s])])),
  };
}

function load(req: express.Request, res: express.Response): CatalogueState | null {
  const state = catalogueState(req.params.id);
  if (!state) res.status(404).json({ error: 'Product not found.' });
  return state;
}

function send(res: express.Response, productId: string, status = 200): void {
  res.status(status).json({ catalogue: present(catalogueState(productId)!) });
}

catalogueMediaRouter.get('/catalogue/pieces', (req, res) => {
  const search = String(req.query.search ?? '').trim();
  const products = listProducts({ statuses: CATALOGUE_STATUSES, search: search || undefined, limit: 60 });
  res.json({
    mode: config.catalogueMedia,
    pieces: products.map((p) => {
      const s = catalogueState(p.id)!;
      const all = Object.values(s.slots);
      return {
        id: p.id, cpc: p.cpc, itemType: p.itemType, photoId: s.original?.id ?? null,
        approvedPhotos: s.missing.length ? 0 : ANGLE_SLOTS.filter((a) => s.slots[a].status === 'approved').length,
        modelApproved: s.modelApproved,
        toReview: all.filter((x) => x.status === 'ready').length,
        busy: all.some((x) => x.status === 'waiting' || x.status === 'working'),
        needs: s.missing[0]?.message ?? '',
      };
    }),
  });
});

catalogueMediaRouter.get('/products/:id/catalogue', (req, res) => {
  const state = load(req, res);
  if (state) res.json({ catalogue: present(state) });
});

// ---------------------------------------------------------------------------
// Before the first picture
// ---------------------------------------------------------------------------

// A photo of the side the main photo hides. Unlike /products/:id/angle this
// does not run the paid studio photo again: that one is already approved.
catalogueMediaRouter.post('/products/:id/catalogue/reference', async (req: AuthenticatedRequest, res) => {
  const state = load(req, res);
  if (!state) return;
  if (!state.original) {
    res.status(409).json({ error: 'This piece has no main photo.' });
    return;
  }
  const view = String(req.body?.view ?? '');
  const known = [...Object.values(state.views), state.closeUp].some((v) => v.code === view);
  if (!known) {
    res.status(400).json({ error: 'Choose which side the photo shows.' });
    return;
  }

  const existing = String(req.body?.photoId ?? '');
  if (existing) {
    if (!state.references.some((r) => r.photo.id === existing)) {
      res.status(404).json({ error: 'That photo is not one of this piece.' });
      return;
    }
    labelReference(existing, state.product.id, view);
    logEvent('catalogue.reference_labelled', { productId: state.product.id, photoId: existing, view }, actorFrom(req.user));
    send(res, state.product.id);
    return;
  }

  const data = req.body?.imageBase64;
  if (!data || typeof data !== 'string') {
    res.status(400).json({ error: 'imageBase64 is required.' });
    return;
  }
  const { mimeType, base64 } = parseDataUrl(data);
  const buffer = Buffer.from(base64, 'base64');
  try {
    if (!mimeType.startsWith('image/')) throw new Error('not an image');
    await sharp(buffer).metadata();
  } catch {
    res.status(400).json({ error: 'That file is not a photo.' });
    return;
  }
  const photo = saveImage({ productId: state.product.id, kind: 'angle', data: buffer, mimeType });
  labelReference(photo.id, state.product.id, view);
  logEvent('catalogue.reference_added', { productId: state.product.id, photoId: photo.id, view }, actorFrom(req.user));
  send(res, state.product.id, 201);
});

catalogueMediaRouter.post('/products/:id/catalogue/third-view', requireManager, (req: AuthenticatedRequest, res) => {
  const state = load(req, res);
  if (!state) return;
  if (typeof req.body?.closeUp !== 'boolean') {
    res.status(400).json({ error: 'Choose the side photo or the close-up.' });
    return;
  }
  // '' = the plan's own third view.
  setAngle3Choice(state.product.id, req.body.closeUp ? state.closeUp.code : '');
  logEvent('catalogue.third_view', { productId: state.product.id, closeUp: req.body.closeUp }, actorFrom(req.user));
  send(res, state.product.id);
});

catalogueMediaRouter.post('/products/:id/catalogue/model', requireManager, (req: AuthenticatedRequest, res) => {
  const state = load(req, res);
  if (!state) return;
  const who = req.body?.who;
  if (who !== 'female' && who !== 'male') {
    res.status(400).json({ error: 'Choose a female or a male model.' });
    return;
  }
  setModelChoice(state.product.id, who);
  logEvent('catalogue.model_chosen', { productId: state.product.id, who, before: state.model.who }, actorFrom(req.user));
  send(res, state.product.id);
});

// ---------------------------------------------------------------------------
// Making, approving, going back
// ---------------------------------------------------------------------------

catalogueMediaRouter.post('/products/:id/catalogue/make', requireManager, (req: AuthenticatedRequest, res) => {
  const state = load(req, res);
  if (!state) return;
  const slots: unknown[] = Array.isArray(req.body?.slots) ? [...new Set(req.body.slots as unknown[])] : [];
  if (slots.length === 0 || !slots.every(isMediaSlot)) {
    res.status(400).json({ error: 'Choose what to make.' });
    return;
  }
  const refuse = (status: number, error: string, code?: string) => { res.status(status).json({ error, ...(code ? { code } : {}) }); };

  if (config.catalogueMedia === 'off') return refuse(409, OFF, 'CATALOGUE_OFF');
  // Someone else may have changed the piece since this screen was drawn.
  if (req.body?.version !== seen(state)) return refuse(409, 'The photos or details of this piece changed. Look at it again first.', 'CHANGED');
  if (config.catalogueMedia === 'live') {
    if (!isGeminiConfigured()) return refuse(503, 'The AI key is not set on the server. Nothing was sent.');
    const issue = getBlockingIssue();
    if (issue && issue.code !== 'escalation_model_missing') return refuse(409, 'The AI account has no credit left. Nothing was sent.', 'NO_CREDIT');
  }
  for (const slot of slots as MediaSlot[]) {
    const blocked = whyNot(state, slot);
    if (blocked) return refuse(409, blocked, 'LOCKED');
    const current = state.slots[slot];
    if (current.status === 'waiting' || current.status === 'working') return refuse(409, `${current.label} is already being made.`, 'BUSY');
    if (current.tries >= MAX_TRIES_PER_SLOT && !req.user!.isAdmin) {
      return refuse(403, `${current.label} was already made ${current.tries} times. Ask an admin before spending more.`, 'OUT_OF_TRIES');
    }
  }

  const fixCodes = Array.isArray(req.body?.issues) ? (req.body.issues as unknown[]).map(String).filter(isFixCode) : [];
  const fixNote = cleanNote(req.body?.note);
  for (const slot of slots as MediaSlot[]) {
    const dependsOn = slot === 'model' ? ANGLE_SLOTS.map((s) => state.slots[s].media!.id).join(',') : '';
    const media = createMedia({
      productId: state.product.id, slot, view: state.slots[slot].view, refVersion: state.version, dependsOn,
      fixCodes, fixNote, isTest: config.catalogueMedia === 'test', createdBy: req.user!.id,
    });
    // Behind the shoot photos on purpose: a customer's piece on the counter comes first.
    const job = enqueueJob({ productId: state.product.id, type: 'catalogue_media', payload: { mediaId: media.id }, priority: -5, maxAttempts: 2 });
    updateMedia(media.id, { jobId: job.id });
    logEvent('catalogue.media_requested', { productId: state.product.id, mediaId: media.id, slot, fixCodes, fixNote, test: media.isTest }, actorFrom(req.user));
  }
  send(res, state.product.id, 202);
});

/** The slot whose current picture this is, or null when it has been replaced or is out of date. */
function currentSlot(state: CatalogueState, mediaId: string): SlotState | null {
  return Object.values(state.slots).find((s) => s.media?.id === mediaId) ?? null;
}

catalogueMediaRouter.post('/catalogue/media/:mediaId/approve', requireManager, (req: AuthenticatedRequest, res) => {
  const media = getMedia(req.params.mediaId);
  const state = media && catalogueState(media.productId);
  if (!media || !state) {
    res.status(404).json({ error: 'Picture not found.' });
    return;
  }
  const slot = currentSlot(state, media.id);
  if (!slot || state.missing.length) {
    res.status(409).json({ error: state.missing[0]?.message ?? 'This picture is out of date: the photos, details or an earlier approval changed.', code: 'OUTDATED' });
    return;
  }
  if (slot.status !== 'ready') {
    res.status(409).json({ error: slot.status === 'approved' ? 'Already approved.' : 'There is no finished picture to approve yet.' });
    return;
  }
  // A warning can be overruled, but only by someone who has seen it.
  if (slot.media!.check?.status !== 'passed' && req.body?.compared !== true) {
    res.status(409).json({ error: 'Compare it with the real photo first, then confirm.', code: 'COMPARE_FIRST', problems: slot.media!.check?.problems ?? [] });
    return;
  }
  approveMedia(media.id, req.user!.id);
  logEvent('catalogue.media_approved', { productId: media.productId, mediaId: media.id, slot: media.slot, check: media.check?.status, test: media.isTest }, actorFrom(req.user));
  send(res, media.productId);
});

// Drops a failed or unwanted new picture so that the one before it counts again.
catalogueMediaRouter.post('/catalogue/media/:mediaId/go-back', requireManager, (req: AuthenticatedRequest, res) => {
  const media = getMedia(req.params.mediaId);
  const state = media && catalogueState(media.productId);
  if (!media || !state) {
    res.status(404).json({ error: 'Picture not found.' });
    return;
  }
  if (!currentSlot(state, media.id)?.canGoBack) {
    res.status(409).json({ error: 'There is no earlier picture to go back to.' });
    return;
  }
  dismissMedia(media.id, req.user!.id);
  logEvent('catalogue.media_dismissed', { productId: media.productId, mediaId: media.id, slot: media.slot }, actorFrom(req.user));
  send(res, media.productId);
});
