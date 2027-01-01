import sharp from 'sharp';

// Choose the screen colour least represented in the actual source. Subtracting
// the two other channels keeps neutral silver, white stones and black enamel.
const screens = [
  { name: 'green (#00ff00)', channel: 1 },
  { name: 'blue (#0000ff)', channel: 2 },
  { name: 'red (#ff0000)', channel: 0 },
];

function dominance(data: Buffer, i: number, channel: number) {
  return data[i + channel] - Math.max(data[i + (channel + 1) % 3], data[i + (channel + 2) % 3]);
}

export async function chooseScreen(source: Buffer) {
  const pixels = await sharp(source).resize({width: 200, height: 200, fit: 'inside'}).toColourspace('srgb').removeAlpha().raw().toBuffer();
  const scores = screens.map(screen => {
    let score = 0;
    for (let i = 0; i < pixels.length; i += 3) score += Math.max(0, dominance(pixels, i, screen.channel) - 24);
    return score;
  });
  return screens[scores.indexOf(Math.min(...scores))];
}

export function screenInstruction(screen: Awaited<ReturnType<typeof chooseScreen>>) {
  return '\nFINAL OUTPUT MATTE: override the white background instructions for this intermediate render. Use flat saturated ' + screen.name + ' everywhere outside the metal, including the complete finger opening and all visible gaps. No floor, reflection, contact shadow, pedestal, white rim or colour spill. Keep the original metal, stones, engraving and enamel colours.';
}

export async function extractScreen(input: Buffer, channel: number) {
  const {data, info} = await sharp(input).toColourspace('srgb').ensureAlpha().raw().toBuffer({resolveWithObject:true});
  let clear = 0, border = 0, clearBorder = 0;
  for (let p = 0; p < info.width * info.height; p++) {
    const i = p * 4;
    const key = dominance(data, i, channel);
    const edge = p < info.width || p >= (info.height-1)*info.width || p % info.width === 0 || p % info.width === info.width-1;
    if (edge) border++;
    if (key >= 100 || data[i+3] === 0) {
      data[i+3] = 0;
      clear++;
      if (edge) clearBorder++;
    } else if (key > 24) {
      data[i+3] = Math.round(data[i+3] * (100-key)/76);
      data[i+channel] -= key - 24;
    }
  }
  if (clearBorder < border * 0.75 || clear === info.width * info.height) throw Error('The model did not supply a clean separation matte.');
  return sharp(data,{raw:{width:info.width,height:info.height,channels:4}}).png().toBuffer();
}
