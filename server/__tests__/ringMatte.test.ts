import { expect, it } from 'vitest';
import sharp from 'sharp';
import {extractScreen} from '../imaging/ringMatte';

it('clears the enclosed opening and a shaded matte while retaining white silver and black enamel', async () => {
  const render = Buffer.from('<svg width="100" height="100"><rect width="100" height="100" fill="#00ff00"/><ellipse cx="50" cy="85" rx="24" ry="4" fill="#009900"/><circle cx="50" cy="45" r="26" fill="none" stroke="white" stroke-width="10"/><rect x="42" y="14" width="16" height="8" fill="black"/></svg>');
  const png = await extractScreen(render, 1);
  const pixels = await sharp(png).raw().toBuffer();
  const pixel = (x:number,y:number) => [...pixels.subarray((y*100+x)*4,(y*100+x)*4+4)];
  expect(pixel(50,45)[3]).toBe(0);
  expect(pixel(50,85)[3]).toBe(0);
  expect(pixel(24,45)).toEqual([255,255,255,255]);
  expect(pixel(50,18)).toEqual([0,0,0,255]);
});
