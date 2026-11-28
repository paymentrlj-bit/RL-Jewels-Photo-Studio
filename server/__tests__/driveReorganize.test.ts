// Moving photos already in Drive into the current folder layout, against a tiny fake Drive.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { initDatabase, closeDatabase } from '../db';
import { createProduct } from '../db/products';
import { createUser } from '../auth/users';
import { config } from '../config';

vi.mock('../integrations/drive', async (orig) => ({ ...(await orig<typeof import('../integrations/drive')>()), getAccessToken: async () => 'tok' }));

import { startReorganize, getReorganizeReport } from '../integrations/driveReorganize';

interface Node { id: string; name: string; parent: string; folder: boolean }
let nodes: Node[] = [];
let n = 0;
const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), 'rlj-reorg-test-'));

function fakeDrive() {
  return vi.fn(async (input: string, init?: { method?: string; body?: unknown }) => {
    const url = new URL(input);
    const json = (b: unknown) => ({ json: async () => b }) as Response;
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      const q = url.searchParams.get('q') ?? '';
      const parent = /'([^']+)' in parents/.exec(q)![1];
      const nameMatch = /name='([^']+)'/.exec(q);
      let kids = nodes.filter((k) => k.parent === parent);
      if (nameMatch) kids = kids.filter((k) => k.name === nameMatch[1]);
      if (q.includes('mimeType=')) kids = kids.filter((k) => k.folder);
      return json({ files: kids.map((k) => ({ id: k.id, name: k.name, mimeType: k.folder ? 'application/vnd.google-apps.folder' : 'image/jpeg' })) });
    }
    if (method === 'POST') {
      const body = JSON.parse(String(init!.body));
      const node = { id: `f${++n}`, name: body.name, parent: body.parents[0], folder: true };
      nodes.push(node);
      return json({ id: node.id });
    }
    const id = url.pathname.split('/').pop()!;
    const node = nodes.find((k) => k.id === id)!;
    node.parent = url.searchParams.get('addParents')!;
    return json({ id });
  });
}

const settle = async () => { while (getReorganizeReport().running) await new Promise((r) => setTimeout(r, 10)); };

beforeAll(async () => {
  initDatabase(path.join(dir0, 'test.db'));
  config.drive.rootFolderId = 'root';
  const user = await createUser({ username: 'shooter', password: 'a-real-password-1', role: 'photographer' });
  const p = createProduct({ createdBy: user.id, cpc: 'R1', itemType: 'ZUMKA FANCY 1', gender: "women's" });
  void p;
});
afterAll(() => {
  config.drive.rootFolderId = undefined;
  closeDatabase();
  fs.rmSync(dir0, { recursive: true, force: true });
});

describe('Drive reorganize', () => {
  it('previews without moving, then moves into the category folder, leaving unknown and clashing files alone', async () => {
    nodes = [
      { id: 'a', name: 'Tops Category', parent: 'root', folder: true },
      { id: 'b', name: 'Jhumka', parent: 'a', folder: true },
      { id: 'c', name: 'ZUMKA FANCY 1', parent: 'b', folder: true },
      { id: 'p1', name: 'R1_photo.jpg', parent: 'c', folder: false },
      { id: 'p2', name: 'R1_data.csv', parent: 'c', folder: false },
      { id: 'x', name: 'notes.txt', parent: 'c', folder: false },
    ];
    vi.stubGlobal('fetch', fakeDrive());

    startReorganize(true);
    await settle();
    expect(getReorganizeReport()).toMatchObject({ scanned: 3, toMove: 2, moved: 0, unknownFiles: 1 });
    expect(nodes.find((k) => k.id === 'p1')!.parent).toBe('c');

    startReorganize(false);
    await settle();
    expect(getReorganizeReport()).toMatchObject({ moved: 2, failed: 0, conflicts: 0 });
    expect(nodes.find((k) => k.id === 'p1')!.parent).toBe('b');
    expect(nodes.find((k) => k.id === 'p2')!.parent).toBe('b');
    expect(nodes.find((k) => k.id === 'x')!.parent).toBe('c');
    expect(nodes.find((k) => k.id === 'c')).toBeTruthy(); // the old folder is never deleted

    startReorganize(false);
    await settle();
    expect(getReorganizeReport()).toMatchObject({ toMove: 0, alreadyRight: 2 });
  });
});
