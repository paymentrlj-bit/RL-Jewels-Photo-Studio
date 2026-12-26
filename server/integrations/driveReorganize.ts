// One-time tidy of photos already in Google Drive into the current folder
// layout (see driveFolderSegments). Files are only ever MOVED - nothing is
// deleted, renamed or overwritten, and a file whose destination already holds
// one of the same name is left where it is and reported. Old folders that end
// up empty are left alone.
//
// The app's Drive access is drive.file, so this can only see (and move) what
// the app itself uploaded - exactly the set that needs tidying.
import { getDb } from '../db';
import { getProduct } from '../db/products';
import { config } from '../config';
import { logEvent } from '../logging';
import { DRIVE_FILES_URL, driveFolderSegments, findFileId, findOrCreateFolderPath, getAccessToken, sharedFolderCache } from './drive';

export interface ReorganizeReport {
  running: boolean;
  dryRun: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  scanned: number;
  alreadyRight: number;
  toMove: number;
  moved: number;
  unknownFiles: number;
  conflicts: number;
  failed: number;
  sample: { name: string; from: string; to: string }[];
  errors: string[];
}

const empty = (): ReorganizeReport => ({
  running: false, dryRun: true, startedAt: null, finishedAt: null,
  scanned: 0, alreadyRight: 0, toMove: 0, moved: 0, unknownFiles: 0, conflicts: 0, failed: 0, sample: [], errors: [],
});

let report: ReorganizeReport = empty();
export const getReorganizeReport = (): ReorganizeReport => report;

interface DriveFile { id: string; name: string; mimeType: string }

async function listChildren(token: string, folderId: string): Promise<DriveFile[]> {
  const out: DriveFile[] = [];
  let pageToken = '';
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const res = await fetch(`${DRIVE_FILES_URL}?q=${q}&fields=nextPageToken,files(id,name,mimeType)&pageSize=1000${pageToken ? `&pageToken=${pageToken}` : ''}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const data: any = await res.json();
    if (data.error) throw new Error(data.error.message || 'Drive listing failed.');
    out.push(...(data.files ?? []));
    pageToken = data.nextPageToken ?? '';
  } while (pageToken);
  return out;
}

// "9102L1_photo.jpg" / "9102L1_data.csv" -> "9102L1"
function cpcFromFilename(name: string): string | null {
  const m = /^(.+)_(?:photo\.(?:jpg|png)|data\.csv)$/i.exec(name);
  return m ? m[1] : null;
}

function productForCpc(cpc: string) {
  // A piece without a CPC is uploaded as "RLJ-NOCPC-<product id>".
  const noCpc = /^RLJ-NOCPC-(.+)$/i.exec(cpc.trim());
  if (noCpc) return getProduct(noCpc[1], { includeArchived: true });
  const row = getDb()
    .prepare('SELECT id FROM products WHERE UPPER(TRIM(cpc)) = ? ORDER BY updated_at DESC LIMIT 1')
    .get(cpc.trim().toUpperCase()) as { id: string } | undefined;
  return row ? getProduct(row.id, { includeArchived: true }) : null;
}

const norm = (parts: string[]) => parts.map((p) => p.trim().replace(/\s+/g, ' ').toLowerCase()).join('/');

export function startReorganize(dryRun: boolean, actor?: string): ReorganizeReport {
  if (report.running) return report;
  report = { ...empty(), running: true, dryRun, startedAt: new Date().toISOString() };
  void run(dryRun, actor).catch((err) => {
    report.errors.push((err as Error).message);
  }).finally(() => {
    report.running = false;
    report.finishedAt = new Date().toISOString();
    logEvent('drive.reorganize_done', { dryRun, scanned: report.scanned, toMove: report.toMove, moved: report.moved, conflicts: report.conflicts, failed: report.failed, unknownFiles: report.unknownFiles });
  });
  return report;
}

async function run(dryRun: boolean, actor?: string): Promise<void> {
  const rootId = config.drive.rootFolderId;
  if (!rootId) throw new Error('GOOGLE_DRIVE_ROOT_FOLDER_ID is not configured.');
  const token = await getAccessToken();
  logEvent('drive.reorganize_started', { dryRun, by: actor ?? '' });

  const stack: { id: string; path: string[] }[] = [{ id: rootId, path: [] }];
  while (stack.length) {
    const folder = stack.pop()!;
    for (const file of await listChildren(token, folder.id)) {
      if (file.mimeType === 'application/vnd.google-apps.folder') {
        stack.push({ id: file.id, path: [...folder.path, file.name] });
        continue;
      }
      report.scanned++;
      const cpc = cpcFromFilename(file.name);
      const product = cpc ? productForCpc(cpc) : null;
      if (!product) { report.unknownFiles++; continue; }

      const target = driveFolderSegments(product.itemType, product.gender, product.purity);
      if (norm(target) === norm(folder.path)) { report.alreadyRight++; continue; }

      report.toMove++;
      if (report.sample.length < 25) report.sample.push({ name: file.name, from: folder.path.join(' / ') || '(top)', to: target.join(' / ') });
      if (dryRun) continue;

      try {
        const targetId = await findOrCreateFolderPath(token, target, rootId, sharedFolderCache);
        if (await findFileId(token, targetId, file.name)) { report.conflicts++; continue; }
        const res = await fetch(`${DRIVE_FILES_URL}/${file.id}?addParents=${targetId}&removeParents=${folder.id}&fields=id`, {
          method: 'PATCH',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: '{}',
        });
        const data: any = await res.json();
        if (!data.id) throw new Error(data.error?.message || 'Move failed.');
        report.moved++;
      } catch (err) {
        report.failed++;
        if (report.errors.length < 10) report.errors.push(`${file.name}: ${(err as Error).message}`);
      }
    }
  }
}
