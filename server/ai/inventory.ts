// Detail inventory: a verified count and description of the piece's fine
// detail, taken BEFORE enhancement and treated as ground truth by both the
// enhance call and the audit.
//
// Why this exists. In the first pilot (35 photos, September 2026) every single
// failed audit was a fine-detail fidelity failure - bead count, engraving,
// chain pattern, drop structure, stone count - and not one was lighting,
// background, white balance or framing. The image model is excellent at the
// studio look and weak at small countable structure, for two reasons this
// module attacks directly:
//
//   1. It sees the whole photo through a limited per-image token budget, so a
//      fringe of seven 40-pixel beads becomes a blur it has to guess at.
//      Cropping those areas at full resolution and sending them alongside the
//      photo gives it the actual pixels.
//   2. Nobody ever told it the numbers. The enhance model was asked to "keep
//      the count" without anyone having counted, and the audit model was asked
//      to compare two downscaled images by eye. Here a stronger reasoning model
//      counts once, from the close-ups, and both downstream calls get the
//      numbers as facts.
//
// Pipeline: detect the intricate regions (cheap spatial model) -> crop them
// locally with sharp (free) -> count and describe from photo + crops (strong
// model). The crops are extra INPUT images, which are billed as input tokens
// and cost a small fraction of the output image - the generated photo is
// still exactly one image, never stitched together from pieces.
//
// Fails open everywhere, like segmentation grounding: any failure here and the
// pipeline behaves exactly as it did before this module existed.

import sharp from 'sharp';
import type { GoogleGenAI } from '@google/genai';
import {
  MODEL_SEGMENT,
  MODEL_INVENTORY,
  SEGMENT_TIMEOUT_MS,
  INVENTORY_TIMEOUT_MS,
  withTransientRetry,
  extractUsage,
  countModelCall,
  generateWithThinkingLimit,
  isDailyQuotaError,
  isRateLimitError,
  MODEL_AUDIT,
  type RetryAttemptInfo,
  type TokenUsage,
} from './client';

// libvips keeps a decoded-image cache and a thread per core by default. On a
// 1 GB server running two pipeline workers, neither is worth the memory.
sharp.cache(false);
sharp.concurrency(1);

// Three is deliberate: enough for the typical intricate areas of one piece
// (a bead fringe, a motif, a chain section) while staying well inside what the
// image models accept as reference inputs alongside the main photo.
export const MAX_DETAIL_REGIONS = 3;
// Long edge of each close-up. A crop smaller than this is sent at its native
// size - upscaling adds no information the model can use.
const CROP_MAX_EDGE = 1024;
// A box covering more than this share of the frame is "the whole piece", which
// defeats the point of a close-up.
const MAX_REGION_AREA = 0.6;

export interface DetailRegion {
  /** [ymin, xmin, ymax, xmax], normalized 0-1000, as Gemini returns boxes. */
  box: [number, number, number, number];
  label: string;
}

export interface ReferenceImage {
  base64: string;
  mimeType: string;
  label: string;
  /**
   * closeup: cropped from the main photo. angle: a separate photo of the same
   * piece from another viewpoint, added by staff when part of it was hidden.
   * The models are told which is which - an angle photo is new information,
   * a close-up is the same pixels made bigger.
   */
  kind: 'closeup' | 'angle';
}

// Extra angle photos per piece. Two is enough to see round the usual
// obstructions (a tag, the other earring, the stand) without turning one
// product into a photo shoot.
export const MAX_ANGLE_PHOTOS = 2;

export interface InventoryElement {
  feature: string;
  count: number | null;
  countConfidence: 'high' | 'medium' | 'low';
  shape: string;
  colorMaterial: string;
  arrangement: string;
}

export interface DetailInventory {
  elements: InventoryElement[];
  chainStrands: number | null;
  chainLinkStyle: string | null;
  surfaceFinish: string | null;
  naturalOrientation: string | null;
  proportions: string | null;
  referenceScale: { present: boolean; measurements: string | null };
}

/** What is cached per image: small JSON only, never image data. */
export interface InventoryAnalysis {
  /** Only the regions that were actually cropped and shown to the counter. */
  regions: DetailRegion[];
  inventory: DetailInventory;
  /** The model that really did the counting (the lighter one stands in when Pro's daily allowance is gone). */
  countedBy?: string;
}

export interface InventoryItemContext {
  /** From describeItemType(): resolved trade category plus the tag name. */
  itemLine: string;
  itemNotes: string | null;
  purity: string;
}

// ---------------------------------------------------------------------------
// Parsing - pure, so the defensive handling of model output is testable.
// ---------------------------------------------------------------------------

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 400) : null;
}

function num(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export function parseDetailRegions(raw: unknown): DetailRegion[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { regions?: unknown })?.regions)
      ? (raw as { regions: unknown[] }).regions
      : [];

  const regions: DetailRegion[] = [];
  for (const entry of list) {
    const box = (entry as { box_2d?: unknown })?.box_2d;
    if (!Array.isArray(box) || box.length !== 4 || !box.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    const [ymin, xmin, ymax, xmax] = (box as number[]).map((v) => clamp(v, 0, 1000));
    if (ymax <= ymin || xmax <= xmin) continue;
    if (((ymax - ymin) * (xmax - xmin)) / 1_000_000 > MAX_REGION_AREA) continue;
    regions.push({ box: [ymin, xmin, ymax, xmax], label: str((entry as { label?: unknown }).label) || 'detail area' });
    if (regions.length === MAX_DETAIL_REGIONS) break;
  }
  return regions;
}

/** The model sometimes wraps its one answer in a list: take the object inside. */
export function unwrapObject(raw: unknown): unknown {
  return Array.isArray(raw) ? raw.find((x) => x && typeof x === 'object' && !Array.isArray(x)) ?? null : raw;
}

export function parseInventory(raw: unknown): DetailInventory | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;

  const elements: InventoryElement[] = [];
  for (const e of Array.isArray(r.elements) ? r.elements : []) {
    const feature = str((e as Record<string, unknown>)?.feature);
    if (!feature) continue;
    const el = e as Record<string, unknown>;
    const confidence = el.countConfidence;
    elements.push({
      feature,
      count: num(el.count),
      countConfidence: confidence === 'high' || confidence === 'low' ? confidence : 'medium',
      shape: str(el.shape) || '',
      colorMaterial: str(el.colorMaterial) || '',
      arrangement: str(el.arrangement) || '',
    });
    if (elements.length === 12) break;
  }

  const scale = (r.referenceScale || {}) as Record<string, unknown>;
  return {
    elements,
    chainStrands: num(r.chainStrands),
    chainLinkStyle: str(r.chainLinkStyle),
    surfaceFinish: str(r.surfaceFinish),
    naturalOrientation: str(r.naturalOrientation),
    proportions: str(r.proportions),
    referenceScale: { present: scale.present === true, measurements: str(scale.measurements) },
  };
}

/** Pixel rectangle for a normalized box, padded so the detail has context. */
export function paddedPixelBox(
  box: DetailRegion['box'],
  width: number,
  height: number
): { left: number; top: number; width: number; height: number } {
  const [ymin, xmin, ymax, xmax] = box;
  // 15% of the box on each side, but never less than 2% of the frame - a
  // bead fringe cropped flush to its edge loses the metal it hangs from,
  // which is exactly the context needed to count it correctly.
  const padX = Math.max((xmax - xmin) * 0.15, 20);
  const padY = Math.max((ymax - ymin) * 0.15, 20);
  const left = Math.floor((clamp(xmin - padX, 0, 1000) / 1000) * width);
  const top = Math.floor((clamp(ymin - padY, 0, 1000) / 1000) * height);
  const right = Math.min(Math.ceil((clamp(xmax + padX, 0, 1000) / 1000) * width), width);
  const bottom = Math.min(Math.ceil((clamp(ymax + padY, 0, 1000) / 1000) * height), height);
  return { left, top, width: Math.max(right - left, 0), height: Math.max(bottom - top, 0) };
}

// ---------------------------------------------------------------------------
// Cropping
// ---------------------------------------------------------------------------

export async function cropDetailRegions(
  image: Buffer,
  regions: DetailRegion[]
): Promise<{ region: DetailRegion; crop: ReferenceImage }[]> {
  if (regions.length === 0) return [];

  // Keep one decoded RGB frame for typical phone uploads (at most 15 MB).
  // Larger sources stay compressed between crops to bound worker memory.
  const meta = await sharp(image).metadata();
  const useRaw = meta.width * meta.height <= 5_000_000;
  const oriented = useRaw
    ? await sharp(image).rotate().toColourspace('srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true })
    : meta.orientation && meta.orientation !== 1
      ? await sharp(image).rotate().toBuffer({ resolveWithObject: true })
      : { data: image, info: meta };
  const { width, height } = oriented.info;
  const input = useRaw ? { raw: { width, height, channels: 3 as const } } : {};

  const out: { region: DetailRegion; crop: ReferenceImage }[] = [];
  for (const region of regions) {
    const rect = paddedPixelBox(region.box, width, height);
    if (rect.width < 16 || rect.height < 16) continue;
    const data = await sharp(oriented.data, input)
      .extract(rect)
      .resize({ width: CROP_MAX_EDGE, height: CROP_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
    out.push({ region, crop: { base64: data.toString('base64'), mimeType: 'image/jpeg', label: region.label, kind: 'closeup' } });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The two model calls. Both throw on API errors (so withTransientRetry can
// retry, and so a failure is never cached) and fail soft on odd output.
// ---------------------------------------------------------------------------

/** What came back, for when the answer was not usable: why it stopped, how long it was, how it began. */
export interface JsonCallMeta {
  finishReason?: string;
  blockReason?: string;
  textLength?: number;
  sample?: string;
}

export async function callJson(
  ai: GoogleGenAI,
  model: string,
  parts: object[],
  timeoutMs: number,
  onUsage?: (usage: TokenUsage | null) => void,
  meta?: JsonCallMeta
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  let hard: ReturnType<typeof setTimeout> | undefined;
  try {
    countModelCall(model);
    // The abort signal alone has been seen to leave a call hanging, so the
    // call is also raced against a hard timer.
    const response = await Promise.race([
      generateWithThinkingLimit(ai, {
        model,
        contents: { parts } as never,
        config: { responseMimeType: 'application/json', abortSignal: controller.signal },
      }),
      new Promise<never>((_, reject) => {
        hard = setTimeout(() => reject(new Error('This operation was aborted (no answer from the model)')), timeoutMs + 5000);
      }),
    ]);
    onUsage?.(extractUsage(response));
    const text = response.text?.trim() || '';
    if (meta) {
      meta.finishReason = String(response.candidates?.[0]?.finishReason ?? '');
      meta.blockReason = String((response as { promptFeedback?: { blockReason?: string } }).promptFeedback?.blockReason ?? '');
      meta.textLength = text.length;
      meta.sample = text.slice(0, 160);
    }
    // Not JSON (cut off, or prose): the caller treats it like an empty answer and says why.
    try {
      return JSON.parse(text || 'null');
    } catch (err) {
      if (!meta) throw err;
      return null;
    }
  } finally {
    clearTimeout(timeout);
    if (hard) clearTimeout(hard);
  }
}

export async function detectDetailRegions(
  ai: GoogleGenAI,
  imageBase64: string,
  mimeType: string,
  item: InventoryItemContext,
  onUsage?: (usage: TokenUsage | null) => void
): Promise<DetailRegion[]> {
  const prompt = `This photo shows one jewelry piece: ${item.itemLine}.
Find up to ${MAX_DETAIL_REGIONS} areas of the piece where the design detail is small and intricate enough to be easily miscounted or simplified when the piece is redrawn: clusters, rows or fringes of small beads, balls or tassels; granulation; rows or halos of small stones; black-bead sections; sections of chain or mesh whose link pattern is hard to see at full-photo size; engravings, carved or filigree motifs, enamel work.
For a long strand (mangalsutra, haar, mala, chain with pendant), choose the pendant or centre piece, one stretch of the strand where the bead or piece types alternate, and the end stones or clasp - not the whole strand.
Prefer areas with small countable elements. Keep each box tight around that detail - never the whole piece, never plain smooth metal, never a price tag, hand, stand or background. If the piece is a matching pair (e.g. two earrings), choose the area on only one of them unless the two genuinely differ.
Output a JSON list, most intricate first: [{"box_2d": [ymin, xmin, ymax, xmax], "label": "short description, e.g. 'bead fringe along the base of the left jhumka'"}]. Coordinates normalized 0-1000. Output [] if the piece has no such detail.`;

  let parsed: unknown;
  try {
    parsed = await callJson(ai, MODEL_SEGMENT, [{ inlineData: { mimeType, data: imageBase64 } }, { text: prompt }], SEGMENT_TIMEOUT_MS, onUsage);
  } catch (err) {
    // Unparseable output is not worth a retry - carry on with no close-ups,
    // the count still runs on the full photo. API errors still propagate.
    if (err instanceof SyntaxError) return [];
    throw err;
  }
  return parseDetailRegions(parsed);
}

export async function countDetails(
  ai: GoogleGenAI,
  imageBase64: string,
  mimeType: string,
  refs: ReferenceImage[],
  item: InventoryItemContext,
  onUsage?: (usage: TokenUsage | null) => void,
  /** Told which model answered, and given a usage recorder priced for it when it was the stand-in. */
  fallback?: { onUsage?: (usage: TokenUsage | null) => void; used?: { model?: string } }
): Promise<DetailInventory> {
  const closeUps = describeRefs(refs, 2, 'IMAGE');

  const prompt = `You are a jewelry inspector writing a precise inventory of ONE physical piece, so that an image editor can reproduce it exactly and a quality inspector can check the result against it.
Item: ${item.purity} gold ${item.itemLine}.${item.itemNotes ? `\nAbout this category: ${item.itemNotes}` : ''}
IMAGE 1 is the full counter photo.${closeUps}

Rules:
- Wherever a close-up covers an area, count from the close-up - it shows far more detail than IMAGE 1.
- Photos from another angle show the SAME single piece. Use them to count anything hidden or unclear in IMAGE 1, but never add the views together: an element seen in two photos is one element.
- On a long strand, record the REPEATING SEQUENCE (e.g. "3 black beads, 1 gold patti, repeat") and how many times it repeats, plus the centrepiece and each end separately. Two stones at the two ends of a strand are separate elements: record the colour of each.
- Count literally, one element at a time. Do not estimate, round, or assume symmetry: if two sides of a pair differ, record both.
- If part of a group is hidden (behind a finger, a tag, the other earring, or out of frame), set countConfidence to "low" and say what is hidden in "arrangement", rather than guessing the hidden part.
- Record colour and material exactly as seen: black beads are black beads, enamel is enamel (name its colours), white stones are white stones - never describe any of them as plain gold.
- Record shape exactly: a flat disc with a carved centre is not a ball; an open filigree bail is not a solid carved bail.
- Ignore price tags, display stands, hands, the background and hallmark stamps (e.g. 916) - do not list any of them. A ruler or measuring scale, if present, is a measuring aid: record what it measures under referenceScale, never as part of the piece. The studio usually shoots on a green A3 cutting mat (45 x 30 cm) with a white 1 cm grid, cm numbers, diagonal angle lines and small circle/square templates printed on it: all of that is background - never count a grid line, angle line or template circle as a chain, wire or bead. The mat IS a reference scale: set referenceScale.present to true and, counting 1 cm grid squares, record the piece's overall length and width in cm (e.g. "overall 4.2 cm long x 1.8 cm wide; drop 2.5 cm").

Respond ONLY as JSON:
{
  "elements": [{"feature": string, "count": number | null, "countConfidence": "high" | "medium" | "low", "shape": string, "colorMaterial": string, "arrangement": string}],
  "chainStrands": number | null,
  "chainLinkStyle": string | null,
  "surfaceFinish": string,
  "naturalOrientation": string,
  "proportions": string,
  "referenceScale": {"present": boolean, "measurements": string | null}
}
Field guide:
- elements: every countable or design-defining feature - bead fringes, stones, motifs, drops, tassels, panels, cages, black-bead sections. Example: {"feature": "bead fringe along the base of each jhumka bell", "count": 7, "countConfidence": "high", "shape": "round balls", "colorMaterial": "plain polished gold", "arrangement": "single evenly spaced row, 7 on each earring"}. Use count null only for things that are genuinely not countable, like a continuous texture.
- chainLinkStyle: e.g. "flat hand-made links", "round ball chain", "box chain", "rope chain". null if there is no chain.
- surfaceFinish: each finish and where it is, e.g. "mirror-polished domes on a matte sandblasted background, diamond-cut edges".
- naturalOrientation: e.g. "vertical - hangs from the bail at the top".
- proportions: relative sizes that must be preserved, e.g. "each chain drop is about 2x the height of the pendant body".`;

  const parts: object[] = [
    { inlineData: { mimeType, data: imageBase64 } },
    ...refs.map((c) => ({ inlineData: { mimeType: c.mimeType, data: c.base64 } })),
    { text: prompt },
  ];

  const meta: JsonCallMeta = {};
  if (fallback?.used) fallback.used.model = MODEL_INVENTORY;
  let raw: unknown;
  try {
    raw = await callJson(ai, MODEL_INVENTORY, parts, INVENTORY_TIMEOUT_MS, onUsage, meta);
  } catch (err) {
    // Pro's allowance is gone for now: a count from the lighter model beats no count.
    if (!isDailyQuotaError(err) && !isRateLimitError(err)) throw err;
    if (fallback?.used) fallback.used.model = MODEL_AUDIT;
    raw = await callJson(ai, MODEL_AUDIT, parts, INVENTORY_TIMEOUT_MS, fallback?.onUsage ?? onUsage, meta);
  }
  let inventory = parseInventory(unwrapObject(raw));
  if (!inventory) {
    // About one in four counts came back empty on busy pieces (haars, sets). It is
    // a cheap call next to the picture it protects, so ask once more before giving up.
    try {
      raw = await callJson(ai, MODEL_INVENTORY, parts, INVENTORY_TIMEOUT_MS, onUsage, meta);
    } catch (err) {
      if (!isDailyQuotaError(err) && !isRateLimitError(err)) throw err;
    }
    inventory = parseInventory(unwrapObject(raw));
  }
  if (!inventory) {
    throw new Error(`The inventory model returned no usable inventory (finish=${meta.finishReason || '?'}, block=${meta.blockReason || 'none'}, length=${meta.textLength ?? '?'}, starts: ${JSON.stringify(meta.sample ?? '')}).`);
  }
  return inventory;
}

/**
 * Detect -> crop -> count. Returns the cacheable analysis plus the crops it
 * made, so the caller can reuse them instead of cropping twice.
 */
export async function analyzeDetail(
  ai: GoogleGenAI,
  image: { buffer: Buffer; base64: string; mimeType: string },
  item: InventoryItemContext,
  hooks: {
    deadline: number;
    onAttempt: (stage: string, model: string) => (info: RetryAttemptInfo) => void;
    onUsage?: (stage: string, model: string) => (usage: TokenUsage | null) => void;
  },
  angles: ReferenceImage[] = []
): Promise<{ analysis: InventoryAnalysis; crops: ReferenceImage[] }> {
  const regions = await withTransientRetry(
    () => detectDetailRegions(ai, image.base64, image.mimeType, item, hooks.onUsage?.('inventory-detect', MODEL_SEGMENT)),
    2,
    hooks.deadline,
    hooks.onAttempt('inventory-detect', MODEL_SEGMENT)
  );

  let cropped: { region: DetailRegion; crop: ReferenceImage }[] = [];
  try {
    cropped = await cropDetailRegions(image.buffer, regions);
  } catch (err) {
    // An image sharp cannot decode still gets a full-photo count.
    console.warn('[inventory] cropping failed, counting from the full photo only:', (err as Error).message);
  }
  const crops = cropped.map((c) => c.crop);

  const used: { model?: string } = {};
  const inventory = await withTransientRetry(
    () => countDetails(ai, image.base64, image.mimeType, [...crops, ...angles], item, hooks.onUsage?.('inventory-count', MODEL_INVENTORY), { onUsage: hooks.onUsage?.('inventory-count', MODEL_AUDIT), used }),
    2,
    hooks.deadline,
    hooks.onAttempt('inventory-count', MODEL_INVENTORY)
  );

  return { analysis: { regions: cropped.map((c) => c.region), inventory, countedBy: used.model }, crops };
}

// ---------------------------------------------------------------------------
// Prompt blocks
// ---------------------------------------------------------------------------

function inventoryLines(inv: DetailInventory): string[] {
  const lines: string[] = [];
  for (const e of inv.elements) {
    const count = e.count === null ? 'not a countable element' : `exactly ${e.count}`;
    const hidden = e.countConfidence === 'low' ? ' (partly hidden in the photo - reproduce only what is visible, never add to it)' : '';
    const detail = [e.shape, e.colorMaterial, e.arrangement].filter(Boolean).join('; ');
    lines.push(`- ${e.feature}: ${count}${hidden}${detail ? `; ${detail}` : ''}`);
  }
  if (inv.chainStrands !== null || inv.chainLinkStyle) {
    lines.push(`- Chain: ${inv.chainStrands !== null ? `${inv.chainStrands} strand(s)` : 'strand count not determined'}${inv.chainLinkStyle ? `, ${inv.chainLinkStyle}` : ''}`);
  }
  if (inv.surfaceFinish) lines.push(`- Surface finish: ${inv.surfaceFinish}`);
  if (inv.naturalOrientation) lines.push(`- Natural orientation: ${inv.naturalOrientation}`);
  if (inv.proportions) lines.push(`- Proportions: ${inv.proportions}`);
  if (inv.referenceScale.present && inv.referenceScale.measurements) {
    lines.push(`- Measured against the reference scale in the photo: ${inv.referenceScale.measurements}`);
  }
  return lines;
}

export function buildInventoryBlock(inv: DetailInventory): string {
  const lines = inventoryLines(inv);
  if (lines.length === 0) return '';
  return `

VERIFIED DETAIL INVENTORY (a separate inspection of this exact photo, counted from full-resolution close-ups - every line is a fact about the physical piece, not a suggestion):
${lines.join('\n')}
Your output must match every count, shape, colour/material, chain style, finish and proportion above. Keep each area's surface finish distinct as described - do not give the whole piece one uniform shine.`;
}

// Names each reference image by its position in the request, so the model
// knows which inputs are close-ups of the main photo and which are genuinely
// different photos of the piece.
function describeRefs(refs: ReferenceImage[], firstNumber: number, word: string): string {
  if (refs.length === 0) return '';
  const parts = refs.map((r, i) => {
    const n = `${word} ${firstNumber + i}`;
    return r.kind === 'angle'
      ? `${n} is the same piece photographed from another angle`
      : `${n} is a full-resolution close-up cropped from ${word} 1: "${r.label}"`;
  });
  return ` ${parts.join('; ')}.`;
}

export function buildReferenceImagesBlock(refs: ReferenceImage[]): string {
  if (refs.length === 0) return '';
  return `

REFERENCE IMAGES: the first image is the photo to transform. The ${refs.length} image(s) after it show the SAME single piece:${describeRefs(refs, 2, 'image')} Use them only to see detail accurately and to understand parts the first photo hides. They are not separate products and not views to combine side by side: your output must show the single piece from the first image, exactly once.`;
}

export function buildAuditInventoryBlock(inv: DetailInventory, refs: ReferenceImage[]): string {
  const lines = inventoryLines(inv);
  if (lines.length === 0) return '';
  // In the audit, IMAGE 2 is the enhanced result, so references start at 3.
  const closeUps = refs.length ? ` IMAGES 3 onward are references of the original piece:${describeRefs(refs, 3, 'IMAGE')}` : '';
  return `

VERIFIED DETAIL INVENTORY OF IMAGE 1 (counted by a separate inspection from full-resolution close-ups and any other-angle photos).${closeUps}
These numbers are more reliable than anything you can count from the full view of IMAGE 1: copy them into originalCounts, then check IMAGE 2 against every line - count, shape, colour/material, chain style and proportions, not just count. For example: black beads must still be black, flat carved discs must not have become round balls, enamel colours must still be present, a flat hand-made chain must not have become a ball or rope chain, a solid carved bail must not have become an open one.
${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Asking for another angle
// ---------------------------------------------------------------------------

/**
 * Countable elements the inspector could only partly see. These are the
 * likeliest to come back miscounted, so a piece with any of them is worth one
 * more photo before paying for the enhancement - while the piece is still at
 * the counter, not after a failed audit.
 */
export function hiddenElements(inv: DetailInventory): InventoryElement[] {
  // A bead or stone group the inspector could not count at all (count null)
  // is just as hidden as one it counted with low confidence.
  return inv.elements.filter((e) => e.countConfidence === 'low' && (e.count !== null || /bead|stone|drop|pearl|tassel|strand/i.test(e.feature)));
}

// Turns what usually hides a part into what staff should physically do about
// it - "move the tag" beats "take another photo" alone, since the piece
// already looks fine to the person holding it and "from a different angle"
// on its own does not say which way to turn it. Matched against the AI's own
// free-text description of the obstruction (the "arrangement" field), so a
// keyword it never uses just falls through to the generic instruction below.
//
// wholeFrame marks the one case that is not really about a specific hidden
// PART: the whole piece didn't fit in the shot. Naming which small detail
// triggered that ("small beaded spheres between floral motifs: Move the
// camera back...") is just jargon in front of a plain instruction - staff
// don't need to know which bead the AI was looking at to move the camera
// back, and two such findings on one photo used to print the same sentence
// twice. Every other case genuinely is about one part, so naming it stays -
// "turn it over" is more useful when it also says what needs turning.
interface Action { instruction: string; wholeFrame: boolean }

function suggestAction(arrangement: string): Action {
  const text = arrangement.toLowerCase();
  if (/\btag\b|\bstring\b|\blabel\b/.test(text)) {
    return { instruction: 'Move the price tag out of the way and take another photo.', wholeFrame: false };
  }
  if (/\bfinger|\bthumb|\bhand|\bholding/.test(text)) {
    return { instruction: 'Hold it somewhere else, or set it down, and take another photo without a finger over it.', wholeFrame: false };
  }
  if (/other earring|the pair|its pair/.test(text)) {
    return { instruction: 'Photograph this one on its own, not next to its pair.', wholeFrame: false };
  }
  if (/\bback\b|\breverse\b|\bbehind\b|\bunderside\b/.test(text)) {
    return { instruction: 'Turn the piece over and take a photo of the back.', wholeFrame: false };
  }
  if (/out of frame|cut ?off|edge of the photo/.test(text)) {
    return { instruction: 'Move the camera back so the whole piece fits in the photo.', wholeFrame: true };
  }
  return { instruction: 'Turn the piece so this part faces the camera, and take another photo.', wholeFrame: false };
}

export interface AngleRequest {
  /** One line per hidden part: what it is, and what to physically do about it. */
  items: { feature: string; instruction: string }[];
  /** Plain sentences to show staff - deduplicated, framing issues said once. */
  instructions: string[];
  /** The same sentences joined, for anywhere that only has room for plain text. */
  summary: string;
}

export function buildAngleRequest(hidden: InventoryElement[]): AngleRequest {
  const found = hidden.slice(0, 3).map((e) => ({ feature: e.feature, action: suggestAction(e.arrangement || '') }));
  const items = found.map((f) => ({ feature: f.feature, instruction: f.action.instruction }));

  // Dedupe by the sentence staff would actually see: a "whole piece doesn't
  // fit" finding is one instruction no matter how many details triggered it,
  // and even a specific instruction is only worth repeating if it names a
  // different part.
  const instructions: string[] = [];
  const seen = new Set<string>();
  for (const f of found) {
    const line = f.action.wholeFrame ? f.action.instruction : `${f.feature}: ${f.action.instruction}`;
    if (seen.has(line)) continue;
    seen.add(line);
    instructions.push(line);
  }

  return { items, instructions, summary: instructions.join(' ') };
}

// Kept for anywhere that only stores or shows plain text (the audit_reason
// column, an older client). Says what is hidden and what to do about each
// part, then the fallback everyone always has.
export function buildAngleRequestReason(hidden: InventoryElement[]): string {
  const { summary } = buildAngleRequest(hidden);
  return `${summary} Or choose "Process anyway" to send it as it is.`;
}
