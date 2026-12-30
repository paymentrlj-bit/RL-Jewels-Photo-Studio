// Prompts for the website catalogue: extra product angles, the photo worn by a
// model, and the check that compares each picture with the store's own photos.
//
// The one rule behind all of them: the photos the store took are the only
// source of truth about the piece. A new camera angle may change the viewpoint,
// never the jewellery.

import type { Product } from '../db/products';
import type { CatalogueView, ModelWho } from '../catalog/catalogueViews';
import { describeItemType, parseLengthInches, resolveCategory, setPieces } from '../catalog/taxonomy';
import { buildFixBlock } from '../catalog/fixes';
import { buildStaffTagsBlock } from '../catalog/tags';

export interface CatalogueSource {
  /** What the picture shows, e.g. "main photo", "Side profile". */
  label: string;
  /** 'store' = taken by the store. 'approved' = made here and approved by a manager. */
  origin: 'store' | 'approved';
}

function normalized(itemType: string): string {
  return ` ${itemType.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
}

/**
 * What staff have had to send pieces of this style back for. Named one by one,
 * because a general "keep all details" did not stop them.
 */
export function knownMistakes(itemType: string): string[] {
  const name = normalized(itemType);
  const type = resolveCategory(itemType)?.type ?? '';
  const mistakes: string[] = [];
  if (type === 'Jhumka' || / (jhumka|jhumki|zumka|jumka) /.test(name)) {
    mistakes.push(
      'JHUMKA BEADS AND TASSELS: count the beads or balls around the rim of the bell and every hanging tassel in the source. Draw exactly that many, the same size, in the same places, on each earring.',
      'JHUMKA ENGRAVING: the engraving on the bell and the stud top must be the same pattern as the source, with the same number of repeats. Never smooth it over, simplify it or replace it.',
    );
  }
  const blackBeads = type === 'Mangalsutra' || / (pote|pbb) /.test(name);
  if (blackBeads) {
    mistakes.push(
      'BLACK BEADS: black beads stay black, in the same order, count and grouping between the gold beads. Never turn them gold.',
    );
  }
  if (blackBeads || ['Chain', 'Necklace', 'Haar', 'Mala', 'Bracelet', 'Kayamat'].includes(type) || / bunch /.test(name)) {
    mistakes.push(
      'WHOLE CHAIN: every strand must be complete from end to end. Never clip a strand at the edge of the frame, shorten it, fade it out or merge two strands. Make the piece smaller in the frame instead.',
      'CHAIN PATTERN: keep the exact order in which links, gold beads and other parts repeat along each strand, and the same number of strands.',
      'HOOK: keep the exact hook of the source, at the same end and the same size. Never replace an S hook with another clasp.',
    );
  }
  return mistakes;
}

function factsBlock(product: Product): string {
  const item = describeItemType(product.itemType);
  const inches = parseLengthInches(product.size);
  const facts = [
    `Piece: ${item.line}`,
    item.notes ? `About it: ${item.notes}` : '',
    `Metal: ${product.purity || '22kt'} gold as photographed`,
    product.measuredSize ? `Measured size: ${product.measuredSize}` : '',
    inches ? `Length: ${inches} inches` : product.size ? `Size: ${product.size}` : '',
    product.netWeightGrams || product.grossWeightGrams ? `Weight: ${product.netWeightGrams || product.grossWeightGrams} g` : '',
  ].filter(Boolean);
  return facts.map((f) => `- ${f}`).join('\n') + buildStaffTagsBlock(product.tags, product.staffNote);
}

function sourcesBlock(sources: CatalogueSource[]): string {
  return sources
    .map((s, i) => `- Image ${i + 1}: ${s.label} (${s.origin === 'store' ? "the store's own photo - the truth" : 'an approved catalogue photo of the same piece'})`)
    .join('\n');
}

export function buildIdentityLock(product: Product): string {
  const pieces = setPieces(product.itemType);
  const mistakes = knownMistakes(product.itemType);
  return `IDENTITY LOCK - this is one real, physical piece that a customer will buy. It must be the same piece in every picture:
- Metal: the same metal, colour and finish on each part. Polished stays polished, matte stays matte.
- Stones: the same number of stones, in the same positions, with the same colour, cut and size. The same number and shape of prongs.
- Shape: the same silhouette, thickness and proportions. The same openings and cut-outs.
- Engraving and motifs: the same pattern and the same number of repeats.
- Beads, balls, drops and tassels: the same count, size and spacing.
- Hook, clasp, screw or post: exactly as in the source.
- Number of pieces: exactly as many as in the source${pieces ? ` (${pieces} pieces: the necklace and both earrings)` : ''}.
- Add nothing: no stones, engraving, hallmark, text, logo, extra chain or decoration that the source does not show.
- If the store's photos do not show a part, do not invent a design for it. Keep it plain and hidden by the viewpoint.${mistakes.length ? `\n\nMISTAKES THE STORE HAS HAD TO SEND BACK ON THIS STYLE - do not repeat them:\n${mistakes.map((m) => `- ${m}`).join('\n')}` : ''}`;
}

interface PromptInput {
  product: Product;
  sources: CatalogueSource[];
  /** Counted detail and earlier lessons (already formatted), or ''. */
  extra?: string;
  fixCodes?: string[];
  fixNote?: string;
}

export function buildAnglePrompt(input: PromptInput & { view: CatalogueView }): string {
  return `Photograph this exact piece of jewellery for a website catalogue, from a new camera angle.

THE IMAGES YOU ARE GIVEN:
${sourcesBlock(input.sources)}

THE PIECE:
${factsBlock(input.product)}

CAMERA ANGLE FOR THIS PHOTO - ${input.view.label}:
${input.view.instruction}

${buildIdentityLock(input.product)}

WEBSITE FRAMING - the same for every photo of this piece:
- Pure white background, one soft natural shadow under the piece.
- The piece is centred, sharp all over and complete, with an even margin on all sides.
- No hands, stand, tag, thread, props or text.
- Exactly one photo. Not a collage, and not two views side by side.${input.extra ?? ''}${buildFixBlock(input.fixCodes ?? [], input.fixNote ?? '')}`;
}

/** Always an adult, whatever the piece: children's jewellery is worn by a woman too. */
export function modelPerson(who: ModelWho): string {
  return who === 'male' ? 'an adult Indian man' : 'an adult Indian woman';
}

export function buildModelPrompt(input: PromptInput & { worn: string; who: ModelWho }): string {
  const { product } = input;
  const person = modelPerson(input.who);
  return `Photograph this exact piece of jewellery being worn, for a jewellery website.

THE IMAGES YOU ARE GIVEN:
${sourcesBlock(input.sources)}

THE PIECE:
${factsBlock(product)}

THE PERSON:
- ${person}, about 30 years old and clearly an adult. Never a child or a teenager, even when the piece is made for children.
- Natural skin with real texture and a calm expression. Not a celebrity and not a recognisable person.
- Modestly dressed: ${input.who === 'male' ? 'a plain kurta or shirt' : 'a plain high-neck kurta or blouse with sleeves'} in one solid colour, shoulders, chest and midriff covered. If the piece needs open space, only the neck, ear or hand that wears it is uncovered.
- The piece is ${input.worn}.
- The person wears no other jewellery.

${buildIdentityLock(product)}

TRUE SIZE - as important as the design:
- Use the size and weight above. The piece must look exactly that large against a real adult body, never enlarged to show off detail.
- A necklace or mangalsutra falls at its real length. Small pieces stay small.

THE PHOTO:
- Plain, softly lit warm-grey studio background, natural light, sharp focus on the piece.
- Keep the whole piece inside the middle two thirds of the width, so the photo can also be cropped to a tall phone format.
- One photo. No text, logo, border or collage.${input.extra ?? ''}${buildFixBlock(input.fixCodes ?? [], input.fixNote ?? '')}`;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/** What each check is called on screen when it fails. */
export const CATALOGUE_CHECKS: Record<string, string> = {
  samePiece: 'It does not look like the same piece',
  metalAndFinish: 'The metal colour or finish is different',
  stonesAndProngs: 'Stones or prongs are different',
  beadsAndTassels: 'The beads, balls or tassels are different',
  engravingAndPattern: 'The engraving or pattern is different',
  shapeAndProportions: 'The shape or proportions are different',
  chainComplete: 'The chain is cut off or not complete',
  hookMatches: 'The hook or clasp is different',
  pieceCount: 'The number of pieces is different',
  nothingInvented: 'Something was added that the real piece does not have',
  viewIsRight: 'It is not the view that was asked for',
  trueSize: 'The size on the person does not look real',
  rightModel: 'The person is not the adult model that was asked for, or is not modestly dressed',
};

const MODEL_ONLY = ['trueSize', 'rightModel'];

export function buildCheckPrompt(input: { product: Product; sources: CatalogueSource[]; slot: 'angle' | 'model'; wanted: string; extra?: string }): string {
  const last = input.sources.length + 1;
  return `You compare jewellery photos for a store. Images 1 to ${input.sources.length} show the real piece. Image ${last} is a new picture that must show the same piece from ${input.slot === 'model' ? 'a person wearing it' : 'another angle'}.

${sourcesBlock(input.sources)}

THE PIECE:
${factsBlock(input.product)}

WHAT IMAGE ${last} MUST SHOW: ${input.wanted}
${input.extra ?? ''}
A different viewpoint is expected and is not a mistake. A different piece is. Count the beads, tassels, stones, prongs and strands you can see in both before you answer. For each check answer true (it matches), false (it is wrong) or null (it cannot be seen in one of the pictures). Use null instead of guessing.

Checks:
${Object.entries(CATALOGUE_CHECKS).filter(([k]) => input.slot === 'model' || !MODEL_ONLY.includes(k)).map(([k, v]) => `- ${k}: false when ${v.charAt(0).toLowerCase()}${v.slice(1)}`).join('\n')}

Answer only with JSON: {"checks": {"samePiece": true, ...}, "problems": ["short plain sentence about each mistake, with counts where possible"]}`;
}

export interface CatalogueCheck {
  /** 'unchecked' = the check did not run or gave no usable answer. */
  status: 'passed' | 'flagged' | 'unchecked';
  problems: string[];
  /** Checks that could not be made because the part is not visible. */
  unseen: string[];
}

/** The model's answer, decided here: any single false flags the picture. */
export function readCheck(raw: unknown, slot: 'angle' | 'model'): CatalogueCheck {
  const checks = (raw as { checks?: Record<string, unknown> } | null)?.checks;
  if (!checks || typeof checks !== 'object') {
    return { status: 'unchecked', problems: ['The automatic check gave no answer. Compare it with the real photo yourself.'], unseen: [] };
  }
  const keys = Object.keys(CATALOGUE_CHECKS).filter((k) => slot === 'model' || !MODEL_ONLY.includes(k));
  const failed = keys.filter((k) => checks[k] === false);
  const unseen = keys.filter((k) => checks[k] !== false && checks[k] !== true);
  // The two answers that must be a clear yes: nothing else means much without them.
  const essential = ['samePiece', 'viewIsRight'].filter((k) => checks[k] !== true && !failed.includes(k));
  const said = Array.isArray((raw as { problems?: unknown }).problems)
    ? ((raw as { problems: unknown[] }).problems).filter((p): p is string => typeof p === 'string' && Boolean(p.trim())).map((p) => p.trim().slice(0, 200)).slice(0, 6)
    : [];
  if (failed.length || essential.length) {
    return { status: 'flagged', problems: [...failed.map((k) => CATALOGUE_CHECKS[k]), ...(essential.length ? ['The check was not sure this is the same piece from the right side'] : []), ...said], unseen };
  }
  return { status: 'passed', problems: [], unseen };
}
