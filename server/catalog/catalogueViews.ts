// Which product photos the website catalogue needs for each kind of piece.
//
// Three different views per piece, chosen by family, all framed the same way.
// Views 1 and 2 can be drawn from the main shoot photo. View 3 is the one that
// shows what the main photo hides (a ring's side, a hook, an earring's back):
// it needs a real photo of that side first, because anything else would be the
// AI guessing. When nobody can take that photo there is a close-up instead,
// which shows only what is already visible. Otherwise the close-up is an
// optional fourth photo.

import { defaultGenderFor, familyFor, type ProductFamily } from './taxonomy';

export type AngleSlot = 'angle1' | 'angle2' | 'angle3';
/** 'extra' is an optional fourth photo (the close-up). It never holds up the next step. */
export type MediaSlot = AngleSlot | 'extra' | 'model';

export const ANGLE_SLOTS: AngleSlot[] = ['angle1', 'angle2', 'angle3'];
export const MEDIA_SLOTS: MediaSlot[] = [...ANGLE_SLOTS, 'extra', 'model'];

export function isMediaSlot(value: unknown): value is MediaSlot {
  return MEDIA_SLOTS.includes(value as MediaSlot);
}

export interface CatalogueView {
  code: string;
  /** What staff read. */
  label: string;
  /** What the image model is told. */
  instruction: string;
  /** Set when a real photo of this side is needed first: what to ask staff for. */
  askFor?: string;
}

export interface CataloguePlan {
  views: [CatalogueView, CatalogueView, CatalogueView];
  /** Offered instead of the third view when its photo cannot be taken. */
  closeUp: CatalogueView;
  /** Where the piece is worn, for the model photo. */
  worn: string;
}

const PLANS: Record<ProductFamily, CataloguePlan> = {
  ring: {
    views: [
      { code: 'ring_face', label: 'Ring face', instruction: 'Straight-on view of the ring face: the top of the ring turned squarely to the camera, the band falling away behind it.' },
      { code: 'ring_shoulder', label: 'Three-quarter shoulder', instruction: 'Three-quarter view: the ring stands upright and is turned about 45 degrees, so the face and one shoulder of the band are both visible.' },
      { code: 'ring_profile', label: 'Side profile', instruction: 'True side profile: the ring stands upright and is seen exactly from the side, showing the height of the setting and the thickness of the band.', askFor: 'Take one photo of the ring from the side, standing up, so the band and the height of the top are clear.' },
    ],
    closeUp: { code: 'ring_detail', label: 'Close-up of the top', instruction: 'Close-up of the top of the ring from slightly above, showing stones, prongs and engraving. The whole top is inside the frame. Show only what the source photos show.' },
    worn: 'worn on one finger of a relaxed hand held near the collarbone, the ring face towards the camera and fully visible',
  },
  earring: {
    views: [
      { code: 'ear_front', label: 'Pair, front', instruction: 'Both earrings side by side, hanging straight, seen exactly from the front, evenly spaced. Exactly the number of earrings in the source.' },
      { code: 'ear_quarter', label: 'Pair, three-quarter', instruction: 'Both earrings hanging side by side, each turned about 40 degrees, so the depth and curve of the body is visible.' },
      { code: 'ear_back', label: 'Side and hook', instruction: 'The earrings seen from the side, showing the depth of the body and the exact post, hook or screw at the back.', askFor: 'Take one photo of an earring from the side, with the hook or screw at the back clearly visible.' },
    ],
    closeUp: { code: 'ear_detail', label: 'Close-up of one earring', instruction: 'Close-up of one earring from the front, top to bottom inside the frame including every hanging bead, ball or tassel. Show only what the source photos show.' },
    worn: 'worn in the ears, hair swept back, face turned about 30 degrees so that one whole earring is clearly visible from the top to its lowest drop',
  },
  neckpiece: {
    views: [
      { code: 'neck_full', label: 'Full piece, front', instruction: 'The whole piece laid in its natural open curve and seen straight from the front, end to end, with both ends and the hook inside the frame.' },
      { code: 'neck_quarter', label: 'Three-quarter', instruction: 'The whole piece in its natural curve, seen from about 40 degrees to one side and slightly above, so the thickness of the links and centre is visible. Nothing is cropped.' },
      { code: 'neck_clasp', label: 'Hook and chain ends', instruction: 'Close view of the hook and both chain ends, showing the exact hook and link pattern of this piece.', askFor: 'Take one close photo of the hook and the two chain ends.' },
    ],
    closeUp: { code: 'neck_detail', label: 'Close-up of the centre', instruction: 'Close-up of the centre or pendant from the front, with the links on each side running out of the frame naturally. Show only what the source photos show.' },
    worn: 'worn around the neck over a plain neckline, falling at its real length, with the whole front of the piece visible and not covered by hair or clothing',
  },
  mangalsutra: {
    views: [
      { code: 'mangal_full', label: 'Full length, front', instruction: 'The whole mangalsutra from end to end in its natural long curve, seen straight from the front, with every strand, both ends and the hook inside the frame. Make the piece smaller rather than cropping any of it.' },
      { code: 'mangal_quarter', label: 'Three-quarter', instruction: 'The whole mangalsutra seen from about 40 degrees to one side and slightly above, every strand still separate and complete, nothing cropped.' },
      { code: 'mangal_clasp', label: 'Hook and strand ends', instruction: 'Close view of the hook and the place where the strands join, showing the exact hook and bead pattern of this piece.', askFor: 'Take one close photo of the hook and the place where the strands join.' },
    ],
    closeUp: { code: 'mangal_detail', label: 'Close-up of the centre', instruction: 'Close-up of the pendant or centre section from the front, showing the exact order of black and gold beads. Show only what the source photos show.' },
    worn: 'worn around the neck over a plain neckline, falling at its real length, every strand and the whole pendant visible and not covered by hair or clothing',
  },
  wrist: {
    views: [
      { code: 'wrist_front', label: 'Front', instruction: 'The piece seen straight from the front with its main design facing the camera, complete inside the frame. Exactly the number of pieces in the source.' },
      { code: 'wrist_quarter', label: 'Three-quarter', instruction: 'The piece seen from about 40 degrees above and to one side, so the opening and the thickness are visible.' },
      { code: 'wrist_side', label: 'Side or hook', instruction: 'The piece seen from the side, showing its exact width, its edge pattern and its hook, screw or joint.', askFor: 'Take one photo of the piece from the side, with the hook, screw or joint clearly visible.' },
    ],
    closeUp: { code: 'wrist_detail', label: 'Close-up of the design', instruction: 'Close-up of the main design from the front. Show only what the source photos show.' },
    worn: 'worn on the wrist of a relaxed forearm held across the body, the main design towards the camera and fully visible',
  },
  nose: {
    views: [
      { code: 'nose_front', label: 'Front', instruction: 'The nose piece seen exactly from the front, large and complete in the frame.' },
      { code: 'nose_quarter', label: 'Three-quarter', instruction: 'The nose piece turned about 45 degrees, so the height of the setting is visible.' },
      { code: 'nose_side', label: 'Side and wire', instruction: 'The nose piece seen from the side, showing its exact wire, post or screw.', askFor: 'Take one photo of the nose piece from the side, with the wire or screw clearly visible.' },
    ],
    closeUp: { code: 'nose_detail', label: 'Close-up of the top', instruction: 'Close-up of the stones and prongs from the front. Show only what the source photos show.' },
    worn: 'worn on the nose, face turned about 30 degrees towards the side that carries it, the piece fully visible at its real small size',
  },
  other: {
    views: [
      { code: 'front', label: 'Front', instruction: 'The whole piece seen straight from the front, complete inside the frame.' },
      { code: 'quarter', label: 'Three-quarter', instruction: 'The whole piece turned about 40 degrees, so its depth is visible. Nothing is cropped.' },
      { code: 'side', label: 'Side or back', instruction: 'The piece seen from the side, showing its exact thickness, joints and fittings.', askFor: 'Take one photo of the piece from the side or back, showing its thickness and fittings.' },
    ],
    closeUp: { code: 'detail', label: 'Close-up of the design', instruction: 'Close-up of the main design from the front. Show only what the source photos show.' },
    worn: 'worn or held the way this kind of piece is traditionally used, fully visible',
  },
};

export function cataloguePlanFor(itemType: string | undefined): CataloguePlan {
  return PLANS[familyFor(itemType) ?? 'other'];
}

/** The three views for a piece, with the close-up swapped in when staff chose it. */
export function catalogueViewsFor(itemType: string | undefined, angle3Choice?: string | null): Record<AngleSlot, CatalogueView> {
  const plan = cataloguePlanFor(itemType);
  return {
    angle1: plan.views[0],
    angle2: plan.views[1],
    angle3: angle3Choice === plan.closeUp.code ? plan.closeUp : plan.views[2],
  };
}

// ---------------------------------------------------------------------------
// Who wears it
// ---------------------------------------------------------------------------

export type ModelWho = 'female' | 'male';

export interface ModelChoice {
  who: ModelWho;
  /** Why, so that staff can see when nothing on the piece says it. */
  from: 'manager' | 'gents' | 'ladies' | 'kids' | 'not_marked';
}

const GENTS = / (gents|gent|jents|gentlemen|men|mens|man|male) /;
const LADIES = / (ladies|lady|women|womens|woman|female) /;
const KIDS = / (kids|kid|child|children|baby|boys|boy|girls|girl) /;

/**
 * Gents jewellery on a man, ladies jewellery on a woman, always an adult.
 * The words on the piece and its tags come before the gender field, because a
 * ring or bangle is saved as women's unless somebody changes it.
 */
export function modelFor(piece: { itemType: string; gender: string; tags: string[] }, chosen = ''): ModelChoice {
  if (chosen === 'female' || chosen === 'male') return { who: chosen, from: 'manager' };
  const plain = (text: string) => ` ${text.toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z]+/g, ' ').trim()} `;
  const words = [piece.itemType, ...piece.tags].map(plain).join('|');
  const field = plain(piece.gender);
  // Children's jewellery is never shown on a child.
  if (KIDS.test(words) || KIDS.test(field)) return { who: 'female', from: 'kids' };
  const gents = GENTS.test(words);
  const ladies = LADIES.test(words);
  if (gents !== ladies) return gents ? { who: 'male', from: 'gents' } : { who: 'female', from: 'ladies' };
  if (GENTS.test(field)) return { who: 'male', from: 'gents' };
  if (LADIES.test(field)) return { who: 'female', from: 'ladies' };
  const usual = defaultGenderFor(piece.itemType);
  if (usual === "men's") return { who: 'male', from: 'gents' };
  return { who: 'female', from: usual === "women's" ? 'ladies' : 'not_marked' };
}
