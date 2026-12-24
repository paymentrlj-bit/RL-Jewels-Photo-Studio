import { afterEach, expect, it, vi } from 'vitest';
import { uploadFile, writePair, findOrCreateFolderPath } from '../integrations/drive';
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

it('shares concurrent folder lookups and clears failed requests', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({}, {status:403}))
    .mockResolvedValueOnce(Response.json({files:[]})).mockResolvedValueOnce(Response.json({id:'new'}));
  vi.stubGlobal('fetch', fetch);
  const cache = new Map();
  const lookup = () => findOrCreateFolderPath('test',['Har'],'root',cache);
  await expect(lookup()).rejects.toThrow();
  expect(await Promise.all([lookup(),lookup()])).toEqual(['new','new']);
  expect(fetch).toHaveBeenCalledTimes(3);
});
const pair = () => writePair('test','folder',{cpc:'abc',gender:'',itemType:'Har',photo:Buffer.from('binary'),photoMimeType:'image/jpeg',metadataCsv:'data'},'image/jpeg','jpg');
it('checks both names concurrently and writes photo before metadata', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({files:[]})).mockResolvedValueOnce(Response.json({files:[{id:'csv'}]}))
    .mockResolvedValueOnce(Response.json({id:'photo'})).mockResolvedValueOnce(Response.json({id:'csv'}));
  vi.stubGlobal('fetch',fetch);
  const task = pair();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await task).toBe('photo');
  expect(String(fetch.mock.calls[2][1].body)).toContain('binary');
  expect(fetch.mock.calls[3][1].method).toBe('PATCH');
});
it('never writes metadata after photo failure', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({files:[]})).mockResolvedValueOnce(Response.json({files:[]}))
    .mockResolvedValueOnce(Response.json({}, {status:403}));
  vi.stubGlobal('fetch',fetch);
  await expect(pair()).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(3);
});
