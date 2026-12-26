// The studio shoots on a green A3 cutting mat (45 x 30 cm, 1 cm grid). The AI
// reads the piece's size off the grid; it must be ignored for photos not on the
// mat, and never accepted when it is impossible for something lying on the mat.
import { describe, it, expect } from 'vitest';
import { parseIdentity, parseMeasurement, formatMeasuredSize } from '../ai/identity';
import { buildExportRow, EXPORT_FIELDS } from '../export/fields';
import { DEFAULT_ENHANCE_PROMPT, buildAuditPrompt } from '../ai/prompts';
import type { Product } from '../db/products';

describe('size measured on the cutting mat', () => {
  it('keeps a size read off the mat, longer side first, to 0.1 cm', () => {
    expect(parseMeasurement({ onCuttingMat: true, lengthCm: 1.84, widthCm: 4.21 })).toEqual({ length: 4.2, width: 1.8 });
    expect(formatMeasuredSize({ length: 4.2, width: 1.8 })).toBe('4.2 x 1.8 cm');
  });

  it('ignores a size when the photo is not on the mat', () => {
    expect(parseMeasurement({ onCuttingMat: false, lengthCm: 4, widthCm: 2 })).toBeNull();
    expect(parseMeasurement({ lengthCm: 4, widthCm: 2 })).toBeNull();
    expect(formatMeasuredSize(null)).toBe('');
    expect(formatMeasuredSize(undefined)).toBe('');
  });

  it('refuses sizes nothing on a 45 x 30 cm mat could have', () => {
    expect(parseMeasurement({ onCuttingMat: true, lengthCm: 60, widthCm: 2 })).toBeNull();
    expect(parseMeasurement({ onCuttingMat: true, lengthCm: 4, widthCm: 0 })).toBeNull();
    expect(parseMeasurement({ onCuttingMat: true, lengthCm: 'abc', widthCm: 2 })).toBeNull();
    expect(parseMeasurement({ onCuttingMat: true, lengthCm: null, widthCm: null })).toBeNull();
  });

  it('comes through the identity answer', () => {
    const id = parseIdentity({ family: 'earring', description: 'jhumka', pieceCount: 2, confidence: 'high', onCuttingMat: true, lengthCm: '3.5', widthCm: 2 });
    expect(id?.measuredCm).toEqual({ length: 3.5, width: 2 });
    expect(parseIdentity({ family: 'ring', confidence: 'high' })?.measuredCm).toBeNull();
  });

  it('goes out in the export row', () => {
    expect(EXPORT_FIELDS).toContain('measuredSize');
    const row = buildExportRow({ product: { measuredSize: '4.2 x 1.8 cm', cpc: 'RLJ-1', id: 'p', purity: '22kt', itemType: 'Ring', status: 'approved' } as Product, staffName: 'x' });
    expect(row.measuredSize).toBe('4.2 x 1.8 cm');
  });

  it('tells the render and the inspector that the mat is background', () => {
    expect(DEFAULT_ENHANCE_PROMPT).toMatch(/CUTTING MAT/);
    expect(DEFAULT_ENHANCE_PROMPT).toMatch(/1 cm/);
    expect(buildAuditPrompt({ itemType: 'Ring', purity: '22kt' })).toMatch(/cutting mat/);
  });
});
