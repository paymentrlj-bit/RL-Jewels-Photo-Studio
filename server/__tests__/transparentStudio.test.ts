import { describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { transparentStudioPng } from '../imaging/transparentStudio';

describe('transparent studio output', () => {
  it('clears the matte while preserving a bright stone surrounded by gold', async () => {
    const input = await sharp({create:{width:50,height:50,channels:3,background:'white'}})
      .composite([
        {input:{create:{width:30,height:30,channels:3,background:'#b79850'}}},
        {input:{create:{width:8,height:8,channels:3,background:'white'}}},
      ]).png().toBuffer();
    const output = await transparentStudioPng(input);
    const {data,info} = await sharp(output).raw().toBuffer({resolveWithObject:true});
    expect(info.channels).toBe(4);
    expect(data[3]).toBe(0);
    const centre = (25 * 50 + 25) * 4;
    expect([...data.subarray(centre, centre + 4)]).toEqual([255,255,255,255]);
  });
  it('rejects an empty frame', async () => {
    const input = await sharp({create:{width:50,height:50,channels:3,background:'white'}}).png().toBuffer();
    await expect(transparentStudioPng(input)).rejects.toThrow('separated');
  });
});
