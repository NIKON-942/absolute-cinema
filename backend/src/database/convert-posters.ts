import 'reflect-metadata';
import { AppDataSource } from './data-source';
import { POSTERS_DIR } from '../modules/media/media.constants';
import { convertStoredPosters } from '../modules/media/poster-image';

/** Optimizes already uploaded movie posters. Runs on every deployment and is safe to repeat. */
async function main(): Promise<void> {
  await AppDataSource.initialize();
  try {
    const { converted, skipped, failed } = await convertStoredPosters(AppDataSource, POSTERS_DIR);
    console.log(`Posters: ${converted} converted, ${skipped} already fine or external, ${failed} failed`);
  } finally {
    await AppDataSource.destroy();
  }
}

main().catch((err: unknown) => {
  console.error('Poster conversion failed:', err);
  process.exitCode = 1;
});
