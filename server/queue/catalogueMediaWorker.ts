import { chooseScreen, screenInstruction, extractScreen } from '../imaging/ringMatte';
import { transparentStudioPng } from '../imaging/transparentStudio';
// Makes one catalogue picture (job type 'catalogue_media').
//
// Two rules shape this file:
//   - Nothing is sent to the AI for photos or details that changed while the
//     job was waiting: the gates are checked again right before paying.
//   - Shoot photos come first. This job never changes the piece's own status.

import sharp from 'sharp';
import { config, isGeminiConfigured } from '../config';
import {
  getGeminiClient, withTransientRetry, isBillingError, isDailyQuotaError, isTransientError, debugDetail,
  COST_PER_CALL_USD, estimateCostUsd, MODEL_ENHANCE_DEFAULT, MODEL_AUDIT_STRONG, AUDIT_TIMEOUT_MS, PIPELINE_BUDGET_MS,
  type TokenUsage,
} from '../ai/client';
import { enhanceImage } from '../ai/operations';
import { analyzeDetail, buildInventoryBlock, callJson, type ReferenceImage } from '../ai/inventory';
import {
  buildAnglePrompt, buildCheckPrompt, readCheck,
  type CatalogueCheck, type CatalogueSource,
} from '../ai/cataloguePrompts';
import { familyFor, aspectRatioFor, describeItemType } from '../catalog/taxonomy';
import { buildDesignMemoryBlock, designMemoryFor } from '../db/fixRequests';
import {
  catalogueState, failMedia, finishMedia, getMedia, knownFacts, updateMedia, whyNot,
  type CatalogueMedia, type CatalogueState,
} from '../db/catalogueMedia';
import { whitenBackground } from '../imaging/background';
import { readImageBuffer, saveImage, type StoredPhoto } from '../storage/images';
import { logEvent } from '../logging';
import { clearBlockingIssue } from './systemStatus';
import { completeJob, failJob, setJobStage, type Job } from './jobs';
import { testPicture, TEST_FAIL_NOTE, TEST_FLAG_NOTE } from './catalogueTestMedia';

/** Extra angles sent along with the main photo. */
const MAX_REFERENCES = 4;

/**
 * What one picture is likely to cost, for the screen to show before the button
 * is pressed: the counting, the picture and the check. Null = nobody has
 * entered the price yet.
 */
export function expectedCostUsd(): number | null {
  if (config.catalogueMedia === 'test') return 0;
  const image = COST_PER_CALL_USD[config.catalogueImageModel || MODEL_ENHANCE_DEFAULT];
  return image === undefined ? null : image + COST_PER_CALL_USD[MODEL_AUDIT_STRONG] * (config.detailInventory ? 2 : 1);
}

export const CHANGED_MESSAGE = 'The photos or details changed before this was made, so nothing was sent and nothing was spent.';
const NOT_CHECKED: CatalogueCheck = { status: 'unchecked', problems: ['The automatic check could not run. Compare it with the real photo yourself.'], unseen: [] };

interface Source extends CatalogueSource {
  photo: StoredPhoto;
}

function sourcesFor(state: CatalogueState): Source[] {
  const names = Object.fromEntries([...Object.values(state.views), state.closeUp].map((v) => [v.code, v.label]));
  // Photos taken on purpose for a side come before unlabelled ones when there are too many.
  const angles = [...state.references].sort((a, b) => Number(Boolean(b.view)) - Number(Boolean(a.view))).slice(0, MAX_REFERENCES);
  return [
    { photo: state.original!, label: 'main photo', origin: 'store' as const },
    ...angles.map((r) => ({ photo: r.photo, label: names[r.view] ? `real photo: ${names[r.view]}` : 'real photo from another side', origin: 'store' as const })),
  ];
}

/** Same margins and size for every photo of a piece, so they line up on the website. */
export async function websiteFrame(input: Buffer, aspect: '1:1' | '3:4'): Promise<{ buffer: Buffer; mimeType: string }> {
  const width = 1200;
  const height = aspect === '3:4' ? 1600 : 1200;
  const box = { width: Math.round(width * 0.86), height: Math.round(height * 0.86), fit: 'inside' as const };
  let piece: Buffer;
  try {
    piece = await sharp(await sharp(input).flatten({ background: '#ffffff' }).trim({ background: '#ffffff', threshold: 12 }).toBuffer()).resize(box).toBuffer();
  } catch {
    // Nothing to trim: keep the whole picture.
    piece = await sharp(input).flatten({ background: '#ffffff' }).resize(box).toBuffer();
  }
  const buffer = await sharp({ create: { width, height, channels: 3, background: '#ffffff' } }).composite([{ input: piece, gravity: 'centre' }]).jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  return { buffer, mimeType: 'image/jpeg' };
}

function done(job: Job, media: CatalogueMedia, buffer: Buffer, mimeType: string, check: CatalogueCheck, costUsd: number | null): void {
  // Asked again after the AI answered: another run may have finished first.
  if (getMedia(media.id)?.status !== 'pending') {
    completeJob(job.id, 'succeeded', { mediaId: media.id, note: 'already finished' });
    return;
  }
  const photo = saveImage({ productId: media.productId, kind: 'catalogue', data: buffer, mimeType });
  finishMedia(media.id, { photoId: photo.id, check, costUsd });
  completeJob(job.id, 'succeeded', { mediaId: media.id, photoId: photo.id });
  logEvent('catalogue.media_made', {
    productId: media.productId, mediaId: media.id, slot: media.slot, view: media.view, check: check.status, test: media.isTest, costUsd,
  });
}

function stop(job: Job, media: CatalogueMedia, message: string, detail = ''): void {
  failMedia(media.id, message);
  failJob(job.id, detail || message, false);
  logEvent('catalogue.media_failed', { productId: media.productId, mediaId: media.id, slot: media.slot, message, detail });
}

export async function runCatalogueMediaJob(job: Job, _workerId: string): Promise<void> {
  const media = getMedia(String(job.payload.mediaId ?? ''));
  if (!media) {
    failJob(job.id, 'This catalogue picture no longer exists.', false);
    return;
  }
  if (media.status !== 'pending') {
    completeJob(job.id, 'succeeded', { mediaId: media.id, note: 'already finished' });
    return;
  }

  const state = catalogueState(media.productId);
  if (!state || !state.slots[media.slot] || state.slots[media.slot].media?.id !== media.id || whyNot(state, media.slot)) {
    stop(job, media, CHANGED_MESSAGE);
    return;
  }
  // The mode may have been switched while this waited: a test request must
  // never turn into a paid one, nor the other way round.
  if (config.catalogueMedia === 'off' || media.isTest !== (config.catalogueMedia === 'test')) {
    stop(job, media, 'Catalogue pictures were switched off before this was made. Nothing was spent.');
    return;
  }
  if (media.isTest) {
    await makeTest(job, media, state);
    return;
  }
  if (!isGeminiConfigured()) {
    stop(job, media, 'The AI key is not set on the server. Nothing was made.');
    return;
  }
  await makePicture(job, media, state);
}

// ---------------------------------------------------------------------------
// Test mode
// ---------------------------------------------------------------------------

async function makeTest(job: Job, media: CatalogueMedia, state: CatalogueState): Promise<void> {
  setJobStage(job.id, 'Making a test picture');
  const note = media.fixNote.toLowerCase();
  if (note.includes(TEST_FAIL_NOTE)) {
    stop(job, media, 'Test failure: the AI gave no picture. Nothing was saved.');
    return;
  }
  const check: CatalogueCheck = note.includes(TEST_FLAG_NOTE)
    ? { status: 'flagged', problems: ['Test warning: the beads, balls or tassels are different'], unseen: [] }
    : { status: 'unchecked', problems: ['This is a test picture. It was not made or checked by the AI.'], unseen: [] };
  const label = `${state.product.cpc || state.product.itemType} - ${state.slots[media.slot].label}`;
  const picture = await testPicture(readImageBuffer(state.references.find((r) => r.view === media.view)?.photo ?? state.original!), { slot: media.slot, label, aspect: aspectRatioFor(state.product.itemType) });
  done(job, media, picture.buffer, picture.mimeType, check, 0);
}

// ---------------------------------------------------------------------------
// Pictures
// ---------------------------------------------------------------------------

async function makePicture(job: Job, media: CatalogueMedia, state: CatalogueState): Promise<void> {
  const { product } = state;
  const ai = getGeminiClient();
  const deadline = Date.now() + PIPELINE_BUDGET_MS;
  const imageModel = config.catalogueImageModel || MODEL_ENHANCE_DEFAULT;
  let costUsd = 0;
  const spend = (model: string) => (usage: TokenUsage | null) => {
    costUsd += (usage ? estimateCostUsd(model, usage) : null) ?? COST_PER_CALL_USD[model] ?? 0;
    updateMedia(media.id, { costUsd });
  };

  const sources = sourcesFor(state);
  const images: ReferenceImage[] = sources.map((s) => ({
    base64: readImageBuffer(s.photo).toString('base64'), mimeType: s.photo.mimeType, label: s.label, kind: 'angle' as const,
  }));

  setJobStage(job.id, 'Counting stones, beads and links');
  let facts = config.detailInventory ? knownFacts(product.id, media.refVersion) : '';
  if (!facts && config.detailInventory) {
    try {
      const item = describeItemType(product.itemType);
      const { analysis } = await analyzeDetail(
        ai,
        { buffer: readImageBuffer(state.original!), base64: images[0].base64, mimeType: images[0].mimeType },
        { itemLine: item.line, itemNotes: item.notes, purity: product.purity || '22kt' },
        { deadline, onAttempt: () => () => undefined, onUsage: (_stage, model) => spend(model) },
        images.slice(1, 1 + state.references.length)
      );
      facts = buildInventoryBlock(analysis.inventory);
      if (facts) updateMedia(media.id, { facts });
    } catch (err) {
      if (isBillingError(err) || isDailyQuotaError(err)) throw err;
      // The count makes the picture better; the picture can still be made and checked without it.
      logEvent('catalogue.count_failed', { mediaId: media.id, detail: debugDetail(err) });
    }
  }

  setJobStage(job.id, 'Making the photo');
  const memory = config.designMemory ? buildDesignMemoryBlock(product.itemType, designMemoryFor(product.itemType, product.id)) : '';
  const view = state.views[media.slot];
  const ringScreen = familyFor(product.itemType) === 'ring' ? await chooseScreen(Buffer.from(images[0].base64, 'base64')) : null;
  const prompt = buildAnglePrompt({ product, sources, extra: facts + memory, fixCodes: media.fixCodes, fixNote: media.fixNote, view }) + (ringScreen ? screenInstruction(ringScreen) : '');
  const aspect = aspectRatioFor(product.itemType);

  let made;
  try {
    made = await withTransientRetry(
      () => enhanceImage(ai, imageModel, images[0].base64, images[0].mimeType, prompt, aspect, images.slice(1), spend(imageModel)),
      2, deadline, () => undefined
    );
  } catch (err) {
    // Out of credit: the worker loop holds the whole queue, says so on every
    // screen, and this starts again by itself. Anything else is for a person.
    if (isBillingError(err) || isDailyQuotaError(err)) throw err;
    stop(job, media, isTransientError(err) ? 'The AI service is busy and did not answer. Try again in a few minutes.' : 'The AI service refused this picture. Try again, or change the reason.', debugDetail(err));
    return;
  }
  if (!made) {
    stop(job, media, 'The AI answered without a picture. Try again.');
    return;
  }
  clearBlockingIssue();

  const generated = Buffer.from(made.imageBase64, 'base64');
  let ringPng: Buffer | undefined;
  let picture: { buffer: Buffer; mimeType: string };
  if (ringScreen) {
    try {
      const isolated = await extractScreen(generated, ringScreen.channel);
      const height = aspect === '3:4' ? 1600 : 1200;
      const piece = await sharp(await sharp(isolated).trim().png().toBuffer()).resize(1032, Math.round(height * 0.86), {fit:'inside'}).png().toBuffer();
      ringPng = await sharp({create:{width:1200,height,channels:4,background:'#00000000'}}).composite([{input:piece,gravity:'centre'}]).png().toBuffer();
      picture = {buffer:await sharp(ringPng).flatten({background:'white'}).png().toBuffer(),mimeType:'image/png'};
    } catch {
      stop(job, media, 'Ring outline or background could not be isolated safely.');
      return;
    }
  } else {
    const white = await whitenBackground(generated, made.mimeType);
    picture = await websiteFrame(white.buffer, aspect);
  }

  setJobStage(job.id, 'Comparing with your photos');
  let check = NOT_CHECKED;
  try {
    const raw = await callJson(
      ai, MODEL_AUDIT_STRONG,
      [
        ...images.map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.base64 } })),
        { inlineData: { mimeType: picture.mimeType, data: picture.buffer.toString('base64') } },
        { text: buildCheckPrompt({ product, sources, wanted: view.instruction, extra: facts }) },
      ],
      AUDIT_TIMEOUT_MS, spend(MODEL_AUDIT_STRONG), {} as never
    );
    check = readCheck(raw);
  } catch (err) {
    // The picture is paid for, so it is kept and marked as not checked.
    logEvent('catalogue.check_failed', { mediaId: media.id, detail: debugDetail(err) });
  }
  let transparent: Buffer;
  try {
    transparent = ringPng ?? await transparentStudioPng(picture.buffer);
  } catch {
    stop(job, media, 'The silhouette could not be separated safely. Check the reference before trying again.');
    return;
  }
  done(job, media, transparent, 'image/png', check, Math.round(costUsd * 10000) / 10000);
}
