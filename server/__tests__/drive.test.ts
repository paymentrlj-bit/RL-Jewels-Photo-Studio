// The Drive export folder layout: (Group, only where categories share a
// merchandising department) -> Category -> (Gender, only where it genuinely
// varies). The raw POS style name is NOT a folder - it made hundreds of
// folders holding one or two photos each. Pure and side-effect-free, unlike the rest of drive.ts
// which makes real network calls - this is the part worth testing.
import { describe, it, expect } from 'vitest';
import { driveFolderSegments } from '../integrations/drive';

describe('driveFolderSegments', () => {
  it('a category with no real gender split and no shared department (Mangalsutra) is just its Category folder', () => {
    expect(driveFolderSegments('Vati Mangalsutra', "women's")).toEqual(['Mangalsutra']);
  });

  it('a category that genuinely spans genders (Ring) gets a gender level, no group', () => {
    expect(driveFolderSegments('Gents Casting Anguthi', "men's")).toEqual(['Ring', "Men's"]);
    expect(driveFolderSegments('Cocktail Ring', "women's")).toEqual(['Ring', "Women's"]);
  });

  it('every ear-worn category lands under one "Tops Category" folder, whatever its own trade name', () => {
    // The real request this guards: a Jhumka, a Chandbali, a Kansakhali and
    // Latkan Tops are different trade categories but the same shopping
    // department - the store wants them found in one place, not four.
    expect(driveFolderSegments('Fancy Zumka 2', "women's")).toEqual(['Tops Category', 'Jhumka']);
    expect(driveFolderSegments('Chandrakanta', "women's")).toEqual(['Tops Category', 'Chandbali']);
    expect(driveFolderSegments('Kansakali Design', "women's")).toEqual(['Tops Category', 'Kansakhali']);
  });

  it('Bajuband, Bracelet and Chain each get their own department, not folded into Bangle/Necklace', () => {
    // Owner's own corrections: Bajuband is not close to a bangle (-> Set
    // Category); Bracelet wanted its own category; Chain wanted its own
    // category rather than sharing with Necklace/Haar/Choker/Mala.
    expect(driveFolderSegments('Bajuband', "women's")[0]).toBe('Set Category');
    expect(driveFolderSegments('Charm Bracelet', "unisex")[0]).toBe('Bracelet Category');
    expect(driveFolderSegments('Nawabi Holo Chain', "unisex")[0]).toBe('Chain Category');
  });

  it('the small odds-and-ends the store\'s own POS "SET" department also groups together share Set Category', () => {
    // Owner's call after seeing their real POS department tree: fold these
    // in too, rather than each sitting alone as its own single-item
    // top-level folder.
    expect(driveFolderSegments('Aakda', 'unisex')[0]).toBe('Set Category');
    expect(driveFolderSegments('Bindi', "women's")[0]).toBe('Set Category');
    expect(driveFolderSegments('Rakhi', 'unisex')[0]).toBe('Set Category');
    expect(driveFolderSegments('Payal', "women's")[0]).toBe('Set Category');
    expect(driveFolderSegments('Kandora', "women's")[0]).toBe('Set Category');
  });

  it('every spelling/synonym of a category resolves to the same canonical category folder name', () => {
    // The real bug this guards: "Chandrakanta" and "Chand Bali" are the same
    // trade category under different names, and used to each get their own
    // top-level folder instead of sharing one.
    expect(driveFolderSegments('Chandrakanta', "women's")[1]).toBe('Chandbali');
    expect(driveFolderSegments('Chand Bali', "women's")[1]).toBe('Chandbali');
  });

  it('a category with a shared department AND a gender split (Bangle) gets both levels, in order', () => {
    expect(driveFolderSegments('Fancy Kangan 2', "women's")).toEqual(['Bangles Category', 'Bangle', "Women's"]);
  });

  it('different spellings of the style typed at the counter all land in the same folder', () => {
    const names = ['ZUMKA FANCY 1', 'ZUMKA FANCY 2', 'ZUMKA', 'Fancy Zumka'];
    const folders = new Set(names.map((n) => driveFolderSegments(n, "women's").join('/')));
    expect(folders.size).toBe(1);
    expect(driveFolderSegments('Ring', "women's")).toEqual(['Ring', "Women's"]);
  });

  it('a gender that was never chosen gets no folder, not one called "Unspecified"', () => {
    expect(driveFolderSegments('Gents Casting Anguthi', '')).toEqual(['Ring']);
  });

  it('an unrecognized item type still gets a usable path, not a crash, and no group', () => {
    expect(driveFolderSegments('Something Brand New', "women's")).toEqual(['Uncategorized']);
  });

  it('a blank item type falls back cleanly', () => {
    expect(driveFolderSegments('', "women's")).toEqual(['Uncategorized']);
  });

  it('24kt pieces go under their own top-level folder, same layout inside', () => {
    expect(driveFolderSegments('Cocktail Ring', "women's", '24kt')).toEqual(['24KT Gold', 'Ring', "Women's"]);
    expect(driveFolderSegments('Cocktail Ring', "women's", '22kt')).toEqual(['Ring', "Women's"]);
    expect(driveFolderSegments('Vati Mangalsutra', "women's", '24 KT')).toEqual(['24KT Gold', 'Mangalsutra']);
  });
});
