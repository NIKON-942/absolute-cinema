import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import test, { after } from 'node:test';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const sharp = require('sharp');
const originalCwd = process.cwd();
const testRoot = resolve(originalCwd, '.tmp/poster-unit');
await mkdir(testRoot, { recursive: true });
const directory = await mkdtemp(join(testRoot, 'run-'));
process.chdir(directory);
const load = name => require(resolve(originalCwd, 'dist/modules/media', name));
const { toCatalogPoster, convertStoredPosters } = load('poster-image.js');
const { storeImage } = load('image-upload.js');
const { POSTERS_DIR } = load('media.constants.js');
sharp.cache(false); // Windows cannot delete files that libvips keeps open.
after(async () => { process.chdir(originalCwd); await rm(directory, { recursive: true, force: true }); });

const png = (width, height) => sharp({ create: { width, height, channels: 3, background: '#a33' } }).png().toBuffer();
const upload = buffer => ({ buffer, size: buffer.length, originalname: 'poster.png', mimetype: 'image/png' });

test('uploaded posters become catalog-sized WebP without enlarging small ones', async () => {
  const large = await sharp(await toCatalogPoster(await png(1200, 1800))).metadata();
  assert.deepEqual([large.format, large.width, large.height], ['webp', 600, 900]);
  const small = await sharp(await toCatalogPoster(await png(100, 150))).metadata();
  assert.deepEqual([small.width, small.height], [100, 150]);
  const file = upload(await png(800, 800));
  const url = await storeImage(file, 'poster');
  assert.match(url, /^\/api\/media\/posters\/poster-[0-9a-f-]{36}\.webp$/);
  assert.equal((await sharp(await readFile(file.path)).metadata()).width, 600);
});

test('avatars and actor photos are stored unchanged; a damaged poster is rejected', async () => {
  const bytes = await png(20, 20);
  const file = upload(bytes);
  assert.match(await storeImage(file, 'avatar'), /\.png$/);
  assert.deepEqual(await readFile(file.path), bytes);
  await assert.rejects(storeImage(upload(bytes.subarray(0, 8)), 'poster'), /Image must/);
});

test('stored posters are converted once; originals, external URLs and broken files are kept', async () => {
  await mkdir(POSTERS_DIR, { recursive: true });
  const original = await png(900, 1350);
  await writeFile(join(POSTERS_DIR, 'poster-old.png'), original);
  await writeFile(join(POSTERS_DIR, 'broken.jpg'), 'not an image');
  const movies = ['/api/media/posters/poster-old.png', 'https://example.com/a.png', 'broken.jpg', 'missing.png', 'seed.svg'];
  const db = { query: async (sql, params) => {
    if (sql.startsWith('SELECT')) return [...new Set(movies)].map(poster_path => ({ poster_path }));
    movies.forEach((value, i) => { if (value === params[1]) movies[i] = params[0]; });
  } };
  assert.deepEqual(await convertStoredPosters(db, POSTERS_DIR, () => {}), { converted: 1, skipped: 2, failed: 2 });
  assert.match(movies[0], /^poster-[0-9a-f-]{36}\.webp$/);
  assert.deepEqual(movies.slice(1), ['https://example.com/a.png', 'broken.jpg', 'missing.png', 'seed.svg']);
  assert.deepEqual(await readFile(join(POSTERS_DIR, 'poster-old.png')), original);
  assert.deepEqual(await convertStoredPosters(db, POSTERS_DIR, () => {}), { converted: 0, skipped: 3, failed: 2 });
});
