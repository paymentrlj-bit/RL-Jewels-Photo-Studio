import sharp from 'sharp';

/** Remove only the near-white matte reachable from the frame perimeter.
 * Enclosed highlights and pearls keep their original RGB and opacity.
 */
export async function transparentStudioPng(input: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(input).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const count = width * height;
  const queue = new Int32Array(count);
  const seen = new Uint8Array(count);
  let head = 0, tail = 0;
  function visit(pixel: number) {
    if (seen[pixel]) return;
    seen[pixel] = 1;
    const i = pixel * 4;
    if (data[i + 3] && Math.min(data[i], data[i + 1], data[i + 2]) < 247) return;
    data[i + 3] = 0;
    queue[tail++] = pixel;
  }
  for (let x = 0; x < width; x++) { visit(x); visit(count - width + x); }
  for (let y = 0; y < height; y++) { visit(y * width); visit((y + 1) * width - 1); }
  while (head < tail) {
    const p = queue[head++];
    if (p % width) visit(p - 1);
    if (p % width < width - 1) visit(p + 1);
    if (p >= width) visit(p - width);
    if (p < count - width) visit(p + width);
  }
  if (tail < count * 0.05 || tail === count) throw new Error('Background could not be separated. Review the source exposure and silhouette.');
  return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}
