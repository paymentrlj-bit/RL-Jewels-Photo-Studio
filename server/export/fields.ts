// The flat, export-shaped view of a product: every value any ERP mapping is
// allowed to reference, computed once.
//
// Keeping this separate from the mappings means adding a new ERP is a matter
// of listing columns, not writing code that reaches into the database.

import { getBatch, type Product } from '../db/products';
import { getLatestPhoto, extensionForMime } from '../storage/images';
import { findUserById } from '../auth/users';

export const EXPORT_FIELDS = [
  'cpc',
  'catalogProductId',
  'name',
  'description',
  'metaTitle',
  'metaDescription',
  'metaKeywords',
  'imageAltText',
  'urlSlug',
  'itemType',
  'purity',
  'gender',
  'size',
  'measuredSize',
  'grossWeight',
  'otherWeight',
  'netWeight',
  'photoFilename',
  'staffName',
  'status',
  'createdAt',
  'approvedAt',
  'batchName',
] as const;

export type ExportField = (typeof EXPORT_FIELDS)[number];

export type ExportRow = Record<ExportField, string>;

/**
 * The base of every exported file name for one product (ZIP photo, Drive
 * photo + CSV). Normally the CPC. A piece saved without a CPC used to fall
 * back to "RLJ-UNKNOWN" for ALL of them, so every such photo had the same
 * name: the ZIP kept only one image, and Drive overwrote one file again and
 * again instead of adding new ones. The product id keeps each one unique.
 */
export function exportFileBase(product: Pick<Product, 'id' | 'cpc'>): string {
  const cpc = product.cpc.trim();
  if (cpc) return cpc.replace(/[\\/:*?"<>|]+/g, '_');
  return `RLJ-NOCPC-${product.id}`;
}

export function buildExportRow(input: {
  product: Product;
  staffName: string;
  batchName?: string;
  photoFilename?: string;
}): ExportRow {
  const { product } = input;
  const cpc = product.cpc.trim() || 'RLJ-UNKNOWN';
  const fileBase = exportFileBase(product);

  return {
    cpc,
    catalogProductId: product.catalogProductId || '',
    // Falls back to a description built from the fields we do have, so a row
    // is never exported with an empty name because copy generation failed.
    name: product.name || `${product.purity} ${product.itemType}`.trim(),
    description: product.description,
    metaTitle: product.seoMetaTitle,
    metaDescription: product.seoMetaDescription,
    metaKeywords: product.seoKeywords,
    imageAltText: product.imageAltText,
    urlSlug: product.urlSlug,
    itemType: product.itemType,
    purity: product.purity,
    gender: product.gender,
    size: product.size || 'DEFAULT',
    measuredSize: product.measuredSize || '',
    grossWeight: product.grossWeightGrams || '0.000',
    otherWeight: product.otherWeightGrams || '0.000',
    netWeight: product.netWeightGrams || product.grossWeightGrams || '0.000',
    photoFilename: input.photoFilename || `${fileBase}_photo.jpg`,
    staffName: input.staffName,
    status: product.status.toUpperCase(),
    createdAt: product.createdAt,
    approvedAt: product.approvedAt || '',
    batchName: input.batchName || '',
  };
}

export function isExportField(value: string): value is ExportField {
  return (EXPORT_FIELDS as readonly string[]).includes(value);
}

// The one place that turns a Product into its export row - CSV, ZIP, and the
// Drive export worker (server/queue/driveExportWorker.ts) all call this
// rather than each building their own version, which is how two of them
// would eventually drift on something like the photo filename convention.
export function rowFor(product: Product): ExportRow {
  const creator = findUserById(product.createdBy);
  const batch = product.batchId ? getBatch(product.batchId) : null;
  const photo = getLatestPhoto(product.id, 'processed') || getLatestPhoto(product.id, 'original');
  const fileBase = exportFileBase(product);

  return buildExportRow({
    product,
    staffName: creator?.displayName || creator?.username || 'Unknown',
    batchName: batch?.name,
    photoFilename: photo ? `${fileBase}_photo.${extensionForMime(photo.mimeType)}` : '',
  });
}
