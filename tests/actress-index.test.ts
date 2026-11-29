// 出演者一覧の並びと行分け（src/lib/actress-index.ts）のテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog } from '../src/lib/catalog.ts';
import type { CatalogWork } from '../src/lib/catalog.ts';
import { INDEX_PER_PAGE, ROWS, actressIndex, rowDef, rowEntries, rowOf } from '../src/lib/actress-index.ts';

function mk(id: string, over: Partial<CatalogWork> = {}): CatalogWork {
  return {
    contentId: id, productId: null, title: `作品 ${id}`, url: null, affiliateUrl: null,
    volumeMin: 120, releasedAt: '2026-10-01', reviewCount: 10, reviewAvg: 4.0, priceMin: 1480, listPrice: 1980,
    deliveries: [], imageList: null, imageSmall: null, imageLarge: null, sampleImages: [], sampleMovie: null, campaigns: [],
    genres: [], actresses: [], series: [], makers: [], labels: [], directors: [],
    rankPosition: null, fetchedAt: '2026-11-01T00:00:00Z', status: 'active',
    derivedLabels: [], similarIds: [], outboundUrl: null, price: null, ...over,
  };
}
const ref = (id: string, name: string) => ({ id, name });
const profile = (id: string, name: string, ruby: string | null) => ({
  id, name, ruby, birthday: null, bloodType: null, hobby: null, prefectures: null, height: null, bust: null, waist: null, hip: null, cup: null, listUrl: null, fetchedAt: null,
});

/** 加藤（ふりがなで か行）、さとう（名前で さ行）、ABC（英数ほか）、名前なし（一覧に出ない）。人気は ABC > さとう > 加藤 */
function catalog() {
  const c = buildCatalog([
    mk('0001', { reviewCount: 5, actresses: [ref('k1', '加藤')] }),
    mk('0002', { reviewCount: 20, actresses: [ref('s1', 'さとう')] }),
    mk('0003', { reviewCount: 30, actresses: [ref('x1', 'ABC')] }),
    mk('0004', { reviewCount: 99, actresses: [ref('n1', '')] }),
  ]);
  c.actressProfiles.set('k1', profile('k1', '加藤', 'かとう'));
  c.actressProfiles.set('s1', profile('s1', 'さとう', null)); // ふりがな無しは名前で判定
  return c;
}

test('ROWS は あ〜わ行と英数ほかの 11 行。slug から引ける', () => {
  assert.deepEqual(ROWS.map((r) => r.slug), ['a', 'ka', 'sa', 'ta', 'na', 'ha', 'ma', 'ya', 'ra', 'wa', 'other']);
  assert.deepEqual(rowDef('ka'), { slug: 'ka', key: 'か', label: 'か行' });
  assert.deepEqual(rowDef('other'), { slug: 'other', key: '英数ほか', label: '英数ほか' });
  assert.equal(rowDef('zz'), undefined);
  assert.equal(INDEX_PER_PAGE, 120);
});

test('rowOf: プロフィールのふりがな → 名前 → 英数ほか', () => {
  const c = catalog();
  assert.equal(rowOf(c, { id: 'k1', name: '加藤' }), 'ka');
  assert.equal(rowOf(c, { id: 's1', name: 'さとう' }), 'sa');
  assert.equal(rowOf(c, { id: 'x1', name: 'ABC' }), 'other');
  assert.equal(rowOf(c, { id: 'none', name: 'パン' }), 'ha'); // 半濁点は外す
});

test('actressIndex: 名前のある出演者を人気順に並べ、通し順位と行を付ける。行ページでも順位は通し番号', () => {
  const c = catalog();
  const all = actressIndex(c);
  assert.deepEqual(all.map((e) => [e.rank, e.stat.id, e.row]), [[1, 'x1', 'other'], [2, 's1', 'sa'], [3, 'k1', 'ka']]);
  assert.deepEqual(rowEntries(c, 'ka').map((e) => [e.rank, e.stat.id]), [[3, 'k1']]);
  assert.deepEqual(rowEntries(c, 'a'), []);
  assert.equal(actressIndex(c), actressIndex(c)); // 同じ catalog なら同じ配列
});
