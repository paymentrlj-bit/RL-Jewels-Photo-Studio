// What is this piece? One independent look at the original photo, by the strong
// model, answering a single narrow question: which kind of product is this, and
// how many separate pieces are there. It exists because the form can be wrong
// (a "Patti Pot" was once rendered as earrings) and nothing before it ever
// checked the form against the photo.
//
// The answer is used three ways: staff are asked for another photo when it
// disagrees with the form, the audit is told what the original really is, and
// the risk score notes a piece the model was unsure about.
import type { GoogleGenAI } from '@google/genai';
import { MODEL_AUDIT, type TokenUsage } from './client';
import { callJson } from './inventory';
import { cleanTags } from '../catalog/tags';
import { FAMILY_LABEL, PRODUCT_FAMILIES, familyFor, setPieces, type ProductFamily } from '../catalog/taxonomy';

export interface PieceIdentity {
  family: ProductFamily;
  /** The model's own words, e.g. "long mangalsutra with a patti and black-bead strands". */
  description: string;
  /** Separate physical pieces in the photo: a pair of earrings is 2, a necklace set may be 3. */
  pieceCount: number | null;
  hasBlackBeads: boolean;
  /** Short design tags the AI saw ("patti", "meena"), learned into the category's tag list on approval. */
  tags: string[];
  confidence: 'high' | 'medium' | 'low';
  /**
   * Overall size in cm, read off the 1 cm grid of the green A3 cutting mat the
   * studio shoots on. Null when the photo is not on the mat (nothing to measure
   * against) or the model gave a value no piece on a 45 x 30 cm mat could have.
   */
  measuredCm?: { length: number; width: number } | null;
}

const IDENTITY_TIMEOUT_MS = 30_000;

/** The mat is 45 x 30 cm: nothing lying on it can measure more, or less than a few mm. */
const MAT_LONG_SIDE_CM = 45;
const MIN_MEASURE_CM = 0.3;

function cm(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < MIN_MEASURE_CM || n > MAT_LONG_SIDE_CM) return null;
  return Math.round(n * 10) / 10;
}

export function parseMeasurement(raw: Record<string, unknown>): PieceIdentity['measuredCm'] {
  if (raw.onCuttingMat !== true) return null;
  const a = cm(raw.lengthCm);
  const b = cm(raw.widthCm);
  if (a === null || b === null) return null;
  // Length is always the longer side.
  return { length: Math.max(a, b), width: Math.min(a, b) };
}

/** "4.2 x 1.8 cm", or '' when nothing was measured. */
export function formatMeasuredSize(m: PieceIdentity['measuredCm']): string {
  return m ? `${m.length} x ${m.width} cm` : '';
}

export function parseIdentity(raw: unknown): PieceIdentity | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const family = String(o.family ?? '').toLowerCase() as ProductFamily;
  if (!PRODUCT_FAMILIES.includes(family)) return null;
  const confidence = o.confidence === 'high' || o.confidence === 'medium' || o.confidence === 'low' ? o.confidence : 'low';
  const count = typeof o.pieceCount === 'number' && Number.isFinite(o.pieceCount) && o.pieceCount > 0 ? Math.round(o.pieceCount) : null;
  return {
    family,
    description: String(o.description ?? '').slice(0, 300),
    pieceCount: count,
    hasBlackBeads: o.hasBlackBeads === true,
    tags: cleanTags(o.tags),
    confidence,
    measuredCm: parseMeasurement(o),
  };
}

export async function identifyPiece(
  ai: GoogleGenAI,
  imageBase64: string,
  mimeType: string,
  extra: { base64: string; mimeType: string }[],
  hint: { itemLine: string; sizeInches: number | null },
  onUsage?: (usage: TokenUsage | null) => void
): Promise<PieceIdentity | null> {
  const prompt = `You are identifying ONE piece of Indian gold jewellery from a counter photo${extra.length ? ' (the other photos show the same piece from other angles)' : ''}.
The staff's form says: ${hint.itemLine}${hint.sizeInches ? `, about ${hint.sizeInches} inches long` : ''}. The form can be wrong - answer from what the PHOTO shows.

Pick the family:
- "earring": anything worn on the ear (jhumka, chandbali, bali, studs/tops, ear chains)
- "neckpiece": gold chain, necklace, haar, choker, mala or pendant WITHOUT a black-bead section
- "mangalsutra": a necklace with strings or sections of small BLACK beads (pote, mangalsutra, tanmani, patti pote, nano pote), usually with vati or a pendant
- "ring", "wrist" (bangle, kada, bracelet, armlet), "nose" (nose pin)
- "other": sets, coins, anklets, waist chains, anything else

A long strand of beads and flat gold pieces hanging in a long loop is a neckpiece or mangalsutra, never earrings, however it is laid out on the counter.

The studio usually lays the piece on a GREEN A3 CUTTING MAT (45 x 30 cm) and shoots straight down. Its white grid squares are exactly 1 cm (every 5th line is thicker), with cm numbers along the edges, diagonal angle lines and small circle/square templates in one corner - all of that is the mat, not the jewellery. If the piece lies on that mat, measure it against the grid: count the 1 cm squares the piece spans, using fractions of a square, along its longest dimension (lengthCm) and across it at the widest point (widthCm), to 0.1 cm. Measure the whole piece as it lies, including any chain or drop; for a pair of earrings measure ONE earring. If the camera was a little tilted, use the nearby grid squares under the piece as the scale. If the piece is not on the mat, set onCuttingMat to false and both sizes to null - never guess a size.

Respond ONLY as JSON:
{"family": "earring|neckpiece|mangalsutra|ring|wrist|nose|other", "description": string, "pieceCount": number, "hasBlackBeads": boolean, "tags": string[], "confidence": "high|medium|low", "onCuttingMat": boolean, "lengthCm": number | null, "widthCm": number | null}
- description: one short line naming what it is and its main parts.
- pieceCount: how many separate physical pieces are in the photo (a pair of earrings is 2; one necklace is 1).
- tags: up to 6 short design tags (1-3 words, lowercase) for features actually visible, in the trade's own words, e.g. "patti", "black beads", "meena", "pearl drops", "flat links", "peacock". Only what you can see.
- confidence: "low" if the photo is too unclear, cropped or ambiguous to be sure of the family.`;
  const parts: object[] = [
    { inlineData: { mimeType, data: imageBase64 } },
    ...extra.map((a) => ({ inlineData: { mimeType: a.mimeType, data: a.base64 } })),
    { text: prompt },
  ];
  return parseIdentity(await callJson(ai, MODEL_AUDIT, parts, IDENTITY_TIMEOUT_MS, onUsage));
}

export interface IdentityVerdict {
  /** 'match' | 'mismatch' (ask for another photo) | 'unsure' (could not tell) | 'unchecked' (form has no family). */
  status: 'match' | 'mismatch' | 'unsure' | 'unchecked';
  /** Staff-facing, plain words. Empty for match/unchecked. */
  message: string;
}

/**
 * Compares the form's category with what the photo shows. A mismatch needs a
 * confident look; a low-confidence look is "unsure", which also asks for
 * another photo rather than guessing either way.
 */
export function compareIdentity(formItemType: string | undefined, identity: PieceIdentity | null): IdentityVerdict {
  if (!identity) return { status: 'unchecked', message: '' };
  const formFamily = familyFor(formItemType);
  if (identity.confidence === 'low') {
    return { status: 'unsure', message: 'The AI could not tell for sure what this piece is from the photo. Add another photo from a different angle, or confirm the category.' };
  }
  // A "set" promises a necklace and both earrings: if the photo shows fewer, ask for them in the picture.
  const promised = setPieces(formItemType);
  if (promised && identity.pieceCount !== null && identity.pieceCount < promised && identity.family !== 'earring') {
    return {
      status: 'mismatch',
      message: `"${formItemType}" is a set - the necklace and both earrings - but the photo shows only ${identity.pieceCount} piece${identity.pieceCount === 1 ? '' : 's'}. Put the earrings next to the necklace and retake the photo.`,
    };
  }
  if (!formFamily || formFamily === 'other' || identity.family === 'other') return { status: 'unchecked', message: '' };
  // Things worn at the neck: the store's own names do not follow the picture. An "attached
  // chain pote" is photographed as a plain gold chain, and a "padak" (pendant) may be a
  // mangalsutra pendant. Asking for another photo for these only cost runs.
  const NECK: string[] = ['neckpiece', 'mangalsutra'];
  if (NECK.includes(formFamily) && NECK.includes(identity.family)) return { status: 'match', message: '' };
  if (formFamily !== identity.family) {
    return {
      status: 'mismatch',
      message: `The form says "${formItemType}" but the photo looks like ${FAMILY_LABEL[identity.family]}. Check the category - or add another photo from a different angle.`,
    };
  }
  return { status: 'match', message: '' };
}
