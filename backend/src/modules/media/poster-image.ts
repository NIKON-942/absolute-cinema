import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

// A catalog card is about 200 CSS px wide, so this stays sharp on high-density screens.
export const POSTER_MAX_WIDTH = 600;
export const POSTER_MAX_HEIGHT = 900;
const POSTER_QUALITY = 80;
const MAX_INPUT_PIXELS = 50_000_000;

/** Re-encodes a poster as WebP that fits the catalog size. Smaller images are not enlarged. */
export function toCatalogPoster(source: Buffer): Promise<Buffer> {
  return sharp(source, { limitInputPixels: MAX_INPUT_PIXELS })
    .autoOrient()
    .resize({ width: POSTER_MAX_WIDTH, height: POSTER_MAX_HEIGHT, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: POSTER_QUALITY })
    .toBuffer();
}

async function isCatalogPoster(source: Buffer): Promise<boolean> {
  const { format, width, height } = await sharp(source).metadata();
  return format === 'webp' && width <= POSTER_MAX_WIDTH && height <= POSTER_MAX_HEIGHT;
}

type Database = { query(sql: string, params?: unknown[]): Promise<unknown> };
export type ConversionReport = { converted: number; skipped: number; failed: number };

const LOCAL_POSTER = /^(?:\/api\/media\/posters\/)?([^/\\:]+\.(?:jpe?g|png|webp))$/i;

/**
 * Converts posters that were stored before uploads were optimized and points the movies to the
 * new files. External URLs are left alone. Originals stay on disk, so old links keep working.
 * Safe to run repeatedly.
 */
export async function convertStoredPosters(
  db: Database,
  directory: string,
  log: (message: string) => void = console.log,
): Promise<ConversionReport> {
  const rows = await db.query('SELECT DISTINCT poster_path FROM movies WHERE poster_path IS NOT NULL') as { poster_path: string }[];
  const report: ConversionReport = { converted: 0, skipped: 0, failed: 0 };
  for (const { poster_path: reference } of rows) {
    const file = LOCAL_POSTER.exec(reference)?.[1];
    if (!file || file !== basename(file)) { report.skipped++; continue; }
    let target: string | undefined;
    try {
      const source = await readFile(join(directory, file));
      if (await isCatalogPoster(source)) { report.skipped++; continue; }
      const output = await toCatalogPoster(source);
      const name = `poster-${randomUUID()}.webp`;
      target = join(directory, name);
      await writeFile(target, output, { flag: 'wx' });
      // The condition on the old value keeps a poster that was replaced in the meantime.
      await db.query('UPDATE movies SET poster_path = $1 WHERE poster_path = $2', [name, reference]);
      report.converted++;
      log(`${file} -> ${name} (${source.length} -> ${output.length} bytes)`);
    } catch (error) {
      if (target) await rm(target, { force: true });
      report.failed++;
      log(`Poster ${file} was not converted: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return report;
}
