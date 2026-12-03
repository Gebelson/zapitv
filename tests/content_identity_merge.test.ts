import assert from 'node:assert/strict';
import { ContentType, type ContentItem } from '../types';
import { sameContent, uniqueByContentIdentity } from '../src/core/storage/watchState';

function item(id: string, fields: Partial<ContentItem> = {}): ContentItem {
  return { id, title: id, type: ContentType.MOVIE, year: 2000, image: '', rating: 0, ...fields };
}

const reference = (items: ContentItem[]) => items.filter((current, i) =>
  !items.slice(0, i).some(previous => sameContent(previous, current)));

const cases = [
  item('local', { imdbId: 'tt0000121' }),
  item('bridge', { imdbId: 'tt0000121', tmdbId: '121' }),
  item('movie:tmdb:121'),
  item('tmdb-121', { type: ContentType.SERIES }),
  item('anime:tmdb:121', { type: ContentType.ANIME, mediaFormat: 'movie' }),
  item('tv:onepiece', { type: ContentType.SERIES, title: 'One Piece', tmdbId: '37854', year: 1999 }),
  item('anime:onepiece', { type: ContentType.ANIME, title: 'One Piece', imdbId: 'tt0388629', year: 1999 }),
  item('shared', { type: ContentType.ANIME, mediaFormat: 'movie' }),
  item('shared', { type: ContentType.ANIME, mediaFormat: 'series' }),
  item('same title 1', { title: 'A' }),
  item('same title 2', { title: 'A' })
];
assert.deepEqual(uniqueByContentIdentity(cases.slice(0, 5)), [cases[0], cases[3], cases[4]]);
for (let i = 0; i < cases.length; i++) {
  const rotated = [...cases.slice(i), ...cases.slice(0, i), ...cases];
  assert.deepEqual(uniqueByContentIdentity(rotated), reference(rotated));
}
if (process.argv.includes('--benchmark')) {
  const catalog = Array.from({ length: 1500 }, (_, i) => item('tmdb-' + i));
  const start = performance.now();
  const expected = reference(catalog);
  const split = performance.now();
  const merged = uniqueByContentIdentity(catalog);
  const end = performance.now();
  assert.deepEqual(merged, expected);
  console.log(`1500 unique movie records: reference ${(split-start).toFixed(1)} ms, indexed ${(end-split).toFixed(1)} ms`);
}
console.log('Content identity merge passed');
