// Fills a LOCAL preview with drawn sample pieces for trying the catalogue flow.
// Run: DATA_DIR=<preview folder> CATALOGUE_MEDIA=test npx tsx server/dev/seedCataloguePreview.ts
import sharp from 'sharp';
import { config } from '../config';
import { initDatabase, getDb, closeDatabase } from '../db';
import { createProduct, setProductStatus } from '../db/products';
import { saveImage } from '../storage/images';
import { setMaintenance } from '../maintenance';

if (config.catalogueMedia !== 'test') throw new Error('Only for a local preview: set CATALOGUE_MEDIA=test.');
initDatabase(config.dbPath);
setMaintenance(false, 'local preview');
const owner = getDb().prepare('SELECT id FROM users WHERE is_admin = 1 LIMIT 1').get() as { id: string };

const defs = `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f6dc8d"/><stop offset=".5" stop-color="#c9973b"/><stop offset="1" stop-color="#8f6420"/></linearGradient><linearGradient id="r" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#e2476a"/><stop offset="1" stop-color="#7d1230"/></linearGradient></defs>`;
const dots = (n: number, at: (i: number) => [number, number], r: number, fill = 'url(#g)') => Array.from({ length: n }, (_, i) => { const [x, y] = at(i); return `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}"/>`; }).join('');
const jhumka = (x: number) => `<g transform="translate(${x} 0)"><circle cx="0" cy="75" r="22" fill="url(#g)"/><circle cx="0" cy="75" r="9" fill="url(#r)"/><path d="M0 97v18" stroke="#8f6420" stroke-width="5"/><path d="M-48 178Q-46 115 0 113 46 115 48 178z" fill="url(#g)"/><path d="M-40 160q10-16 20 0t20 0 20 0 20 0" fill="none" stroke="#7a5417" stroke-width="3"/>${dots(9, (i) => [-48 + i * 12, 184], 6)}${dots(7, (i) => [-42 + i * 14, 206], 4.5)}</g>`;
const art: Record<string, string> = {
  ringTop: `<rect x="30" y="138" width="240" height="24" rx="12" fill="url(#g)"/>${dots(6, (i) => [150 + 52 * Math.sin(i * Math.PI / 3), 150 - 52 * Math.cos(i * Math.PI / 3)], 27)}<circle cx="150" cy="150" r="26" fill="url(#r)"/>`,
  ringSide: `<circle cx="150" cy="180" r="70" fill="none" stroke="url(#g)" stroke-width="13"/><path d="M118 112 104 84h92l-14 28z" fill="url(#g)"/><path d="M122 84q28-34 56 0z" fill="url(#r)"/>`,
  jhumka: jhumka(90) + jhumka(210),
  pote: `${[0, 9, 18].map((d) => `<path d="M${60 + d} 40Q${70 + d} 235 150 ${245 - d} ${230 - d} 235 ${240 - d} 40" fill="none" stroke="#1c1917" stroke-width="5" stroke-dasharray="1 7" stroke-linecap="round"/>`).join('')}${dots(9, (i) => [70 + i * 20, 200 + 45 * Math.sin(i * Math.PI / 8)], 6)}<path d="M60 40q90-34 180 0" fill="none" stroke="url(#g)" stroke-width="4"/><path d="M142 22q16-12 16 4t-16 10 8 14" fill="none" stroke="url(#g)" stroke-width="5"/>`,
};
const draw = (name: string) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 300" width="1200" height="1200">${defs}<rect width="300" height="300" fill="#fffdf9"/>${art[name]}</svg>`)).jpeg({ quality: 92 }).toBuffer();

async function piece(cpc: string, itemType: string, size: string, main: string, angle?: string, tags: string[] = []) {
  if (getDb().prepare('SELECT 1 FROM products WHERE cpc = ?').get(cpc)) return;
  const product = createProduct({ createdBy: owner.id, cpc, itemType, size, purity: '22kt', tags });
  const data = await draw(main);
  saveImage({ productId: product.id, kind: 'original', data, mimeType: 'image/jpeg' });
  if (angle) saveImage({ productId: product.id, kind: 'angle', data: await draw(angle), mimeType: 'image/jpeg' });
  setProductStatus(product.id, 'approved');
}
await piece('SAMPLE-RING', 'Ladies Ring', '14', 'ringTop', 'ringSide');
await piece('SAMPLE-GENTS', 'Ring', '22', 'ringTop', 'ringSide', ['gents']);
await piece('SAMPLE-JHUMKA', 'Jhumka', '32 mm', 'jhumka');
await piece('SAMPLE-POTE', 'Bunch Pote Long', 'DEFAULT', 'pote');
console.log(getDb().prepare('SELECT cpc, item_type, status FROM products').all());
closeDatabase();
