/** Unit tests of the public catalog cache. Run after `npm run build`. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { CatalogCache } = require('../dist/modules/media/catalog-cache.js');

function counter() {
  let calls = 0;
  return { load: async () => ++calls, calls: () => calls };
}

test('concurrent and repeated requests share one load until clear()', async () => {
  const cache = new CatalogCache();
  const { load, calls } = counter();
  assert.deepEqual(await Promise.all([cache.get('a', load), cache.get('a', load)]), [1, 1]);
  assert.equal(await cache.get('a', load), 1);
  cache.clear();
  assert.equal(await cache.get('a', load), 2);
  assert.equal(calls(), 2);
});

test('a failed load is not cached', async () => {
  const cache = new CatalogCache();
  await assert.rejects(cache.get('a', async () => { throw new Error('database down'); }), /database down/);
  assert.equal(await cache.get('a', async () => 'ok'), 'ok');
});

test('entries expire and the cache can be turned off', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const cache = new CatalogCache();
  const { load } = counter();
  await cache.get('a', load);
  t.mock.timers.tick(5001);
  assert.equal(await cache.get('a', load), 2);
  process.env.CATALOG_CACHE_TTL_MS = '0';
  t.after(() => delete process.env.CATALOG_CACHE_TTL_MS);
  assert.equal(await cache.get('a', load), 3);
  assert.equal(await cache.get('a', load), 4);
});
