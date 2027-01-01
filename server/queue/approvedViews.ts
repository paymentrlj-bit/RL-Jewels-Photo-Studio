import { config } from '../config';
import { catalogueState, createMedia, setAngle3Choice, updateMedia } from '../db/catalogueMedia';
import { ANGLE_SLOTS } from '../catalog/catalogueViews';
import { enqueueJob } from './jobs';

// Caller wraps approval and all inserts in one SQLite transaction.
export function queueApprovedViews(productId: string, userId: string) {
  if (config.catalogueMedia === 'off') return;
  let state = catalogueState(productId);
  if (!state) return;
  if (state.missing.some(m => m.code === 'reference')) {
    setAngle3Choice(productId, state.closeUp.code);
    state = catalogueState(productId);
  }
  if (!state || state.missing.length) return;
  for (const slot of ANGLE_SLOTS) {
    if (state.slots[slot].status !== 'empty') continue;
    const media = createMedia({ productId, slot, view: state.slots[slot].view, refVersion: state.version,
      fixCodes: [], fixNote: '', isTest: config.catalogueMedia === 'test', createdBy: userId });
    const job = enqueueJob({ productId, type: 'catalogue_media', priority: -5, maxAttempts: 2,
      payload: { mediaId: media.id, approvedBatch: true } });
    updateMedia(media.id, { jobId: job.id });
  }
}
