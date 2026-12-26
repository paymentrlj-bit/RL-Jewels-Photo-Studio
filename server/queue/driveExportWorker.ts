// Handles 'drive_export' jobs: one product's photo + CSV row uploaded to
// Google Drive. Runs through the same worker loop as the AI pipeline (see
// worker.ts's runJob), so Export no longer holds an HTTP request open for
// however long a whole batch's uploads take - staff queue it and move on.

import { getProduct, setProductStatus } from '../db/products';
import { getLatestPhoto, readImageBuffer, imageExists } from '../storage/images';
import { getMapping } from '../export/mappings';
import { rowsToCsv } from '../export/csv';
import { rowFor, exportFileBase } from '../export/fields';
import { getDb } from '../db';
import type { Product } from '../db/products';
import { exportProductToDrive, sharedFolderCache } from '../integrations/drive';
import { debugDetail } from '../ai/client';
import { logEvent } from '../logging';
import { completeJob, failJob, getLatestJobForProduct, holdJob, type Job } from './jobs';

// The catalogue copy is written after approval, and it is part of the CSV that
// goes to Drive. An automatic upload waits for it, but never longer than this.
const COPY_WAIT_MS = 15 * 60 * 1000;

/**
 * A piece without a CPC that was "exported" before unique file names landed
 * was written over the same RLJ-UNKNOWN file as every other such piece, so
 * its photo is not really in Drive. No successful upload of it recorded a
 * fileBase; those are uploaded again under their own name.
 */
export function needsDriveReupload(product: Pick<Product, 'id' | 'cpc' | 'status'>): boolean {
  if (product.status !== 'exported' || product.cpc.trim()) return false;
  const row = getDb()
    .prepare(
      `SELECT 1 FROM jobs WHERE product_id = ? AND type = 'drive_export' AND status = 'succeeded'
         AND result LIKE '%"fileBase"%' LIMIT 1`
    )
    .get(product.id);
  return !row;
}

export async function runDriveExportJob(job: Job, workerId: string): Promise<void> {
  const product = getProduct(job.productId);
  if (!product) {
    failJob(job.id, 'Product no longer exists.', false);
    return;
  }

  // Already uploaded by an earlier job (e.g. this one's a stale duplicate
  // enqueued before the skip-if-exported check landed) - nothing to do, and
  // definitely not a failure.
  if (product.status === 'exported' && !needsDriveReupload(product)) {
    completeJob(job.id, 'succeeded', { note: 'Already exported.' });
    return;
  }

  const copyJob = getLatestJobForProduct(product.id, 'copy');
  if (copyJob && (copyJob.status === 'queued' || copyJob.status === 'running') && Date.now() - Date.parse(job.createdAt) < COPY_WAIT_MS) {
    holdJob(job.id, 10_000, 'Waiting for the catalogue copy to be written.');
    return;
  }

  const photo = getLatestPhoto(product.id, 'processed') || getLatestPhoto(product.id, 'original');
  if (!photo || !imageExists(photo)) {
    failJob(job.id, 'No photo file on disk.', false);
    return;
  }

  const mappingId = String((job.payload as { mapping?: string }).mapping || '');
  const mapping = getMapping(mappingId);
  const row = rowFor(product);
  const fileBase = exportFileBase(product);

  try {
    const result = await exportProductToDrive(
      {
        // Used only for the file names in Drive - see exportFileBase.
        cpc: fileBase,
        itemType: product.itemType,
        gender: product.gender,
        purity: product.purity,
        photo: readImageBuffer(photo),
        photoMimeType: photo.mimeType,
        metadataCsv: rowsToCsv(mapping, [row], { bom: false }),
      },
      sharedFolderCache
    );
    setProductStatus(product.id, 'exported');
    completeJob(job.id, 'succeeded', { photoLink: result.photoLink, folderLink: result.folderLink, fileBase });
    logEvent('export.drive_item', {
      productId: product.id,
      cpc: row.cpc,
      workerId,
      success: true,
    });
  } catch (err) {
    const errorDetail = debugDetail(err);
    // Per-item, not just a batch total: this is what let the actual
    // invalid_grant / duplicate-folder bugs get diagnosed at all, and it
    // still applies here even though uploads no longer run in one request.
    logEvent('export.drive_item_failed', {
      productId: product.id,
      cpc: row.cpc,
      workerId,
      errorMessage: errorDetail,
    });
    // Not retried automatically: a systemic failure (dead OAuth token) would
    // otherwise burn through attempts identically and fast on every one of
    // 50 products, with nothing gained. Re-clicking Export in the UI is the
    // retry, once whatever broke is actually fixed.
    failJob(job.id, errorDetail, false);
  }
}
