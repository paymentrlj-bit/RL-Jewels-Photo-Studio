// Free stand-ins for the paid AI pictures (CATALOGUE_MEDIA=test), so every
// screen and rule can be tried without spending anything. They are the store's
// own photo with a large TEST label: nobody can mistake one for a finished
// picture, and config.ts refuses this mode in production.

import sharp from 'sharp';

/** Notes that make the stand-in misbehave on purpose, to see those screens too. */
export const TEST_FAIL_NOTE = 'test fail';
export const TEST_FLAG_NOTE = 'test flag';

const TINTS: Record<string, string> = { angle1: '#ffffff', angle2: '#f4f7fb', angle3: '#fbf6ee', model: '#efe7e1' };

function escapeXml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export async function testPicture(source: Buffer, input: { slot: string; label: string; aspect: '1:1' | '3:4' }): Promise<{ buffer: Buffer; mimeType: string }> {
  const width = 900;
  const height = input.aspect === '3:4' ? 1200 : 900;
  const inner = { width: Math.round(width * 0.8), height: Math.round(height * 0.7) };
  const piece = await sharp(source).rotate().resize({ ...inner, fit: 'inside' }).png().toBuffer();
  const label = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <rect x="0" y="0" width="${width}" height="86" fill="#601b31"/>
      <text x="50%" y="57" text-anchor="middle" font-family="Arial" font-size="38" font-weight="700" fill="#ffffff">TEST - NOT AN AI PICTURE</text>
      <text x="50%" y="${height - 34}" text-anchor="middle" font-family="Arial" font-size="34" fill="#44403c">${escapeXml(input.label)}</text>
    </svg>`
  );
  const buffer = await sharp({ create: { width, height, channels: 3, background: TINTS[input.slot] ?? '#ffffff' } })
    .composite([{ input: piece, gravity: 'centre' }, { input: label, top: 0, left: 0 }])
    .jpeg({ quality: 88 })
    .toBuffer();
  return { buffer, mimeType: 'image/jpeg' };
}
