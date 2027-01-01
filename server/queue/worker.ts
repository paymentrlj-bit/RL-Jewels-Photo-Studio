import sharp from 'sharp';
import { chooseScreen, screenInstruction, extractScreen } from '../imaging/ringMatte';
import { transparentStudioPng } from '../imaging/transparentStudio';
// Background workers that drain the job queue.
//
// The pipeline logic here - segment, enhance, audit, escalate once on failure,
// audit again - is ported from v1's /api/audit-and-enhance and behaves
// identically. What changed is where it runs: in a worker loop with no HTTP
// request attached, writing progress to the jobs table instead of streaming
// NDJSON to a browser that has to stay open.

import { config, isGeminiConfigured } from '../config';
import {
  getGeminiClient,
  withTransientRetry,
  isTransientError,
  isBillingError,
  isDailyQuotaError,
  isRateLimitError,
  AUDIT_PRO_MIN_RISK,
  isModelNotFoundError,
  debugDetail,
  COST_PER_CALL_USD,
  estimateCostUsd,
  MODEL_ENHANCE_DEFAULT,
  MODEL_ENHANCE_ESCALATED,
  MODEL_AUDIT,
  MODEL_AUDIT_STRONG,
  MODEL_SEGMENT,
  MODEL_COPY,
  ENABLE_SEGMENTATION_GROUNDING,
  PIPELINE_BUDGET_MS,
  type RetryAttemptInfo,
  type TokenUsage,
} from '../ai/client';
import {
  enhanceImage,
  auditOutput,
  segmentJewelry,
  generateCopy,
  buildContextBlock,
  buildAuditFactsBlock,
  buildSegmentationBlock,
  classifyAuditFailure,
  FIDELITY_RETRYABLE,
  type EnhanceResult,
  type AuditResult,
  type AuditCheck,
  type SegmentationResult,
} from '../ai/operations';
import { buildOutputFramingBlock, buildNaturalArrangementBlock } from '../ai/prompts';
import { identifyPiece, compareIdentity, formatMeasuredSize, type PieceIdentity, type IdentityVerdict } from '../ai/identity';
import {
  analyzeDetail,
  cropDetailRegions,
  hiddenElements,
  buildAngleRequestReason,
  MAX_ANGLE_PHOTOS,
  buildInventoryBlock,
  buildReferenceImagesBlock,
  type DetailInventory,
  type ReferenceImage,
} from '../ai/inventory';
import { familyFor, aspectRatioFor, describeItemType, parseLengthInches } from '../catalog/taxonomy';
import { indexProduct } from '../similarity';
import { whitenBackground } from '../imaging/background';
import { computeRisk, inventoryNeeded } from '../catalog/risk';
import { describeNameRules } from '../catalog/copyRules';
import { buildStaffTagsBlock } from '../catalog/tags';
import { buildFixBlock, AUDIT_CHECK_TO_FIX, isFixCode } from '../catalog/fixes';
import { designMemoryFor, buildDesignMemoryBlock, recordFixRequest } from '../db/fixRequests';
import { buildFaithfulImage, FaithfulUnavailableError } from '../imaging/faithful';
import { cachedSegmentation, cachedInventory, cachedIdentity } from './groundingCache';
import { reportBlockingIssue, clearBlockingIssue, getBlockingIssue } from './systemStatus';
import { getEnhancePrompt } from '../settings';
import { isMaintenanceOn } from '../maintenance';
import { logEvent, newRequestId } from '../logging';
import { runCatalogueMediaJob } from './catalogueMediaWorker';
import { runDriveExportJob } from './driveExportWorker';
import {
  claimNextJob,
  completeJob,
  failJob,
  deferJob,
  setJobStage,
  recoverOrphanedJobs,
  countEnhanceRuns,
  type Job,
} from './jobs';
import {
  getProduct,
  setProductStatus,
  recordAuditResult,
  recordRisk,
  recordAiTags,
  recordMeasuredSize,
  applyGeneratedCopy,
  bumpAiRuns,
  type ProductStatus,
} from '../db/products';
import { getLatestPhoto, listPhotos, saveImage, readImageBase64, readImageBuffer, imageExists } from '../storage/images';

const BILLING_REASON = 'The Gemini API key has run out of its prepaid credit. An admin needs to go to https://ai.studio/projects, open this project and add a payment method there - not the store\'s general Google Cloud billing. Photos will carry on by themselves once it is added.';
const QUOTA_REASON = 'Google Gemini says the daily request limit for this API key has been used up. It resets on its own (usually at midnight Pacific time), or an admin can raise the limit by turning on billing for the key at https://ai.studio/projects. Photos will process again once it clears.';

// While a billing/quota block is showing, one job is let through this often to test it.
const PROBE_EVERY_MS = 5 * 60 * 1000;
let lastProbeAt = 0;
let running = false;
let activeWorkers = 0;
const workerTimers: ReturnType<typeof setTimeout>[] = [];

// How long a worker waits before re-checking an empty queue. Short enough
// that a staff member watching the screen sees work start promptly, long
// enough that an idle store isn't spinning the database all day.
const IDLE_POLL_MS = 1000;

export function startWorkers(): void {
  if (running) return;
  running = true;

  const recovered = recoverOrphanedJobs();
  if (recovered > 0) {
    console.log(`[queue] recovered ${recovered} job(s) left running by a previous process.`);
    logEvent('queue.recovered_orphans', { count: recovered });
  }

  for (let i = 0; i < config.queueConcurrency; i++) {
    void workerLoop(`worker-${i + 1}`);
  }
  console.log(`[queue] ${config.queueConcurrency} worker(s) started.`);
}

export async function stopWorkers(): Promise<void> {
  running = false;
  for (const timer of workerTimers) clearTimeout(timer);
  workerTimers.length = 0;

  // Let in-flight photos finish (a pipeline takes 1-2 minutes, and deploy/docker-compose.yml
  // gives the container 150s): killing one mid-way wastes the image already paid for and it
  // starts over at the next boot. Anything still running after this is requeued then.
  const deadline = Date.now() + (Number(process.env.SHUTDOWN_GRACE_MS) || 120_000);
  while (activeWorkers > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
  }
}

// A catalogue picture is extra work on a piece that is already approved: whatever
// happens to it, the piece itself keeps its place in Review and Export.
function setJobProductStatus(job: Job, status: ProductStatus): void {
  if (job.type !== 'catalogue_media') setProductStatus(job.productId, status);
}

async function workerLoop(workerId: string): Promise<void> {
  while (running) {
    let job: Job | null = null;
    try {
      // Maintenance: hand out nothing new. Jobs stay queued exactly as they are,
      // and whatever is already running finishes.
      if (isMaintenanceOn()) {
        await new Promise((r) => {
          const timer = setTimeout(r, IDLE_POLL_MS);
          timer.unref?.();
          workerTimers.push(timer);
        });
        continue;
      }
      // Out of credit or quota: every photo would pay for its early steps and
      // then fail. Hold the queue and let one job through every few minutes to
      // find out whether it has cleared (a success clears the banner).
      const blocked = getBlockingIssue();
      if (blocked && (blocked.code === 'billing_cap' || blocked.code === 'quota_exceeded') && Date.now() - lastProbeAt < PROBE_EVERY_MS) {
        await new Promise((r) => {
          const timer = setTimeout(r, IDLE_POLL_MS);
          timer.unref?.();
          workerTimers.push(timer);
        });
        continue;
      }
      job = claimNextJob(workerId);
      if (job && blocked) lastProbeAt = Date.now();
    } catch (err) {
      console.error(`[queue] ${workerId} could not claim a job:`, (err as Error).message);
    }

    if (!job) {
      await new Promise((r) => {
        const timer = setTimeout(r, IDLE_POLL_MS);
        timer.unref?.();
        workerTimers.push(timer);
      });
      continue;
    }

    activeWorkers++;
    try {
      await runWithWatchdog(job, workerId);
    } catch (err) {
      // A throw that escapes runJob is a bug rather than an expected failure,
      // but it must never take the worker loop down with it - one bad job
      // would otherwise stall the whole queue.
      if (isBillingError(err) || isDailyQuotaError(err)) {
        // Say so on every screen, and keep the photo: it starts again by itself
        // once the account is sorted out, rather than failing for someone to retry by hand.
        const billing = isBillingError(err);
        reportBlockingIssue(billing ? 'billing_cap' : 'quota_exceeded', billing ? BILLING_REASON : QUOTA_REASON);
        logEvent(billing ? 'pipeline.billing_blocked' : 'pipeline.quota_exceeded', { workerId, jobId: job.id, errorMessage: debugDetail(err).slice(0, 400) });
        deferJob(job.id, debugDetail(err));
        setJobProductStatus(job, 'queued');
        continue;
      }
      console.error(`[queue] ${workerId} crashed on job ${job.id}:`, err);
      const requeued = failJob(job.id, debugDetail(err), isTransientError(err));
      if (!requeued) setJobProductStatus(job, 'failed');
    } finally {
      activeWorkers--;
    }
  }
}

// A model call that never answers (the SDK's abort signal is not always
// honoured) used to hold the only worker forever, queueing every photo behind
// it. Past this limit the job is put back on the queue (or failed once its
// attempts are used) and the worker moves on; the stuck call is abandoned.
const JOB_WATCHDOG_MS = PIPELINE_BUDGET_MS + 120_000;

async function runWithWatchdog(job: Job, workerId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<'stuck'>((resolve) => {
    timer = setTimeout(() => resolve('stuck'), JOB_WATCHDOG_MS);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([runJob(job, workerId).then(() => 'done' as const), watchdog]);
    if (outcome === 'stuck') {
      console.error(`[queue] ${workerId} abandoned job ${job.id}: no result after ${JOB_WATCHDOG_MS / 1000}s.`);
      logEvent('queue.job_stuck', { jobId: job.id, productId: job.productId, workerId, afterMs: JOB_WATCHDOG_MS });
      const requeued = failJob(job.id, 'The AI service did not answer in time - this job was stopped and retried.', true);
      if (!requeued) setJobProductStatus(job, 'failed');
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function runJob(job: Job, workerId: string): Promise<void> {
  // Checked before the Gemini gate below: a Drive upload needs no AI call at
  // all, so a server with no GEMINI_API_KEY set (or one that's temporarily
  // misconfigured) must not block Drive exports too - the two are unrelated
  // failure domains.
  if (job.type === 'drive_export') {
    await runDriveExportJob(job, workerId);
    return;
  }

  // Has its own check for the key: test pictures need none.
  if (job.type === 'catalogue_media') {
    await runCatalogueMediaJob(job, workerId);
    return;
  }

  if (!isGeminiConfigured()) {
    failJob(job.id, 'GEMINI_API_KEY is not configured on the server.', false);
    setProductStatus(job.productId, 'failed');
    return;
  }

  if (job.type === 'enhance') {
    await runEnhanceJob(job, workerId);
    return;
  }
  if (job.type === 'copy') {
    await runCopyJob(job, workerId);
    return;
  }

  failJob(job.id, `Unknown job type "${job.type}".`, false);
}

// ---------------------------------------------------------------------------
// The enhance pipeline. Ported from v1's /api/audit-and-enhance.
// ---------------------------------------------------------------------------

async function runEnhanceJob(job: Job, workerId: string): Promise<void> {
  const product = getProduct(job.productId);
  if (!product) {
    failJob(job.id, 'Product no longer exists.', false);
    return;
  }

  const originalPhoto = getLatestPhoto(product.id, 'original');
  if (!originalPhoto || !imageExists(originalPhoto)) {
    failJob(job.id, 'The original photo for this product is missing.', false);
    setProductStatus(product.id, 'failed');
    return;
  }

  setProductStatus(product.id, 'processing');

  const requestId = newRequestId();
  const pipelineStart = Date.now();
  const deadline = pipelineStart + PIPELINE_BUDGET_MS;
  let estimatedCostUsd = 0;
  const costByStage: Record<string, number> = {};
  let apiCallCount = 0;
  // Recorded on every pipeline.completed event, so reshoot rates with and
  // without the detail inventory can be compared directly in Axiom.
  let detailInventoryUsed = false;
  let referenceImageCount = 0;
  // Feed the per-product risk score written by finish() below.
  let identityVerdict: IdentityVerdict = { status: 'unchecked', message: '' };
  let identity: PieceIdentity | null = null;
  let lowConfidenceElements = 0;
  let escalatedFlag = false;
  const failedChecksSeen = new Set<string>();

  const originalBuffer = readImageBuffer(originalPhoto);
  const cleanBase64 = originalBuffer.toString('base64');
  const mimeType = originalPhoto.mimeType;

  // Extra photos of this piece from other angles, taken after the current
  // original (older ones belong to a previous shoot of it).
  const angles: ReferenceImage[] = listPhotos(product.id)
    .filter((p) => p.kind === 'angle' && p.createdAt >= originalPhoto.createdAt && imageExists(p))
    .slice(-MAX_ANGLE_PHOTOS)
    .map((p) => ({ base64: readImageBase64(p), mimeType: p.mimeType, label: 'another angle of the same piece', kind: 'angle' as const }));

  // Set when staff asked for specific fixes in Review (routes/products.ts).
  const fixPayload = (job.payload.fix ?? {}) as { issues?: unknown; note?: unknown };
  const fixCodes = Array.isArray(fixPayload.issues) ? fixPayload.issues.map(String).filter(isFixCode) : [];
  const fixNote = typeof fixPayload.note === 'string' ? fixPayload.note : '';
  let memoryLessonCount = 0;

  logEvent('pipeline.started', {
    requestId,
    jobId: job.id,
    productId: product.id,
    workerId,
    itemType: product.itemType || null,
    purity: product.purity || null,
    gender: product.gender || null,
    cpc: product.cpc || null,
    imageBytesApprox: originalPhoto.bytes,
    segmentationEnabled: ENABLE_SEGMENTATION_GROUNDING,
    detailInventoryEnabled: config.detailInventory,
    anglePhotos: angles.length,
    attempt: job.attempts,
    // Why this run exists, and how many the piece has had: the answer to "where did the
    // money go" is almost always "a person asked again", and this is how to see which.
    trigger: job.attempts > 1 ? 'auto_retry' : String(job.payload.trigger ?? 'unknown'),
    productRunNumber: countEnhanceRuns(product.id),
    productCostSoFarUsd: Number((product.estimatedCostUsd || 0).toFixed(4)),
    fixNote: fixNote || undefined,
  });

  // Every Gemini attempt funnels through here, so retry/timeout/latency
  // patterns per stage+model are always captured - the single richest signal
  // for spotting flakiness or a stage getting slower over time.
  const recordAttempt = (stage: string, model: string) => (info: RetryAttemptInfo) => {
    apiCallCount++;
    const timedOut =
      (info.error as Error)?.name === 'AbortError' ||
      /aborted/i.test(String((info.error as Error)?.message || ''));
    logEvent('pipeline.api_call', {
      requestId,
      stage,
      model,
      attempt: info.attempt,
      latencyMs: info.latencyMs,
      success: info.success,
      timedOut,
      errorType: info.success ? undefined : (info.error as { name?: string })?.name || 'error',
      // A quota error names which limit was hit; keep all of it.
      errorMessage: info.success ? undefined : debugDetail(info.error, isRateLimitError(info.error) ? 1500 : 300),
    });
  };

  // Real token counts straight from Gemini, alongside the flat per-call
  // placeholder estimate recordAttempt keeps above - see client.ts's
  // TokenUsage comment for why this is the path to an exact cost figure
  // instead of another guessed rate.
  const recordUsage = (stage: string, model: string) => (usage: TokenUsage | null) => {
    // Cost from the real token counts (thinking tokens included); a flat guess
    // only when Google sent none.
    const cost = usage ? estimateCostUsd(model, usage) : null;
    estimatedCostUsd += cost ?? COST_PER_CALL_USD[model] ?? 0;
    costByStage[stage] = (costByStage[stage] ?? 0) + (cost ?? COST_PER_CALL_USD[model] ?? 0);
    if (!usage) return;
    logEvent('pipeline.token_usage', {
      requestId,
      productId: product.id,
      stage,
      model,
      promptTokens: usage.promptTokens,
      candidatesTokens: usage.candidatesTokens,
      thoughtsTokens: usage.thoughtsTokens,
      totalTokens: usage.totalTokens,
      estimatedCostUsd: cost === null ? undefined : Number(cost.toFixed(5)),
    });
  };

  const finish = (
    status: 'awaiting_review' | 'needs_angle' | 'needs_reshoot' | 'failed',
    detail: {
      reason: string;
      checklist?: AuditResult['checklist'] | null;
      modelUsed?: string;
      attemptCount?: number;
      retryable?: boolean;
      /** 'faithful' when the photo is a cut-out of the original, not generated. */
      renderMode?: 'ai' | 'faithful';
    }
  ) => {
    // Scored for every outcome, so approved and rejected pieces can be compared
    // against it later (catalog/risk.ts).
    const renderMode = detail.renderMode ?? (status === 'awaiting_review' ? 'ai' : undefined);
    const risk = computeRisk({
      itemType: product.itemType,
      size: product.size,
      weight: product.netWeightGrams || product.grossWeightGrams,
      inventoryRan: config.detailInventory && !inventorySkipped ? detailInventoryUsed : undefined,
      lowConfidenceElements,
      identity: identityVerdict.status,
      attempts: detail.attemptCount,
      escalated: escalatedFlag,
      renderMode,
      failedChecks: [...failedChecksSeen],
      hadAngles: angles.length > 0,
    });
    if (status !== 'failed') recordRisk(product.id, risk);

    logEvent('pipeline.completed', {
      requestId,
      jobId: job.id,
      productId: product.id,
      status,
      reason: detail.reason,
      totalLatencyMs: Date.now() - pipelineStart,
      apiCallCount,
      estimatedCostUsd: Number(estimatedCostUsd.toFixed(4)),
      // Where this run's money went, by stage (USD).
      costByStage: JSON.stringify(Object.fromEntries(Object.entries(costByStage).map(([k, v]) => [k, Number(v.toFixed(4))]))),
      modelUsed: detail.modelUsed,
      attemptCount: detail.attemptCount,
      itemType: product.itemType || null,
      resolvedCategory: describeItemType(product.itemType).line,
      purity: product.purity || null,
      detailInventoryUsed,
      referenceImageCount,
      anglePhotos: angles.length,
      // Separates a cut-out from an AI render, so reshoot and approval rates
      // can be reported with and without faithful mode.
      renderMode: detail.renderMode ?? (status === 'awaiting_review' ? 'ai' : null),
      designMemoryLessons: memoryLessonCount,
      fixRequested: fixCodes.length > 0 || Boolean(fixNote),
      riskScore: risk.score,
      riskTier: risk.tier,
      riskReasons: risk.reasons.join('; '),
      identityStatus: identityVerdict.status,
      identityFamily: identity?.family ?? null,
    });

    recordAuditResult(product.id, {
      checklist: detail.checklist ?? null,
      reason: detail.reason,
      modelUsed: detail.modelUsed ?? '',
      attemptCount: detail.attemptCount ?? job.attempts,
      estimatedCostUsd,
    });
  };

  const ai = getGeminiClient();
  const promptTemplate = getEnhancePrompt();
  const lengthInches = parseLengthInches(product.size);
  const staffTags = buildStaffTagsBlock(product.tags, product.staffNote);
  let contextBlock = buildContextBlock({
    itemType: product.itemType,
    purity: product.purity,
    gender: product.gender,
    weight: product.netWeightGrams || product.grossWeightGrams,
    lengthInches,
    staffTags,
  });

  // Branched by category. An elongated piece forced into a square is either
  // cropped or shrunk to a thread in a white field - see taxonomy.ts.
  const aspectRatio = aspectRatioFor(product.itemType);
  const framingBlock = buildOutputFramingBlock(aspectRatio, product.itemType);
  const auditContext: { itemType: string; purity: string; facts?: string } = {
    itemType: product.itemType || 'jewellery',
    purity: product.purity || '22kt',
  };

  // Non-blocking grounding call. Fails open: if it errors or times out,
  // segmentationBlock stays empty and the pipeline behaves exactly as it
  // would have without the feature.
  const runSegmentation = async (): Promise<SegmentationResult | null> => {
    if (!ENABLE_SEGMENTATION_GROUNDING) return null;
    const segmentStartedAt = Date.now();
    // Deduped by image hash: a "regenerate" or a requeue on the same photo
    // re-uses the outline instead of paying for it again.
    const { result: segmentation, cacheHit } = await cachedSegmentation(
      cleanBase64,
      () => segmentJewelry(ai, cleanBase64, mimeType, recordUsage('segment', MODEL_SEGMENT))
    );
    if (!cacheHit) {
      apiCallCount++;
    }
    logEvent('pipeline.segmentation', {
      requestId,
      found: Boolean(segmentation),
      cacheHit,
      latencyMs: Date.now() - segmentStartedAt,
    });
    return segmentation;
  };

  // The detail inventory (ai/inventory.ts): close-ups of the intricate areas
  // plus a verified count of the fine detail, which the enhance call and the
  // audit both treat as ground truth. Fails open exactly like segmentation -
  // any error and the pipeline runs as it did before this stage existed.
  const item = describeItemType(product.itemType);
  // Plain pieces (a stud, a coin) have nothing to count, so skip the detect and
  // counting calls - unless staff added angles or asked for a fix, which means
  // this piece needs the full treatment.
  const inventorySkipped = config.detailInventory && angles.length === 0 && fixCodes.length === 0 && !fixNote && !inventoryNeeded({ itemType: product.itemType, size: product.size });
  const runInventory = async (): Promise<{ inventory: DetailInventory; crops: ReferenceImage[] } | null> => {
    if (!config.detailInventory) return null;
    if (inventorySkipped) {
      logEvent('pipeline.inventory', { requestId, found: false, skipped: true, itemType: product.itemType || null });
      return null;
    }
    const startedAt = Date.now();
    try {
      const fresh: { crops?: ReferenceImage[] } = {};
      // Keyed on the angle photos too: adding an angle must produce a fresh
      // count, not the cached one that could not see round the obstruction.
      const cacheKey = [cleanBase64, ...angles.map((a) => a.base64)].join('|');
      const { result: analysis, cacheHit } = await cachedInventory(cacheKey, async () => {
        const out = await analyzeDetail(
          ai,
          { buffer: originalBuffer, base64: cleanBase64, mimeType },
          { itemLine: item.line, itemNotes: item.notes, purity: product.purity || '22kt' },
          { deadline, onAttempt: recordAttempt, onUsage: recordUsage },
          angles
        );
        fresh.crops = out.crops;
        return out.analysis;
      });
      // On a cache hit only the (small) regions were remembered - re-crop
      // locally, which is free, rather than holding image data in memory.
      const crops = fresh.crops ?? (await cropDetailRegions(originalBuffer, analysis.regions)).map((c) => c.crop);
      logEvent('pipeline.inventory', {
        requestId,
        found: true,
        cacheHit,
        latencyMs: Date.now() - startedAt,
        closeUps: crops.length,
        closeUpLabels: crops.map((c) => c.label),
        elementCount: analysis.inventory.elements.length,
        // Pro's daily allowance can be used up, and then the lighter model does the count.
        countedBy: analysis.countedBy,
        referenceScalePresent: analysis.inventory.referenceScale.present,
        // The inventory itself, so what the inspector counted can later be
        // compared against what staff say the piece really has.
        inventory: JSON.stringify(analysis.inventory).slice(0, 3000),
      });
      return { inventory: analysis.inventory, crops };
    } catch (err) {
      // Out of credit or quota: every later step would fail too. Stop here.
      if (isBillingError(err) || isDailyQuotaError(err)) throw err;
      logEvent('pipeline.inventory', {
        requestId,
        found: false,
        latencyMs: Date.now() - startedAt,
        errorMessage: debugDetail(err),
      });
      return null;
    }
  };

  // One independent look at what the original photo actually is, by the strong
  // model. Fails open like the other grounding stages: with no answer the
  // pipeline behaves as it did before this check existed.
  const runIdentity = async (): Promise<PieceIdentity | null> => {
    const startedAt = Date.now();
    try {
      // Cached per photo set: a re-run (fix, retry, "process anyway") of the same
      // photos does not pay to be told the same thing twice.
      const { result: found, cacheHit } = await cachedIdentity([cleanBase64, ...angles.map((a) => a.base64)].join('|'), () =>
        withTransientRetry(
          () => identifyPiece(ai, cleanBase64, mimeType, angles, { itemLine: item.line, sizeInches: lengthInches }, recordUsage('identity', MODEL_AUDIT)),
          2,
          deadline,
          recordAttempt('identity', MODEL_AUDIT)
        )
      );
      logEvent('pipeline.identity', {
        requestId,
        productId: product.id,
        found: Boolean(found),
        cacheHit,
        family: found?.family ?? null,
        confidence: found?.confidence ?? null,
        pieceCount: found?.pieceCount ?? null,
        hasBlackBeads: found?.hasBlackBeads ?? null,
        description: found?.description ?? null,
        latencyMs: Date.now() - startedAt,
        itemType: product.itemType || null,
      });
      return found;
    } catch (err) {
      if (isBillingError(err) || isDailyQuotaError(err)) throw err;
      logEvent('pipeline.identity', { requestId, productId: product.id, found: false, latencyMs: Date.now() - startedAt, errorMessage: debugDetail(err) });
      return null;
    }
  };

  // The audit's grader. The strong model by default - the light one shared the
  // enhance model's blind spots and let a mangalsutra pass as earrings - with
  // the light one as a fallback if the strong one has been withdrawn.
  // The first audit uses the expensive Pro grader only for pieces that tend to
  // go wrong (complex, long, black-bead, sets, odd weight); a plain ring gets
  // the cheap grader. The re-audit after a failed attempt is always Pro: it is
  // the last gate before a photo ships. (Pro "thinks" at a cost per call that
  // is several times a photo's whole image-generation cost.)
  const preRisk = computeRisk({ itemType: product.itemType, size: product.size, weight: product.netWeightGrams || product.grossWeightGrams });
  // Anything that gets the detail count is a piece with counts to get wrong (chains,
  // hooks, beads, earrings, sets), so it gets the strong grader too: the cheap one
  // passed 101 of 103 such renders in one day while the reviewer sent back over half.
  const proFirstAudit = preRisk.score >= AUDIT_PRO_MIN_RISK || inventoryNeeded({ itemType: product.itemType, size: product.size });

  const runAudit = async (stage: string, imageBase64: string, imageMime: string): Promise<AuditResult> => {
    const attemptWith = (model: string) =>
      withTransientRetry(
        () => auditOutput(ai, cleanBase64, mimeType, imageBase64, imageMime, auditContext, model, auditGrounding, recordUsage(stage, model)),
        3,
        deadline,
        recordAttempt(stage, model)
      );
    if (stage === 'audit' && !proFirstAudit) return { ...(await attemptWith(MODEL_AUDIT)), gradedBy: MODEL_AUDIT };
    try {
      return { ...(await attemptWith(MODEL_AUDIT_STRONG)), gradedBy: MODEL_AUDIT_STRONG };
    } catch (err) {
      // The model is gone, or Pro's allowance is used up: grade with the lighter
      // model rather than failing the photo.
      if (!isModelNotFoundError(err) && !isDailyQuotaError(err) && !isRateLimitError(err)) throw err;
      logEvent('pipeline.audit_model_missing', { requestId, model: MODEL_AUDIT_STRONG, errorMessage: debugDetail(err, 1500) });
      return { ...(await attemptWith(MODEL_AUDIT)), gradedBy: MODEL_AUDIT };
    }
  };

  // Filled by the grounding stage below; faithful mode reuses it.
  let segmentation: SegmentationResult | null = null;

  // Faithful mode: the piece cut out of the original's own pixels. Used when
  // the AI's version failed on something a redraw keeps getting wrong, and
  // when staff ask for it directly. Returns false when the photo will not
  // separate cleanly, and the caller falls back to what it did before.
  // The cut-out itself: outline the piece (cached by image, so usually free
  // after the grounding stage), then cut it from the original's own pixels.
  const makeCutOut = async () => {
    // The outline is needed even when segmentation grounding is switched off
    // for the enhance prompt.
    let outline = segmentation;
    if (!outline) {
      const { result, cacheHit } = await cachedSegmentation(cleanBase64, () => segmentJewelry(ai, cleanBase64, mimeType, recordUsage('segment', MODEL_SEGMENT)));
      if (!cacheHit) {
        apiCallCount++;
      }
      outline = result;
    }
    if (!outline) throw new FaithfulUnavailableError('no_outline', 'The piece could not be outlined in the photo.');
    const cutOut = await buildFaithfulImage({
      image: originalBuffer,
      polygon: outline.polygon,
      extraPolygons: outline.others?.map((o) => o.polygon),
      box: outline.boxTwoD,
      exclusions: outline.exclusions,
      aspectRatio,
    });
    return { cutOut, exclusions: outline.exclusions?.length ?? 0 };
  };

  // Alongside an AI render that passed: the real photo cut out too, so the
  // reviewer sees both and picks. Best effort - the render is already good
  // enough to ship, so any failure here is only logged.
  const attachCutOut = async () => {
    const startedAt = Date.now();
    try {
      const { cutOut, exclusions } = await makeCutOut();
      saveImage({ productId: product.id, kind: 'cutout', data: cutOut.buffer.toString('base64'), mimeType: cutOut.mimeType, source: 'faithful' });
      logEvent('pipeline.cutout_attached', { requestId, productId: product.id, latencyMs: Date.now() - startedAt, coverage: cutOut.coverage, exclusions });
    } catch (err) {
      logEvent('pipeline.cutout_unavailable', { requestId, productId: product.id, code: err instanceof FaithfulUnavailableError ? err.code : 'error', errorMessage: debugDetail(err) });
    }
  };

  const tryFaithful = async (why: { reason: string; attemptCount: number; trigger: 'audit_failed' | 'staff_request' }): Promise<boolean> => {
    if (!config.faithfulMode && why.trigger !== 'staff_request') return false;
    const startedAt = Date.now();
    setJobStage(job.id, 'cutting_out');
    try {
      const { cutOut, exclusions } = await makeCutOut();
      const processedPhoto = saveImage({
        productId: product.id,
        kind: 'processed',
        data: cutOut.buffer.toString('base64'),
        mimeType: cutOut.mimeType,
        source: 'faithful',
      });
      logEvent('pipeline.faithful_built', {
        requestId,
        productId: product.id,
        trigger: why.trigger,
        latencyMs: Date.now() - startedAt,
        coverage: cutOut.coverage,
        backgroundSpread: cutOut.backgroundSpread,
        exclusions,
        itemType: product.itemType || null,
      });
      const reason = why.trigger === 'staff_request'
        ? 'Your own photo, cut out on a transparent background. Nothing in it was redrawn.'
        : `The AI version was not true to the piece (${why.reason.replace(/\.$/, '')}), so this is your own photo cut out on a transparent background instead. Nothing in it was redrawn - check it and approve, or reshoot.`;
      // A successful Gemini call at all (the outline call this needed) is
      // proof the account isn't billing-capped, whichever path got here.
      clearBlockingIssue();
      await indexProduct(product.id, 'studio');
      // No checklist: the audit's verdict was about the AI version, not this.
      finish('awaiting_review', { reason, checklist: null, modelUsed: 'faithful', attemptCount: why.attemptCount, renderMode: 'faithful' });
      setProductStatus(product.id, 'awaiting_review');
      completeJob(job.id, 'succeeded', { processedPhotoId: processedPhoto.id, modelUsed: 'faithful', reason });
      return true;
    } catch (err) {
      logEvent('pipeline.faithful_unavailable', {
        requestId,
        productId: product.id,
        trigger: why.trigger,
        code: err instanceof FaithfulUnavailableError ? err.code : 'error',
        errorMessage: debugDetail(err),
        latencyMs: Date.now() - startedAt,
      });
      return false;
    }
  };

  // Every route to "reshoot" goes through here, so faithful mode gets its
  // chance first. A blurred or cropped original is the one thing a cut-out
  // cannot help with - it would be just as blurred or cropped.
  // The latest AI version, kept if it fails its check so the reviewer can see
  // it next to the real-photo fallback instead of never knowing what it was.
  let lastRender: EnhanceResult | null = null;

  const reshootOrFaithful = async (reason: string, checklist: AuditResult['checklist'] | null, attempts: number, extra: Record<string, unknown> = {}) => {
    if (lastRender) {
      try {
        saveImage({ productId: product.id, kind: 'airender', data: lastRender.imageBase64, mimeType: lastRender.mimeType, source: 'upload' });
      } catch (err) {
        logEvent('pipeline.airender_save_failed', { requestId, productId: product.id, errorMessage: debugDetail(err) });
      }
    }
    const sourcePhotoProblem = checklist ? checklist.sharpFocus === false || checklist.notCropped === false : false;
    if (!sourcePhotoProblem && (await tryFaithful({ reason, attemptCount: attempts, trigger: 'audit_failed' }))) return;
    finish('needs_reshoot', { reason, checklist, attemptCount: attempts });
    setProductStatus(product.id, 'needs_reshoot');
    completeJob(job.id, 'needs_reshoot', { reason, ...extra });
  };

  // Staff tapped "use my real photo" in Review: no AI render at all.
  if (job.payload.mode === 'faithful') {
    if (!(await tryFaithful({ reason: 'staff request', attemptCount: 0, trigger: 'staff_request' }))) {
      const reason = 'This photo could not be cut out cleanly (the background is too busy or too close to the piece\'s colour). Reshoot it on the plain velvet.';
      finish('needs_reshoot', { reason, attemptCount: 0 });
      setProductStatus(product.id, 'needs_reshoot');
      completeJob(job.id, 'needs_reshoot', { reason: 'faithful_unavailable' });
    }
    return;
  }

  setJobStage(job.id, config.detailInventory ? 'inspecting' : 'segmenting');
  const [segmentationFound, detail, identityFound] = await Promise.all([runSegmentation(), runInventory(), runIdentity()]);
  segmentation = segmentationFound;
  const segmentationBlock = segmentation ? buildSegmentationBlock(segmentation) : '';

  detailInventoryUsed = Boolean(detail);
  identity = identityFound;
  if (identity && identity.tags.length > 0) recordAiTags(product.id, identity.tags);
  // Shot on the cutting mat: keep the size read off its 1 cm grid on the
  // product (shown in Review, exported in the CSV), and tell the render its
  // true proportions. A cached answer from before this existed has no size.
  const measuredSize = formatMeasuredSize(identity?.measuredCm ?? null);
  if (measuredSize) {
    recordMeasuredSize(product.id, measuredSize);
    contextBlock += `\nMeasured on the cutting mat's 1 cm grid: the piece is about ${measuredSize} (length x width). Keep exactly this length-to-width ratio.`;
  }
  identityVerdict = compareIdentity(product.itemType, identity);
  if (identityVerdict.status === 'mismatch' && identity) {
    // Staff chose to process anyway: the form's category is probably wrong, so
    // the photo's own identification outranks it.
    contextBlock += `\nThe photo itself looks like: ${identity.description || identity.family}. That outranks the category above - render what the photo shows.`;
  }
  auditContext.facts = buildAuditFactsBlock({
    itemType: product.itemType,
    lengthInches,
    weight: product.netWeightGrams || product.grossWeightGrams,
    identity,
    staffTags,
  });

  // The form and the photo disagree (a mangalsutra typed as earrings), or the
  // AI cannot tell what the piece is: ask for another photo before anything
  // is drawn. Staff can still choose "Process anyway", and then the photo wins
  // over the form (see the facts block).
  if (config.angleRequests && (identityVerdict.status === 'mismatch' || identityVerdict.status === 'unsure') && angles.length === 0 && job.payload.skipAngleRequest !== true) {
    logEvent('pipeline.identity_mismatch', {
      requestId,
      productId: product.id,
      status: identityVerdict.status,
      itemType: product.itemType || null,
      photoFamily: identity?.family ?? null,
      photoDescription: identity?.description ?? null,
    });
    finish('needs_angle', { reason: identityVerdict.message, attemptCount: 0 });
    setProductStatus(product.id, 'needs_angle');
    completeJob(job.id, 'needs_reshoot', { reason: 'needs_angle' });
    return;
  }

  // Part of the piece hidden, and nobody has added another angle yet: stop
  // here and ask for one. This is the cheapest point to do it - before the
  // enhancement is paid for - and the likeliest moment the piece is still at
  // the counter. Staff can always choose "Process anyway", which requeues with
  // skipAngleRequest set.
  const hidden = detail ? hiddenElements(detail.inventory) : [];
  lowConfidenceElements = hidden.length;
  if (config.angleRequests && hidden.length > 0 && angles.length === 0 && job.payload.skipAngleRequest !== true) {
    const reason = buildAngleRequestReason(hidden);
    logEvent('pipeline.angle_requested', {
      requestId,
      productId: product.id,
      hiddenFeatures: hidden.map((e) => e.feature),
      itemType: product.itemType || null,
    });
    finish('needs_angle', { reason, attemptCount: 0 });
    setProductStatus(product.id, 'needs_angle');
    completeJob(job.id, 'needs_reshoot', { reason: 'needs_angle' });
    return;
  }

  const inventoryBlock = detail ? buildInventoryBlock(detail.inventory) : '';
  // Angles first: they carry information the close-ups cannot (they are just
  // the original's pixels, enlarged). Capped so the image model is never sent
  // more reference images than it reliably handles.
  const allRefs: ReferenceImage[] = [...angles, ...(detail?.crops ?? [])];
  const auditGrounding = detail ? { inventory: detail.inventory, crops: allRefs } : undefined;
  let enhanceRefs: ReferenceImage[] = allRefs.slice(0, 4);

  // Design memory: the mistakes staff (and the audit) keep correcting on this
  // style, so this piece is warned about them before its first attempt.
  const memory = config.designMemory ? designMemoryFor(product.itemType, product.id) : null;
  const memoryBlock = memory ? buildDesignMemoryBlock(product.itemType, memory) : '';
  memoryLessonCount = memory?.lessons.length ?? 0;
  if (memory && memoryLessonCount + memory.notes.length > 0) {
    logEvent('pipeline.design_memory', {
      requestId,
      productId: product.id,
      scope: memory.scope,
      lessons: memory.lessons.map((l) => l.code),
      notes: memory.notes.length,
    });
  }
  // Staff asked for these exact fixes in Review. Last in the prompt, so it
  // is the final thing the model reads.
  const fixBlock = buildFixBlock(fixCodes, fixNote);

  const naturalBlock = buildNaturalArrangementBlock();

  const buildEnhancePrompt = (refs: ReferenceImage[]) =>
    promptTemplate + contextBlock + segmentationBlock + inventoryBlock + memoryBlock + buildReferenceImagesBlock(refs) + framingBlock + naturalBlock + fixBlock;

  const ringScreen = familyFor(product.itemType) === 'ring' ? await chooseScreen(Buffer.from(cleanBase64, 'base64')) : null;
  const alphaByRender = new WeakMap<EnhanceResult, Buffer>();
  const runEnhance = (model: string, stage: string, prompt: string, refs: ReferenceImage[]) =>
    withTransientRetry(
      () => enhanceImage(ai, model, cleanBase64, mimeType, prompt + (ringScreen ? screenInstruction(ringScreen) : ''), aspectRatio, refs, recordUsage(stage, model)),
      3,
      deadline,
      recordAttempt(stage, model)
    );

  const whiten = async (e: EnhanceResult): Promise<EnhanceResult> => {
    if (ringScreen) {
      const png = await extractScreen(Buffer.from(e.imageBase64, 'base64'), ringScreen.channel);
      const preview = await sharp(png).flatten({background:'white'}).png().toBuffer();
      const forAudit = { imageBase64: preview.toString('base64'), mimeType: 'image/png' };
      alphaByRender.set(forAudit, png);
      return forAudit;
    }
    try {
      const out = await whitenBackground(Buffer.from(e.imageBase64, 'base64'), e.mimeType);
      logEvent('pipeline.background_whitened', { requestId, productId: product.id, ...out.report });
      return out.report.changed ? { imageBase64: out.buffer.toString('base64'), mimeType: out.mimeType } : e;
    } catch (err) {
      logEvent('pipeline.background_whitened', { requestId, productId: product.id, changed: false, errorMessage: debugDetail(err) });
      return e;
    }
  };

  async function extractForReview(render: EnhanceResult): Promise<Buffer | null> {
    try {
      return alphaByRender.get(render) ?? await transparentStudioPng(Buffer.from(render.imageBase64, 'base64'));
    } catch {
      const reason = 'The background could not be separated safely. Check pale edges and take a clearer reference.';
      await reshootOrFaithful(reason, null, 1);
      return null;
    }
  }

  // --- Attempt 1: default (cheap/fast) tier ---
  let enhanced: EnhanceResult | null = null;
  try {
    setJobStage(job.id, 'enhancing');
    try {
      enhanced = await runEnhance(MODEL_ENHANCE_DEFAULT, 'enhance', buildEnhancePrompt(enhanceRefs), enhanceRefs);
    } catch (err) {
      // The close-ups are extra input images. If the model rejects the request
      // outright - not a hiccup, not billing - try once without them rather
      // than failing a photo that would have processed fine before they existed.
      if (enhanceRefs.length === 0 || isBillingError(err) || isTransientError(err)) throw err;
      logEvent('pipeline.references_rejected', {
        requestId,
        model: MODEL_ENHANCE_DEFAULT,
        referenceCount: enhanceRefs.length,
        errorMessage: debugDetail(err),
      });
      enhanceRefs = [];
      enhanced = await runEnhance(MODEL_ENHANCE_DEFAULT, 'enhance', buildEnhancePrompt(enhanceRefs), enhanceRefs);
    }
    referenceImageCount = enhanceRefs.length;
  } catch (err) {
    if (isBillingError(err) || isDailyQuotaError(err)) {
      // Not this photo's fault, and nothing was drawn: put it back without using
      // an attempt, so it starts again by itself once the account is sorted out.
      // Precise wording on purpose: this is the Gemini key's own prepaid balance,
      // not the Google Cloud billing account's general credit.
      const billing = isBillingError(err);
      reportBlockingIssue(billing ? 'billing_cap' : 'quota_exceeded', billing ? BILLING_REASON : QUOTA_REASON);
      logEvent(billing ? 'pipeline.billing_blocked' : 'pipeline.quota_exceeded', { requestId, jobId: job.id, errorMessage: debugDetail(err).slice(0, 400) });
      deferJob(job.id, debugDetail(err));
      setProductStatus(product.id, 'queued');
      return;
    }
    const retryable = isTransientError(err);
    finish('failed', { reason: 'Enhancement service did not respond.', retryable });
    if (!failJob(job.id, debugDetail(err), retryable)) {
      setProductStatus(product.id, 'failed');
    } else {
      setProductStatus(product.id, 'queued');
    }
    return;
  }

  if (!enhanced) {
    finish('failed', { reason: 'The model did not return an edited image.' });
    if (!failJob(job.id, 'The model did not return an edited image.', true)) {
      setProductStatus(product.id, 'failed');
    } else {
      setProductStatus(product.id, 'queued');
    }
    return;
  }

  // One picture has been drawn and paid for: it counts as one of this piece's tries.
  bumpAiRuns(product.id);

  // The image model often leaves a pale grey backdrop and the audit lets it
  // through; make it exactly white before anyone (or the audit) looks.
  try {
    enhanced = await whiten(enhanced);
  } catch {
    await reshootOrFaithful('Ring outline or background could not be isolated safely.', null, 1);
    return;
  }
  lastRender = enhanced;

  setJobStage(job.id, 'auditing');
  let audit: AuditResult;
  try {
    audit = await runAudit('audit', enhanced.imageBase64, enhanced.mimeType);
  } catch (err) {
    // The picture is already paid for. If only the checker failed (a timeout, a
    // busy or out-of-credit service), do not throw it away and draw it again:
    // keep it, say plainly that nobody has checked it, and let the reviewer
    // compare it with the original. They look at every photo anyway.
    if (isBillingError(err) || isDailyQuotaError(err)) {
      const billing = isBillingError(err);
      reportBlockingIssue(billing ? 'billing_cap' : 'quota_exceeded', billing ? BILLING_REASON : QUOTA_REASON);
    }
    logEvent('pipeline.audit_unavailable', { requestId, productId: product.id, errorMessage: debugDetail(err).slice(0, 400) });
    const transparent = await extractForReview(enhanced);
    if (!transparent) return;
    const unchecked = saveImage({ productId: product.id, kind: 'processed', data: transparent, mimeType: 'image/png', source: 'upload' });
    await attachCutOut();
    await indexProduct(product.id, 'studio');
    const reason = 'The automatic check could not run, so nothing has compared this picture with your photo yet. Look at it closely against the original (counts, chains, engraving) before approving - or tap Fix to have it redone.';
    finish('awaiting_review', { reason, checklist: null, modelUsed: MODEL_ENHANCE_DEFAULT, attemptCount: 1 });
    setProductStatus(product.id, 'awaiting_review');
    completeJob(job.id, 'succeeded', { processedPhotoId: unchecked.id, modelUsed: MODEL_ENHANCE_DEFAULT, attemptCount: 1, reason: 'audit_unavailable' });
    return;
  }
  let modelUsed = MODEL_ENHANCE_DEFAULT;
  let attemptCount = 1;

  logEvent('pipeline.audit_verdict', {
    requestId,
    attempt: 1,
    // The model that really graded it, which is not always the one asked for.
    auditModel: audit.gradedBy,
    gradedByFallback: audit.gradedBy !== (proFirstAudit ? MODEL_AUDIT_STRONG : MODEL_AUDIT),
    overallPass: audit.overallPass,
    reason: audit.reason,
    checklist: audit.checklist,
    // Surfaced so a model that contradicts its own checklist is visible in the
    // data rather than silently overridden.
    modelClaimedPass: audit.modelClaimedPass,
    verdictDisagreed: audit.verdictDisagreed,
  });

  // --- Classified escalation (spec §5 Stage 3) ---
  //
  // Not every audit failure is worth paying a stronger model for. Failures of
  // the source photo (blurry, cropped) or of design fidelity (a stone was
  // invented) are not capability problems: a better model does not un-blur a
  // photo, and one that already hallucinated a stone is not less likely to do
  // it again for being more expensive. Escalating on exactly those fields
  // measured WORSE than the default tier on real production data.
  //
  // So: classify first, and only spend on the failures a stronger pass can
  // actually fix.
  for (const [check, ok] of Object.entries(audit.checklist)) if (!ok) failedChecksSeen.add(check);
  if (!audit.overallPass) {
    // Fed to design memory: a fidelity check the audit failed is a mistake
    // the next piece of this style should be warned about.
    const auditFixes = (Object.keys(AUDIT_CHECK_TO_FIX) as AuditCheck[])
      .filter((check) => audit.checklist[check] === false)
      .map((check) => AUDIT_CHECK_TO_FIX[check]!);
    if (auditFixes.length > 0) {
      recordFixRequest({ productId: product.id, itemType: product.itemType, issues: auditFixes, source: 'audit' });
    }

    const decision = classifyAuditFailure(audit.checklist);

    // A failed count is not a capability problem, but it is fixable by telling
    // the next attempt the exact numbers the inspector found: one corrective
    // retry for those, none for a bad source photo.
    const fidelityOnly = !decision.escalate && decision.failedUnfixable.every((c) => FIDELITY_RETRYABLE.includes(c));

    if (!decision.escalate && !fidelityOnly) {
      logEvent('pipeline.escalation_skipped', {
        requestId,
        reason: audit.reason,
        failedChecks: decision.failedUnfixable,
        why: 'source-photo or design-fidelity failure - a stronger model cannot fix this',
      });
      await reshootOrFaithful(audit.reason, audit.checklist, attemptCount, { escalated: false });
      return;
    }

    const correctivePrompt = `${buildEnhancePrompt(enhanceRefs)}

IMPORTANT: A previous attempt at this edit failed quality review for this specific reason:
"${audit.reason}"${audit.originalCounts ? `
The inspector counted the ORIGINAL photo as: ${audit.originalCounts}
The rejected attempt came out as: ${audit.enhancedCounts}
Reproduce the original's counts EXACTLY, element by element - do not add, remove, simplify or "balance" anything, and keep every chain exactly as wide and as many as in the original. If unsure, copy what the original shows.` : ''}
Correct this specific issue while still following every rule above.`;

    escalatedFlag = true;
    logEvent('pipeline.escalated', {
      requestId,
      reason: audit.reason,
      failedChecks: decision.escalate ? decision.failedFixable : decision.failedUnfixable,
      fidelityRetry: fidelityOnly,
      fromModel: MODEL_ENHANCE_DEFAULT,
      toModel: MODEL_ENHANCE_ESCALATED,
    });

    try {
      setJobStage(job.id, 'escalating');
      let retryEnhanced = await runEnhance(MODEL_ENHANCE_ESCALATED, 'enhance-escalated', correctivePrompt, enhanceRefs);
      attemptCount = 2;

      if (retryEnhanced) {
        retryEnhanced = await whiten(retryEnhanced);
        lastRender = retryEnhanced;
        setJobStage(job.id, 'auditing');
        // Stronger grader for the re-audit: this is the last gate before a
        // photo ships, and both passes have already been paid for.
        const retryAudit = await runAudit('audit-strong', retryEnhanced.imageBase64, retryEnhanced.mimeType);
        logEvent('pipeline.audit_verdict', {
          requestId,
          attempt: 2,
          auditModel: retryAudit.gradedBy,
          overallPass: retryAudit.overallPass,
          reason: retryAudit.reason,
          checklist: retryAudit.checklist,
          modelClaimedPass: retryAudit.modelClaimedPass,
          verdictDisagreed: retryAudit.verdictDisagreed,
        });

        for (const [check, ok] of Object.entries(retryAudit.checklist)) if (!ok) failedChecksSeen.add(check);
        if (retryAudit.overallPass) {
          enhanced = retryEnhanced;
          audit = retryAudit;
          modelUsed = MODEL_ENHANCE_ESCALATED;
        } else {
          await reshootOrFaithful(retryAudit.reason, retryAudit.checklist, attemptCount);
          return;
        }
      } else {
        await reshootOrFaithful(audit.reason, audit.checklist, attemptCount);
        return;
      }
    } catch (err) {
      // The escalation model being withdrawn is a specific, foreseeable
      // failure (it is a *-preview model) and must not look like a bad photo.
      // Flagging it as failed rather than needs_reshoot keeps staff from
      // rephotographing perfectly good pieces while an admin fixes the model.
      if (isModelNotFoundError(err)) {
        logEvent('pipeline.escalation_model_missing', { requestId, model: MODEL_ENHANCE_ESCALATED, error: debugDetail(err) });
        const reason = `The escalation model "${MODEL_ENHANCE_ESCALATED}" is unavailable. An admin needs to update it - this is not a problem with the photo.`;
        reportBlockingIssue('escalation_model_missing', reason);
        finish('failed', { reason });
        setProductStatus(product.id, 'failed');
        completeJob(job.id, 'failed', { reason: 'escalation_model_missing' });
        return;
      }
      console.error('Escalated retry failed:', (err as Error)?.message || err);
      await reshootOrFaithful(audit.reason, audit.checklist, attemptCount);
      return;
    }
  }

  const transparent = await extractForReview(enhanced);
  if (!transparent) return;
  // --- Success: persist the processed image and hand it to a human ---
  const processedPhoto = saveImage({
    productId: product.id,
    kind: 'processed',
    data: transparent,
    mimeType: 'image/png',
    source: 'upload',
  });

  clearBlockingIssue();
  await attachCutOut();
  await indexProduct(product.id, 'studio');
  // Say so when the strong checker was asked for but its daily allowance was gone: the reviewer
  // should look harder at a picture only the basic checker has seen.
  const basicOnly = proFirstAudit && audit.gradedBy === MODEL_AUDIT;
  const shownReason = basicOnly ? `Only the basic checker looked at this (the strong checker's daily allowance was used up) - look closely at the hook, chain and counts. ${audit.reason}` : audit.reason;
  finish('awaiting_review', { reason: shownReason, checklist: audit.checklist, modelUsed, attemptCount });
  setProductStatus(product.id, 'awaiting_review');
  completeJob(job.id, 'succeeded', {
    processedPhotoId: processedPhoto.id,
    modelUsed,
    attemptCount,
    reason: shownReason,
  });

  // Catalogue copy is not written here: it is written once, after approval (queue/copyQueue.ts).
}

// ---------------------------------------------------------------------------
// Catalogue copy. Runs against the PROCESSED photo, as in v1.
// ---------------------------------------------------------------------------

async function runCopyJob(job: Job, workerId: string): Promise<void> {
  const product = getProduct(job.productId);
  if (!product) {
    failJob(job.id, 'Product no longer exists.', false);
    return;
  }

  // The ORIGINAL photo: the studio render can carry the AI's mistakes, and copy
  // written from it would describe those instead of the real piece.
  const photo = getLatestPhoto(product.id, 'original') || getLatestPhoto(product.id, 'processed');
  if (!photo || !imageExists(photo)) {
    failJob(job.id, 'No photo available to write copy from.', false);
    return;
  }

  const startedAt = Date.now();
  let copyCostUsd = 0;
  setJobStage(job.id, 'writing_copy');

  try {
    const ai = getGeminiClient();
    const copy = await withTransientRetry(
      () =>
        generateCopy(ai, readImageBase64(photo), photo.mimeType, {
          itemType: product.itemType,
          purity: product.purity,
          gender: product.gender,
          size: product.size,
          weight: product.netWeightGrams || product.grossWeightGrams,
          categoryLine: describeItemType(product.itemType).line,
          categoryNotes: describeItemType(product.itemType).notes,
          nameRules: describeNameRules(product.itemType, { purity: product.purity, weight: product.netWeightGrams || product.grossWeightGrams, size: product.size }),
          // Staff's own tags first, then what the AI saw.
          tags: [...new Set([...product.tags, ...product.aiTags])],
          staffNote: product.staffNote,
        }, (usage) => {
          if (!usage) return;
          const cost = estimateCostUsd(MODEL_COPY, usage);
          copyCostUsd += cost ?? 0;
          logEvent('pipeline.token_usage', {
            productId: product.id,
            stage: 'copy',
            model: MODEL_COPY,
            promptTokens: usage.promptTokens,
            candidatesTokens: usage.candidatesTokens,
            thoughtsTokens: usage.thoughtsTokens,
            totalTokens: usage.totalTokens,
            estimatedCostUsd: cost === null ? undefined : Number(cost.toFixed(5)),
          });
        }),
      2
    );

    if (!copy) {
      logEvent('copy.generated', {
        productId: product.id,
        workerId,
        success: false,
        latencyMs: Date.now() - startedAt,
        errorType: 'no_usable_copy',
      });
      failJob(job.id, 'The model did not return usable copy.', true);
      return;
    }

    applyGeneratedCopy(product.id, copy, copyCostUsd);

    logEvent('copy.generated', {
      productId: product.id,
      workerId,
      itemType: product.itemType,
      purity: product.purity,
      success: true,
      latencyMs: Date.now() - startedAt,
      nameLength: copy.name.length,
      descriptionLength: copy.description.length,
      // Tracked so drift off the SEO character limits (metaTitle > 60,
      // metaDescription > 160) shows up as a trend rather than being caught
      // by someone eyeballing one product.
      hasSeoFields: Boolean(copy.metaTitle && copy.metaDescription),
      metaTitleLength: copy.metaTitle.length || null,
      metaDescriptionLength: copy.metaDescription.length || null,
      estimatedCostUsd: Number(copyCostUsd.toFixed(5)),
    });

    completeJob(job.id, 'succeeded', { name: copy.name });
  } catch (err) {
    logEvent('copy.generated', {
      productId: product.id,
      workerId,
      success: false,
      latencyMs: Date.now() - startedAt,
      errorMessage: debugDetail(err),
    });
    // Copy is a nice-to-have: a product with a photo and no description is
    // still exportable, so this never moves the product itself to failed.
    failJob(job.id, debugDetail(err), isTransientError(err));
  }
}
