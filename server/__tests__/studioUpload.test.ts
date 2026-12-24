import { afterEach, expect, it, vi } from 'vitest';
import { uploadFile } from '../integrations/drive';
import { isTransientError } from '../ai/client';

afterEach(() => vi.unstubAllGlobals());
const upload = () => uploadFile('test', 'category', 'piece.jpg', 'image/jpeg', Buffer.from('sample'));
it('creates in the category, replaces in place without changing the parent', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({files: []})).mockResolvedValueOnce(Response.json({id:'one'}))
    .mockResolvedValueOnce(Response.json({files:[{id:'one'}]})).mockResolvedValueOnce(Response.json({id:'one'}));
  vi.stubGlobal('fetch', fetch);
  await upload();
  await upload();
  expect(fetch.mock.calls[1][1].method).toBe('POST');
  expect(String(fetch.mock.calls[1][1].body)).toContain('"parents":["category"]');
  expect(fetch.mock.calls[3][1].method).toBe('PATCH');
  expect(String(fetch.mock.calls[3][1].body)).not.toContain('parents');
});
it('does not create duplicates on failed Drive searches', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({}, {status:403}));
  vi.stubGlobal('fetch', fetch);
  await expect(upload()).rejects.toThrow('403');
  expect(fetch).toHaveBeenCalledTimes(1);
});
it('retries a transient read but never repeats an ambiguous create', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, {status:503}))
    .mockResolvedValueOnce(Response.json({files:[]})).mockRejectedValueOnce(new Error('network'));
  vi.stubGlobal('fetch', fetch);
  await expect(upload()).rejects.toThrow('network');
  expect(fetch).toHaveBeenCalledTimes(3);
});
it('handles gateway issues without retrying exhausted credits', () => {
  expect(isTransientError({status:502})).toBe(true);
  expect(isTransientError({status:429,message:'prepayment credits are depleted'})).toBe(false);
});
