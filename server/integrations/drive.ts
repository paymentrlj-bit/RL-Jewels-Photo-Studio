import { OAuth2Client } from 'google-auth-library';
import { config, isDriveConfigured as configuredInEnv } from '../config';
import { resolveCategory, genderVariesFor, groupFor } from '../catalog/taxonomy';

// Uploads approved product photos + metadata into the store's own Google
// Drive, authenticated as a real Google account via OAuth (not a service
// account) - no Google Workspace required. Service accounts have no Drive
// storage quota of their own, and Google only offers two ways around that
// (Shared Drives, domain-wide delegation) - both of which require a paid
// Workspace subscription. Authenticating as a real personal/business Gmail
// account sidesteps that entirely: uploads count against that account's
// normal Drive storage, same as if you'd dragged the file in yourself. See
// DRIVE_SETUP.md for the one-time authorization steps.
//
// Scoped to drive.file (not full drive access) - this app can only see and
// manage files it creates itself, nothing else in the connected Drive.

const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
export const DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';

let cachedClient: OAuth2Client | null = null;

function getOAuthCredentials(): { clientId: string; clientSecret: string; refreshToken: string } | null {
  const { clientId, clientSecret, refreshToken } = config.drive;
  if (!clientId || !clientSecret || !refreshToken) return null;
  return { clientId, clientSecret, refreshToken };
}

export function isDriveConfigured(): boolean {
  return configuredInEnv();
}

// Exported so cpcSheet.ts can reuse this same cached OAuth2Client/token
// instead of maintaining a second one - both modules authenticate as the
// same Google account under the same drive.file-equivalent scope.
export async function getAccessToken(): Promise<string> {
  const creds = getOAuthCredentials();
  if (!creds) throw new Error('Google Drive OAuth credentials are not configured.');

  if (!cachedClient) {
    cachedClient = new OAuth2Client(creds.clientId, creds.clientSecret);
    cachedClient.setCredentials({ refresh_token: creds.refreshToken });
  }
  const { token } = await cachedClient.getAccessToken();
  if (!token) throw new Error('Could not obtain a Google Drive access token.');
  return token;
}

function normalizeFolderName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Folder ids resolved during one export click, keyed by parentId + name.
 * Without this, a batch of 20 Rings re-searched Drive for the exact same
 * "Ring / Women's / Cocktail Ring" folder 20 times instead of once - most of
 * a Drive export's wall-clock time was this redundant searching, not the
 * actual file uploads.
 */
export type FolderCache = Map<string, string>;
export function newFolderCache(): FolderCache {
  return new Map();
}

// The drive-export worker (server/queue/driveExportWorker.ts) processes one
// job at a time for the lifetime of the server process, not one batch at a
// time - a scoped-per-request cache would only help products that happen to
// land in the same POST. This one instance is shared across every job the
// worker ever runs, so the speed win applies across separate export clicks
// too, not just within one. A folder id only goes stale if someone deletes
// that folder from Drive by hand, in which case the next upload to it fails
// with a clear "not found" error (surfaced per-item, same as any other
// failure) rather than silently going anywhere wrong - an acceptable trade
// for not re-searching Drive on every single upload for the server's whole
// uptime.
export const sharedFolderCache: FolderCache = newFolderCache();

// Finds a folder under a given parent, creating it if it doesn't exist yet.
// Used to build the Category/Gender/Style folder structure inside the
// shared root folder on first use of each.
//
// Matches case- and whitespace-insensitively, comparing every existing
// child rather than asking Drive's API to filter by exact name=. That
// exact-match query is why the same style typed as "Chandrakanta" once and
// "CHANDRAKANTA" (or with a trailing space) another time silently created
// TWO folders instead of reusing one - Drive's name= filter is case
// sensitive, so the second upload's search for its own exact string never
// found the first upload's folder. Comparing normalized names here means
// only a genuinely different name creates a new folder.
const pendingFolders = new WeakMap<FolderCache, Map<string, Promise<string>>>();
async function findOrCreateFolder(token: string, name: string, parent: string, cache: FolderCache): Promise<string> {
  const key = parent + '::' + normalizeFolderName(name);
  let requests = pendingFolders.get(cache);
  if (!requests) {
    requests = new Map();
    pendingFolders.set(cache, requests);
  }
  const pending = requests.get(key);
  if (pending) return pending;
  const lookup = resolveFolder(token, name, parent, cache);
  requests.set(key, lookup);
  try { return await lookup; }
  finally { requests.delete(key); }
}

async function resolveFolder(accessToken: string, name: string, parentId: string, cache: FolderCache): Promise<string> {
  const target = normalizeFolderName(name);
  const cacheKey = `${parentId}::${target}`;
  const cached = cache.get(cacheKey);
  if (cached) return cached;

  const query = `'${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const searchRes = await driveRequest(`${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=files(id,name)&pageSize=1000`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const searchData: any = await searchRes.json();
  if (!Array.isArray(searchData.files)) throw new Error('Invalid Drive folder response.');
  const existing = searchData.files.find((f: any) => normalizeFolderName(f.name) === target);
  if (existing) {
    cache.set(cacheKey, existing.id);
    return existing.id;
  }

  const createRes = await driveRequest(DRIVE_FILES_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentId],
    }),
  });
  const createData: any = await createRes.json();
  if (!createData.id) {
    throw new Error(createData.error?.message || 'Failed to create Drive folder.');
  }
  cache.set(cacheKey, createData.id);
  return createData.id;
}

// Walks/creates a chain of nested folders, root first, returning the
// innermost folder's id. One find-or-create call per level - cheap once a
// level exists (the search hits before any create is attempted, and is
// skipped entirely on a cache hit), and no worse than the old flat
// structure's single call on a repeat upload.
export async function findOrCreateFolderPath(accessToken: string, segments: string[], rootId: string, cache: FolderCache): Promise<string> {
  let parentId = rootId;
  for (const segment of segments) {
    parentId = await findOrCreateFolder(accessToken, segment, parentId, cache);
  }
  return parentId;
}

const GENDER_LABELS: Record<string, string> = {
  "women's": "Women's",
  "men's": "Men's",
  "kids'": "Kids'",
  unisex: 'Unisex',
};

/**
 * (Group, only for categories that share a merchandising department with
 * others) -> Category -> (Gender, only when the product has one and the
 * category has both) -> [product's files land here].
 *
 * There used to be a last "Style" level named after the raw POS style typed
 * at the counter ("ZUMKA FANCY 1", "ZUMKA FANCY 2", "TOPS", "TOPS FANCY",
 * "EARINGS", "Earings"...). Staff type a different name for almost every
 * piece, so that level split a few hundred photos across hundreds of folders
 * holding one or two files each. The style name still travels with every
 * photo: it is a column in the _data.csv uploaded next to it.
 *
 * Group is how the store itself shops these side by side - every ear-worn
 * style lands under "Tops Category" whether it's a Jhumka, a Chandbali or an
 * Ear Chain. Not every category has one: a few (Ring, Mangalsutra, Anklet...)
 * are distinct enough on their own that a department wrapper would only ever
 * contain that one folder.
 */
// 24kt pieces are a different line from the 22kt/18kt jewellery, so they get
// their own top-level folder, with the same category layout inside it.
export const PURITY_24KT_FOLDER = '24KT Gold';

export function is24kt(purity: string | null | undefined): boolean {
  return /^\s*24\s*k/i.test(purity || '');
}

export function driveFolderSegments(itemType: string, gender: string, purity = ''): string[] {
  const category = resolveCategory(itemType);
  const segments: string[] = [];

  if (is24kt(purity)) segments.push(PURITY_24KT_FOLDER);

  const group = category ? groupFor(itemType) : null;
  if (group) segments.push(group);

  // Unmatched item types share one bucket rather than one folder each.
  segments.push(category ? category.type : 'Uncategorized');

  // Only a gender that was actually chosen gets a folder - an empty one
  // used to create a folder literally called "Unspecified".
  if (category && genderVariesFor(itemType) && GENDER_LABELS[gender]) {
    segments.push(GENDER_LABELS[gender]);
  }

  return segments;
}

// Retry only reads and replacement writes. A timed-out create may already
// exist in Drive and must be looked up again before another POST.
async function driveRequest(url: string, init: RequestInit): Promise<Response> {
  const attempts = init.method === 'POST' ? 1 : 3;
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(45_000) });
    } catch (err) {
      if (attempt >= attempts) throw err;
      await new Promise(resolve => setTimeout(resolve, 500 * attempt));
      continue;
    }
    if (response.ok !== false) return response;
    const transient = [408, 429, 500, 502, 503, 504].includes(response.status);
    const delay = Number(response.headers.get('retry-after')) * 1000;
    if (!transient || attempt >= attempts || delay > 15000) {
      const data = await response.json().catch(() => null);
      throw new Error(data?.error?.message || 'Drive request failed (HTTP ' + response.status + ').');
    }
    await response.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, Math.max(delay || 0, 1000 * attempt)));
  }
}

export async function findFileId(accessToken: string, folderId: string, filename: string): Promise<string | null> {
  const query = `name='${filename.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and '${folderId}' in parents and trashed=false`;
  const res = await driveRequest(`${DRIVE_FILES_URL}?q=${encodeURIComponent(query)}&fields=files(id)&pageSize=1`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data: any = await res.json();
  if (!Array.isArray(data.files)) throw new Error('Invalid Drive search response.');
  return data.files[0]?.id ?? null;
}

export async function uploadFile(
  accessToken: string,
  folderId: string,
  filename: string,
  mimeType: string,
  content: Buffer | string
): Promise<string> {
  return writeFile(accessToken, folderId, filename, mimeType, content, await findFileId(accessToken, folderId, filename));
}

async function writeFile(accessToken: string, folderId: string, filename: string, mimeType: string,
  content: Buffer | string, existingId: string | null): Promise<string> {
  const boundary = `rlj-${Date.now()}`;
  // A PATCH may not re-send parents; a create must.
  const metadata = JSON.stringify(existingId ? { name: filename } : { name: filename, parents: [folderId] });
  const bodyContent = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;

  const multipartBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`),
    bodyContent,
    Buffer.from(`\r\n--${boundary}--`),
  ]);

  // Re-sending a piece (after a re-run, say) replaces its file instead of
  // leaving two with the same name side by side.
  const res = await driveRequest(
    existingId
      ? `${DRIVE_UPLOAD_URL}/${existingId}?uploadType=multipart&fields=id,webViewLink`
      : `${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=id,webViewLink`,
    {
    method: existingId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body: multipartBody,
    }
  );
  const data: any = await res.json();
  if (!data.id) {
    throw new Error(data.error?.message || 'Failed to upload file to Drive.');
  }
  return data.webViewLink || data.id;
}

export interface DriveExportInput {
  cpc: string;
  itemType: string;
  gender: string;
  /** 24kt goes to its own top-level folder - see driveFolderSegments. */
  purity?: string;
  photo: Buffer;
  photoMimeType: string;
  metadataCsv: string;
}

export async function exportProductToDrive(
  input: DriveExportInput,
  // Pass the SAME cache across every product in one export click (see
  // FolderCache above) - a fresh one per call defeats the point.
  folderCache: FolderCache = newFolderCache()
): Promise<{ folderLink: string; photoLink: string }> {
  const rootFolderId = config.drive.rootFolderId;
  if (!rootFolderId) throw new Error('GOOGLE_DRIVE_ROOT_FOLDER_ID is not configured.');

  const accessToken = await getAccessToken();
  const categoryFolderId = await findOrCreateFolderPath(accessToken, driveFolderSegments(input.itemType, input.gender, input.purity), rootFolderId, folderCache);

  const mimeType = input.photoMimeType || 'image/jpeg';
  const ext = mimeType.includes('png') ? 'png' : 'jpg';

  const photoLink = await writePair(accessToken, categoryFolderId, input, mimeType, ext);

  const folderLink = `https://drive.google.com/drive/folders/${categoryFolderId}`;
  return { folderLink, photoLink };
}


// Overlap only reads. A failed photo must never publish a new CSV.
export async function writePair(token: string, folder: string, input: DriveExportInput, mimeType: string, ext: string) {
  const image = input.cpc + '_photo.' + ext;
  const csv = input.cpc + '_data.csv';
  const [photoId, csvId] = await Promise.all([
    findFileId(token, folder, image),
    findFileId(token, folder, csv),
  ]);
  const link = await writeFile(token, folder, image, mimeType, input.photo, photoId);
  await writeFile(token, folder, csv, 'text/csv', input.metadataCsv, csvId);
  return link;
}
