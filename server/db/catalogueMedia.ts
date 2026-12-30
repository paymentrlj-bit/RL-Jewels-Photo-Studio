// Website catalogue media: what exists for a piece, what it was made from, and
// which step may run next.
//
// Nothing here is switched "out of date" by hand. Every row remembers the
// fingerprint of the photos and details it was made from (ref_version) and the
// approved rows it was built on (depends_on). Whether it still counts is worked
// out each time it is read, so no edit anywhere else in the app can leave an
// approval standing on photos that have since changed.

import crypto from 'crypto';
import { getDb, newId, nowIso } from './index';
import { getProduct, type Product, type ProductStatus } from './products';
import { getLatestPhoto, listPhotos, type StoredPhoto } from '../storage/images';
import { getJob, jobsAhead } from '../queue/jobs';
import {
  ANGLE_SLOTS, cataloguePlanFor, catalogueViewsFor, modelFor,
  type AngleSlot, type CatalogueView, type MediaSlot, type ModelChoice, type ModelWho,
} from '../catalog/catalogueViews';
import type { CatalogueCheck } from '../ai/cataloguePrompts';

export type MediaStatus = 'pending' | 'ready' | 'approved' | 'failed' | 'dismissed';

export interface CatalogueMedia {
  id: string;
  productId: string;
  slot: MediaSlot;
  view: string;
  refVersion: string;
  dependsOn: string;
  status: MediaStatus;
  photoId: string | null;
  jobId: string;
  fixCodes: string[];
  fixNote: string;
  check: CatalogueCheck | null;
  facts: string;
  error: string;
  isTest: boolean;
  costUsd: number | null;
  createdBy: string;
  createdAt: string;
  finishedAt: string | null;
  reviewedBy: string;
  reviewedAt: string | null;
}

interface Row {
  id: string; product_id: string; slot: string; view: string; ref_version: string; depends_on: string;
  status: string; photo_id: string | null; job_id: string; fix_codes: string; fix_note: string;
  check_result: string; facts: string; error: string; is_test: number; cost_usd: number | null;
  created_by: string; created_at: string;
  finished_at: string | null; reviewed_by: string; reviewed_at: string | null;
}

function parse<T>(raw: string, fallback: T): T {
  try {
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function toMedia(r: Row): CatalogueMedia {
  return {
    id: r.id, productId: r.product_id, slot: r.slot as MediaSlot, view: r.view, refVersion: r.ref_version,
    dependsOn: r.depends_on, status: r.status as MediaStatus, photoId: r.photo_id, jobId: r.job_id,
    fixCodes: parse<string[]>(r.fix_codes, []), fixNote: r.fix_note, check: parse<CatalogueCheck | null>(r.check_result, null),
    facts: r.facts, error: r.error, isTest: r.is_test === 1, costUsd: r.cost_usd,
    createdBy: r.created_by, createdAt: r.created_at, finishedAt: r.finished_at,
    reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at,
  };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export function getMedia(id: string): CatalogueMedia | null {
  const row = getDb().prepare('SELECT * FROM catalogue_media WHERE id = ?').get(id) as Row | undefined;
  return row ? toMedia(row) : null;
}

export function listMedia(productId: string): CatalogueMedia[] {
  settleLostJobs(productId);
  const rows = getDb().prepare('SELECT * FROM catalogue_media WHERE product_id = ? ORDER BY created_at DESC, rowid DESC').all(productId) as Row[];
  return rows.map(toMedia);
}

export function createMedia(input: {
  productId: string; slot: MediaSlot; view: string; refVersion: string; dependsOn: string;
  fixCodes: string[]; fixNote: string; isTest: boolean; createdBy: string;
}): CatalogueMedia {
  const id = newId('cat');
  getDb()
    .prepare(
      `INSERT INTO catalogue_media (id, product_id, slot, view, ref_version, depends_on, fix_codes, fix_note, is_test, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(id, input.productId, input.slot, input.view, input.refVersion, input.dependsOn, JSON.stringify(input.fixCodes), input.fixNote, input.isTest ? 1 : 0, input.createdBy, nowIso());
  return getMedia(id)!;
}

const COLUMNS = {
  jobId: 'job_id', facts: 'facts', costUsd: 'cost_usd',
} as const;

export function updateMedia(id: string, fields: Partial<Record<keyof typeof COLUMNS, string | number | null>>): void {
  for (const [key, value] of Object.entries(fields)) {
    getDb().prepare(`UPDATE catalogue_media SET ${COLUMNS[key as keyof typeof COLUMNS]} = ? WHERE id = ?`).run(value, id);
  }
}

/** Both finishers only touch a row still waiting, so a late duplicate run can never replace a result. */
export function finishMedia(id: string, result: { photoId: string; check: CatalogueCheck; costUsd: number | null }): boolean {
  return getDb()
    .prepare(`UPDATE catalogue_media SET status = 'ready', photo_id = ?, check_result = ?, cost_usd = ?, error = '', finished_at = ? WHERE id = ? AND status = 'pending'`)
    .run(result.photoId, JSON.stringify(result.check), result.costUsd, nowIso(), id).changes > 0;
}

export function failMedia(id: string, error: string): boolean {
  return getDb()
    .prepare(`UPDATE catalogue_media SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'pending'`)
    .run(error.slice(0, 400), nowIso(), id).changes > 0;
}

export function approveMedia(id: string, by: string): boolean {
  return getDb()
    .prepare(`UPDATE catalogue_media SET status = 'approved', reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'ready'`)
    .run(by, nowIso(), id).changes > 0;
}

export function dismissMedia(id: string, by: string): boolean {
  return getDb()
    .prepare(`UPDATE catalogue_media SET status = 'dismissed', reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status IN ('failed', 'ready')`)
    .run(by, nowIso(), id).changes > 0;
}

/** Counted detail from an earlier picture of the same photos, so it is paid for once. */
export function knownFacts(productId: string, refVersion: string): string {
  const row = getDb()
    .prepare(`SELECT facts FROM catalogue_media WHERE product_id = ? AND ref_version = ? AND facts != '' ORDER BY created_at DESC LIMIT 1`)
    .get(productId, refVersion) as { facts: string } | undefined;
  return row?.facts ?? '';
}

// A job can end without its handler getting a say: the server restarted with no
// attempts left, or the watchdog stopped it. The picture must not say "being
// made" for ever.
function settleLostJobs(productId: string): void {
  const rows = getDb()
    .prepare(
      `SELECT m.id AS id, j.last_error AS error FROM catalogue_media m LEFT JOIN jobs j ON j.id = m.job_id
        WHERE m.product_id = ? AND m.status = 'pending' AND m.job_id != '' AND (j.id IS NULL OR j.status IN ('failed', 'needs_reshoot'))`
    )
    .all(productId) as { id: string; error: string | null }[];
  for (const row of rows) failMedia(row.id, row.error || 'This was stopped before it finished. Nothing was saved.');
}

// ---------------------------------------------------------------------------
// References and the version they make
// ---------------------------------------------------------------------------

/** The store's own photos of the current shoot: the main one first, then every extra angle. */
export function referencePhotos(productId: string): { original: StoredPhoto | null; angles: StoredPhoto[] } {
  const original = getLatestPhoto(productId, 'original');
  if (!original) return { original: null, angles: [] };
  return { original, angles: listPhotos(productId).filter((p) => p.kind === 'angle' && p.createdAt >= original.createdAt) };
}

export function labelReference(photoId: string, productId: string, view: string): void {
  getDb()
    .prepare(
      `INSERT INTO catalogue_references (photo_id, product_id, view, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(photo_id) DO UPDATE SET view = excluded.view, created_at = excluded.created_at`
    )
    .run(photoId, productId, view, nowIso());
}

export function referenceLabels(productId: string): Record<string, string> {
  const rows = getDb().prepare('SELECT photo_id, view FROM catalogue_references WHERE product_id = ?').all(productId) as { photo_id: string; view: string }[];
  return Object.fromEntries(rows.map((r) => [r.photo_id, r.view]));
}

export function setAngle3Choice(productId: string, view: string): void {
  getDb()
    .prepare('INSERT INTO catalogue_choices (product_id, angle3_view) VALUES (?, ?) ON CONFLICT(product_id) DO UPDATE SET angle3_view = excluded.angle3_view')
    .run(productId, view);
}

export function setModelChoice(productId: string, who: ModelWho): void {
  getDb()
    .prepare('INSERT INTO catalogue_choices (product_id, model) VALUES (?, ?) ON CONFLICT(product_id) DO UPDATE SET model = excluded.model')
    .run(productId, who);
}

function choicesFor(productId: string): { angle3: string; model: string } {
  const row = getDb().prepare('SELECT angle3_view AS angle3, model FROM catalogue_choices WHERE product_id = ?').get(productId) as { angle3: string; model: string } | undefined;
  return row ?? { angle3: '', model: '' };
}

/** Changes whenever a source photo or a fact about the piece changes. */
export function referenceVersion(product: Product): string {
  const { original, angles } = referencePhotos(product.id);
  // Which side a photo shows is told to the AI, so naming it is a change too.
  const labels = referenceLabels(product.id);
  const parts = [
    original?.id ?? '', ...angles.map((a) => `${a.id}:${labels[a.id] ?? ''}`).sort(), '|',
    product.cpc, product.itemType, product.purity, product.gender, product.size, product.measuredSize,
    product.grossWeightGrams, product.otherWeightGrams, product.netWeightGrams, [...product.tags].sort().join(','), product.staffNote,
  ];
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);
}

/** A size to draw to: off the cutting mat, a length in inches, or a ring or bangle size. */
export function hasRealSize(product: Product): boolean {
  return /\d/.test(product.measuredSize) || /\d/.test(product.size);
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Only a piece that has already passed Review gets catalogue pictures. */
export const CATALOGUE_STATUSES: ProductStatus[] = ['approved', 'exported'];

/** Pictures per slot for one set of photos. An admin may go past it. */
export const MAX_TRIES_PER_SLOT = 4;

export interface SlotState {
  slot: MediaSlot;
  label: string;
  view: string;
  /** 'locked' = an earlier step is not finished. 'empty' = can be made now. */
  status: 'locked' | 'empty' | 'waiting' | 'working' | 'ready' | 'approved' | 'failed';
  media: CatalogueMedia | null;
  /** Jobs that will run before this one. */
  ahead: number;
  tries: number;
  /** An earlier picture that would count again if this one is dropped. */
  canGoBack: boolean;
  /** Pictures made from photos, details or approvals that have since changed. */
  outdated: number;
}

export interface CatalogueState {
  product: Product;
  version: string;
  views: Record<AngleSlot, CatalogueView>;
  closeUp: CatalogueView;
  usingCloseUp: boolean;
  /** Who wears it in the model photo. */
  model: ModelChoice;
  original: StoredPhoto | null;
  references: { photo: StoredPhoto; view: string }[];
  /** What is missing before the first picture may be made, in plain words. */
  missing: { code: 'review' | 'photo' | 'size' | 'reference'; message: string }[];
  slots: Record<MediaSlot, SlotState>;
  anglesApproved: boolean;
  modelApproved: boolean;
}

export function catalogueState(productId: string): CatalogueState | null {
  const product = getProduct(productId);
  if (!product) return null;

  const choices = choicesFor(productId);
  const plan = cataloguePlanFor(product.itemType);
  const views = catalogueViewsFor(product.itemType, choices.angle3);
  const wearer = modelFor(product, choices.model);
  const version = referenceVersion(product);
  const { original, angles } = referencePhotos(productId);
  const labels = referenceLabels(productId);
  const references = angles.map((photo) => ({ photo, view: labels[photo.id] ?? '' }));
  const rows = listMedia(productId);

  const missing: CatalogueState['missing'] = [];
  if (!original) missing.push({ code: 'photo', message: 'This piece has no main photo.' });
  if (!CATALOGUE_STATUSES.includes(product.status)) missing.push({ code: 'review', message: 'Approve this piece in Review first.' });
  if (!hasRealSize(product)) missing.push({ code: 'size', message: 'Enter the real size, so it is never shown too big or too small.' });
  const third = views.angle3;
  if (third.askFor && !references.some((r) => r.view === third.code)) missing.push({ code: 'reference', message: third.askFor });

  const slot = (name: MediaSlot, label: string, view: string, dependsOn: string | null): SlotState => {
    const mine = rows.filter((r) => r.slot === name);
    const live = dependsOn === null ? [] : mine.filter((r) => r.refVersion === version && r.view === view && r.dependsOn === dependsOn && r.status !== 'dismissed');
    const media = live[0] ?? null;
    const job = media?.status === 'pending' ? getJob(media.jobId) : null;
    const status: SlotState['status'] = dependsOn === null ? 'locked'
      : !media ? 'empty'
      : media.status === 'pending' ? (job?.status === 'running' ? 'working' : 'waiting')
      : (media.status as 'ready' | 'approved' | 'failed');
    return {
      slot: name, label, view, status, media,
      ahead: status === 'waiting' && job ? jobsAhead(job.id) : 0,
      // Tries are per set of source photos, whatever they depended on.
      tries: mine.filter((r) => r.refVersion === version && r.view === view && r.photoId).length,
      canGoBack: Boolean(media && (media.status === 'failed' || media.status === 'ready') && live.slice(1).some((r) => r.photoId)),
      outdated: mine.filter((r) => r.photoId && r.status !== 'dismissed' && !live.includes(r)).length,
    };
  };

  const angle = (name: AngleSlot) => slot(name, views[name].label, views[name].code, '');
  const angleSlots = { angle1: angle('angle1'), angle2: angle('angle2'), angle3: angle('angle3') };
  const usingCloseUp = third.code === plan.closeUp.code;
  const extra = slot('extra', plan.closeUp.label, plan.closeUp.code, usingCloseUp ? null : '');
  const ready = missing.length === 0;
  const anglesApproved = ready && ANGLE_SLOTS.every((s) => angleSlots[s].status === 'approved');
  // Who wears it is part of the picture, so choosing the other model puts the old one out of date.
  const model = slot('model', `Worn by a ${wearer.who} model`, `model_${wearer.who}`, anglesApproved ? ANGLE_SLOTS.map((s) => angleSlots[s].media!.id).join(',') : null);
  const modelApproved = model.status === 'approved';

  return {
    product, version, views, closeUp: plan.closeUp, usingCloseUp, model: wearer,
    original, references, missing, slots: { ...angleSlots, extra, model }, anglesApproved, modelApproved,
  };
}

/** Why a slot may not be made right now, or null when it may. */
export function whyNot(state: CatalogueState, slot: MediaSlot): string | null {
  if (state.missing.length) return state.missing[0].message;
  if (slot === 'extra' && state.usingCloseUp) return 'The close-up is already one of the three photos.';
  if (slot === 'model' && !state.anglesApproved) return 'Approve all three photos first. Then the model photo can be made.';
  return null;
}
