// Thin API client. One place that knows how to talk to the server, so error
// handling and the 401 case are handled once rather than in every component.

import type {
  Product, Batch, SessionUser, CpcLookupResult, QueueDepth, HealthFeatures, BlockingIssue,
  CatalogueMode, CataloguePiece, CatalogueRow, CatalogueSlotName,
} from './types';

export class ApiError extends Error {
  constructor(public status: number, message: string, public detail?: string, public code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

// Set when any request comes back 401, so the app can drop straight to the
// sign-in screen instead of rendering an empty dashboard.
let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

// Set when the server says staff are shut out for maintenance, so an app that
// was already open shows the maintenance screen on its next request.
let onMaintenance: (() => void) | null = null;
export function setMaintenanceHandler(handler: () => void): void {
  onMaintenance = handler;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
    credentials: 'same-origin',
  });

  // A 401 from sign-in itself means a wrong username or password, not an expired
  // session: that answer falls through so the server's own message is shown.
  if (response.status === 401 && path !== '/login') {
    onUnauthorized?.();
    throw new ApiError(401, 'Your session has expired. Please sign in again.');
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    if (!response.ok) {
      throw new ApiError(response.status, `Server returned ${response.status}.`);
    }
    return undefined as T;
  }

  const data = await response.json();
  if (!response.ok) {
    if (data?.code === 'MAINTENANCE') onMaintenance?.();
    throw new ApiError(response.status, data?.error || `Server returned ${response.status}.`, data?.debugDetail, data?.code);
  }
  return data as T;
}

function post<T>(path: string, body?: unknown): Promise<T> {
  return request<T>(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });
}

export interface ReorganizeReport {
  running: boolean; dryRun: boolean; startedAt: string | null; finishedAt: string | null;
  scanned: number; alreadyRight: number; toMove: number; moved: number; unknownFiles: number; conflicts: number; failed: number;
  sample: { name: string; from: string; to: string }[]; errors: string[];
}

export interface MaintenanceStatus { on: boolean; since: string | null; by: string | null; queue: QueueDepth }

export const api = {
  creativeStatus:()=>request<{reason:string;price:number|null}>('/creative/status'),
  creativeRender:(data:unknown)=>post<{image:string}>('/creative/render',data),
  // --- auth ---
  health: () => request<{ status: string; features: HealthFeatures; erpMapping: string; build?: string; maintenance?: boolean }>('/health'),
  login: (username: string, password: string) => post<SessionUser>('/login', { username, password }),
  changeMyPassword: (currentPassword: string, newPassword: string) =>
    post<{ success: boolean }>('/me/password', { currentPassword, newPassword }),
  logout: () => post<{ success: boolean }>('/logout'),
  session: () => request<SessionUser>('/session'),

  // --- maintenance (admin only) ---
  maintenance: () => request<MaintenanceStatus>('/admin/maintenance'),
  setMaintenance: (on: boolean) =>
    request<MaintenanceStatus>('/admin/maintenance', { method: 'PUT', body: JSON.stringify({ on }) }),

  // --- batches ---
  currentBatch: () => request<{ batch: Batch }>('/batches/current'),
  listBatches: () => request<{ batches: Batch[] }>('/batches'),
  createBatch: (name: string) => post<{ batch: Batch }>('/batches', { name }),
  closeBatch: (id: string) => post<{ success: boolean }>(`/batches/${id}/close`),

  // --- products ---
  listProducts: (params: { batchId?: string; status?: string; search?: string; limit?: number; category?: string; minWeight?: string; maxWeight?: string } = {}) => {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') query.set(key, String(value));
    }
    const suffix = query.toString();
    return request<{ products: Product[]; counts: Record<string, number>; total?: number }>(`/products${suffix ? `?${suffix}` : ''}`);
  },
  productCategories: (status: string) =>
    request<{ categories: { type: string; count: number; aliases: string[] }[] }>(`/products/categories?status=${encodeURIComponent(status)}`),
  getProduct: (id: string) =>
    request<{ product: Product; previousShoots: Product[] }>(`/products/${id}`),
  async submitShoot(fields: Record<string, unknown>) {
    const body = JSON.stringify(fields);
    if (new Blob([body]).size > 25 * 1024 * 1024) {
      throw new ApiError(413, 'Photos are too large together. Use smaller images and try again.');
    }
    for (let attempt = 0; ; attempt++) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 90000);
      try {
        return await request<{ product: Product }>('/shoot', { method: 'POST', body, signal: controller.signal });
      } catch (err) {
        if (attempt >= 2 || (err instanceof ApiError && err.code === 'MAINTENANCE') || (err instanceof ApiError && ![408, 502, 503, 504].includes(err.status))) throw err;
      } finally {
        window.clearTimeout(timer);
      }
      await new Promise(resolve => window.setTimeout(resolve, 1000 * (attempt + 1)));
    }
  },
  createProduct: (fields: Record<string, unknown>) => post<{ product: Product }>('/products', fields),
  updateProduct: (id: string, fields: Record<string, unknown>) =>
    request<{ product: Product }>(`/products/${id}`, { method: 'PATCH', body: JSON.stringify(fields) }),
  deleteProduct: (id: string, why: { reason: string; note?: string }) =>
    request<{ success: boolean }>(`/products/${id}`, { method: 'DELETE', body: JSON.stringify(why) }),
  bulkDeleteProducts: (ids: string[], why: { reason: string; note?: string }) =>
    post<{ success: boolean; deleted: number; skipped: string[] }>('/products/bulk-delete', { ids, ...why }),

  attachPhoto: (id: string, imageBase64: string, source: string) =>
    post<{ product: Product; photoId: string; jobId: string }>(`/products/${id}/photo`, { imageBase64, source }),

  useAiRender: (id: string) => post<{ product: Product }>(`/products/${id}/use-ai-render`, {}),
  whitenBackground: (id: string) => post<{ product: Product }>(`/products/${id}/whiten-background`, {}),
  approve: (id: string, note?: string) => post<{ product: Product }>(`/products/${id}/approve`, { note }),
  reject: (id: string, note: string, reasons: string[] = []) => post<{ product: Product }>(`/products/${id}/reject`, { note, reasons }),
  requeue: (id: string, options: { proceedWithoutAngle?: boolean } = {}) =>
    post<{ product: Product }>(`/products/${id}/requeue`, options),
  requeueFailed: () => post<{ queued: number; skipped: number }>('/products/requeue-failed', {}),
  fix: (id: string, body: { issues: string[]; note?: string }) =>
    post<{ product: Product; jobId: string }>(`/products/${id}/fix`, body),
  allowMoreTries: (id: string) => post<{ product: Product }>(`/products/${id}/allow-tries`, {}),
  useCutout: (id: string) => post<{ product: Product }>(`/products/${id}/use-cutout`, {}),
  addAngle: (id: string, imageBase64: string) =>
    post<{ product: Product; photoId: string; jobId: string }>(`/products/${id}/angle`, { imageBase64 }),

  photoUrl: (photoId: string) => `/api/photos/${photoId}`,

  // --- website catalogue ---
  cataloguePieces: (search: string) =>
    request<{ mode: CatalogueMode; pieces: CatalogueRow[] }>(`/catalogue/pieces?search=${encodeURIComponent(search)}`),
  catalogue: (id: string) => request<{ catalogue: CataloguePiece }>(`/products/${id}/catalogue`),
  addCatalogueReference: (id: string, view: string, photo: { imageBase64: string } | { photoId: string }) =>
    post<{ catalogue: CataloguePiece }>(`/products/${id}/catalogue/reference`, { view, ...photo }),
  chooseThirdView: (id: string, closeUp: boolean) =>
    post<{ catalogue: CataloguePiece }>(`/products/${id}/catalogue/third-view`, { closeUp }),
  makeCatalogue: (piece: CataloguePiece, slots: CatalogueSlotName[], issues: string[] = [], note = '') =>
    post<{ catalogue: CataloguePiece }>(`/products/${piece.piece.id}/catalogue/make`, { slots, issues, note, version: piece.version }),
  approveCatalogue: (mediaId: string, compared: boolean) =>
    post<{ catalogue: CataloguePiece }>(`/catalogue/media/${mediaId}/approve`, { compared }),
  catalogueGoBack: (mediaId: string) => post<{ catalogue: CataloguePiece }>(`/catalogue/media/${mediaId}/go-back`),

  // --- queue ---
  queueStatus: () => request<{ depth: QueueDepth; productCounts: Record<string, number>; blockingIssue: BlockingIssue | null }>('/queue/status'),

  // --- catalog ---
  cpcLookup: (cpc: string) => request<CpcLookupResult>(`/cpc-lookup?cpc=${encodeURIComponent(cpc)}`),
  designTags: (itemType: string) => request<{ tags: string[] }>(`/tags?itemType=${encodeURIComponent(itemType)}`),
  learnCpc: (body: Record<string, unknown>) => post<{ success: boolean }>('/cpc-lookup/learn', body),
  cpcStats: () => request<{ totalRows: number; totalProducts: number; learnedThisSession: number }>('/cpc-stats'),

  // --- export ---
  exportMappings: () =>
    request<{ mappings: { id: string; label: string; description?: string; columnCount: number }[]; active: string }>('/export/mappings'),
  driveReorganize: () => request<{ configured: boolean; report: ReorganizeReport }>('/admin/drive/reorganize'),
  startDriveReorganize: (dryRun: boolean) => post<{ report: ReorganizeReport }>('/admin/drive/reorganize', { dryRun }),
  driveStatus: () => request<{ configured: boolean }>('/export/drive-status'),
  // Queues the batch's uploads and returns immediately - does not wait for
  // any of them to finish. Poll driveExportStatus() for progress.
  exportToDrive: (batchId: string, mapping?: string) =>
    post<{ enqueued: number; alreadyExported: number; folderLink: string }>(
      `/export/batch/${batchId}/drive`, { mapping }
    ),
  driveExportStatus: (batchId: string) =>
    request<{
      total: number; succeeded: number; queued: number; running: number; failed: number; inProgress: number;
      folderLink: string; results: { cpc: string; photoLink: string }[]; failures: { cpc: string; error: string }[];
    }>(`/export/batch/${batchId}/drive-status`),
  csvUrl: (batchId: string, mapping: string) => `/api/export/batch/${batchId}/csv?mapping=${encodeURIComponent(mapping)}`,
  zipUrl: (batchId: string, mapping: string) => `/api/export/batch/${batchId}/zip?mapping=${encodeURIComponent(mapping)}`,

  // --- admin ---
  listUsers: () => request<{ users: (SessionUser & { isActive: boolean; lastLoginAt: string | null })[] }>('/admin/users'),
  createUser: (body: Record<string, unknown>) => post<{ user: SessionUser }>('/admin/users', body),
  updateUser: (id: string, body: Record<string, unknown>) =>
    request<{ user: SessionUser }>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(body) }),
  getPrompt: () => request<{ prompt: string; isCustom: boolean; updatedAt: string | null; updatedBy: string | null }>('/admin/prompt'),
  savePrompt: (prompt: string) => post<{ prompt: string; isCustom: boolean }>('/admin/prompt', { prompt }),
  resetPrompt: () => post<{ prompt: string; isCustom: boolean }>('/admin/prompt', { reset: true }),
  similarCheck: (imageBase64: string) => post<{ matches: SimilarMatch[] }>('/similar/check', { imageBase64 }),
  similarTo: (id: string) => request<{ basis: 'studio' | 'original'; matches: SimilarMatch[] }>(`/products/${id}/similar`),
  archive: () => request<ArchiveData>('/archive'),
  restoreArchived: (id: string) => post<{ success: boolean }>(`/archive/${id}/restore`, {}),
  purgeArchived: (id: string) => request<{ success: boolean }>(`/archive/${id}`, { method: 'DELETE' }),
  duplicates: () => request<{ pairs: { score: number; tier: 'same' | 'similar'; a: SimilarMatch; b: SimilarMatch }[] }>('/admin/duplicates'),
  telegram: () => request<TelegramStatus>('/admin/telegram'),
  saveTelegram: (body: { token?: string; chatId?: string; hour?: number }) =>
    request<TelegramStatus & { botName?: string }>('/admin/telegram', { method: 'PUT', body: JSON.stringify(body) }),
  telegramChats: () => request<{ chats: { id: string; title: string; type: string }[] }>('/admin/telegram/chats'),
  telegramTest: () => post<{ success: boolean }>('/admin/telegram/test', {}),
  dailySummary: () => request<{ summary: { date: string; shot: number; waitingForApproval: number; toRetake: number }; text: string }>('/admin/daily-summary'),
  metaFeed: () => request<MetaFeedStatus>('/admin/meta-feed'),
  analytics: (days = 30) => request<AnalyticsSummary>(`/admin/analytics/summary?days=${days}`),
};

export interface StaffScore {
  userId: string;
  name: string;
  shot: number;
  approved: number;
  reshoot: number;
  needAngle: number;
  approvalRate: number | null;
  avgRisk: number | null;
  topIssue: { check: string; count: number } | null;
  fewShots: boolean;
}

export interface TelegramStatus {
  hasToken: boolean;
  tokenHint: string;
  tokenFromEnv: boolean;
  chatId: string;
  hour: number;
  lastSent: string | null;
}

export interface SimilarMatch {
  productId: string;
  score: number;
  tier: 'same' | 'similar';
  name: string;
  cpc: string;
  itemType: string;
  status: string;
  originalPhotoId: string | null;
  processedPhotoId: string | null;
}

export interface MetaFeedStatus {
  enabled: boolean;
  url: string | null;
  included: number;
  skipped: number;
  hasLinkBase: boolean;
  hasPublicBaseUrl: boolean;
}

export interface OutcomeGroup {
  label: string;
  total: number;
  approved: number;
  reshoot: number;
  approvalRate: number | null;
  avgRisk: number | null;
}

export interface AnalyticsSummary {
  windowDays: number;
  throughput: {
    photosProcessed: number;
    byStatus: Record<string, number>;
    approvalRate: number | null;
    reshootRate: number | null;
    escalationCount: number;
    escalationRate: number | null;
    avgLatencyMs: number | null;
  };
  cost: {
    totalEstimatedUsd: number;
    avgPerPhotoUsd: number | null;
    totalEstimatedInr: number;
    avgPerPhotoInr: number | null;
    usdToInrRate: number;
    rateIsLive: boolean;
    calibrated: boolean;
    note: string;
  };
  qualityChecks: { verdictsAnalyzed: number; failuresByCheck: Record<string, number>; note: string };
  staff: StaffScore[];
  outcomes: {
    byCategory: OutcomeGroup[];
    byRiskTier: OutcomeGroup[];
  };
  stageLatency: Record<string, { calls: number; failures: number; timeouts: number; avgLatencyMs: number }>;
  system: {
    productCounts: Record<string, number>;
    queue: QueueDepth;
    storage: { photoCount: number; totalBytes: number };
    cpcMaster: { totalRows: number; totalProducts: number };
    erpMapping: string;
    axiomMirror: boolean;
  };
}

export interface ArchiveItem {
  id: string;
  cpc: string;
  name: string;
  itemType: string;
  category: string;
  purity: string;
  weightGrams: number | null;
  createdAt: string;
  staffName: string;
  archivedAt: string | null;
  archivedByName: string | null;
  reason: string;
  reasonCode: string;
  reasonNote: string;
  statusWhenDeleted: string;
  riskScore: number | null;
  riskTier: string;
  riskReasons: string[];
  attemptCount: number;
  estimatedCostInr: number;
  modelUsed: string;
  auditReason: string;
  reviewNote: string;
  failedChecks: { check: string; label: string }[];
  photos: { original: string | null; processed: string | null; aiRender: string | null; cutout: string | null };
}

export interface ArchiveData {
  items: ArchiveItem[];
  summary: {
    total: number;
    byReason: { name: string; count: number }[];
    byCategory: { name: string; count: number }[];
    byStatus: { name: string; count: number }[];
    byPhotographer: { name: string; count: number }[];
    byFailedCheck: { name: string; count: number }[];
    byRiskTier: { name: string; count: number }[];
    estimatedCostInr: number;
  };
}
