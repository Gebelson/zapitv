import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { ContentType, type ContentItem } from '../types';

// Two module lifetimes share only the browser storage used by the catalogue.
mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.UTC(2026, 9, 1) });
try {
  const { catalogEligibilityService: first } = await import('../src/core/catalog/CatalogEligibilityService');
  const values = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key)
  };
  Object.defineProperty(globalThis, 'window', { value: { localStorage }, configurable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true });

  const item: ContentItem = {
    id: 'catalogue-reload-test', title: 'Filme de teste', type: ContentType.MOVIE,
    year: 2010, rating: 0, image: ''
  };
  first.markUnavailable(item.id, item.title, ['Nenhuma fonte verificada']);
  const before = first.getRecord(item.id);
  assert.equal(before?.playbackStatus, 'UNAVAILABLE_CONFIRMED');
  assert.equal(before.validSourceCount, 0);
  const storageKey = 'zapitv_catalog_eligibility_v2';
  const legacy = { ...before, canonicalId: 'legacy-zero-sources', playbackStatus: 'AVAILABLE', isPubliclyPlayable: true };
  localStorage.setItem(storageKey, JSON.stringify([...JSON.parse(localStorage.getItem(storageKey)!), legacy]));

  const moduleUrl = new URL('../src/core/catalog/CatalogEligibilityService.ts', import.meta.url);
  moduleUrl.search = 'reload';
  const { catalogEligibilityService: reloaded } = await import(moduleUrl.href) as typeof import('../src/core/catalog/CatalogEligibilityService');
  assert.notEqual(reloaded, first);
  assert.deepEqual(reloaded.getRecord(item.id), before);
  assert.equal(reloaded.getRecord(legacy.canonicalId)?.playbackStatus, 'EXPIRED');
  assert.equal(reloaded.getRecord(legacy.canonicalId)?.isPubliclyPlayable, false);
  assert.deepEqual(reloaded.filterEligibleItemsSync([item]), [item], 'Um filme lançado continua visível');

  const { providerRegistry } = await import('../src/core/providers/providerRegistry');
  const { mediaAvailabilityIndex } = await import('../src/core/catalog/MediaAvailabilityIndex');
  const series = { ...item, id: 'test-series', type: ContentType.SERIES };
  let outcome: 'SUCCESS_EMPTY' | 'TIMEOUT' = 'SUCCESS_EMPTY';
  const resolve: typeof providerRegistry.resolveStreams = async (_type, _id, _episode, options) => {
    options?.onProviderResult?.({
      providerId: 'test', providerName: 'Test', outcome, durationMs: 1, streamCount: 0
    });
    return [];
  };
  mock.method(providerRegistry, 'resolveStreams', resolve);
  const empty = await reloaded.evaluateItem(series);
  assert.equal(empty.playbackStatus, 'UNAVAILABLE_CONFIRMED');
  assert.equal(empty.isPubliclyPlayable, false);
  assert.equal(empty.availableEpisodeCount, 0);
  assert.equal(mediaAvailabilityIndex.getStatus(series.id), 'UNAVAILABLE_CONFIRMED');
  assert.deepEqual(reloaded.filterEligibleItemsSync([series]), [series]);

  outcome = 'TIMEOUT';
  const failed = await reloaded.evaluateItem(series);
  assert.equal(failed.playbackStatus, 'TEMPORARY_ERROR');
  assert.equal(failed.isPubliclyPlayable, false);
  assert.equal(mediaAvailabilityIndex.getStatus(series.id), 'TEMPORARY_ERROR');
  assert.ok(failed.expiresAt < empty.expiresAt);
  outcome = 'SUCCESS_EMPTY';
  assert.equal((await reloaded.evaluateItem(series)).playbackStatus, 'UNAVAILABLE_CONFIRMED');
} finally {
  mock.restoreAll();
  Reflect.deleteProperty(globalThis, 'localStorage');
  Reflect.deleteProperty(globalThis, 'window');
  mock.timers.reset();
}
