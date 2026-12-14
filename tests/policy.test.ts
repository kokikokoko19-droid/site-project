/** src/data/policy.ts のテスト（掲載方針 案 A）。実行: node --experimental-strip-types --test tests/policy.test.ts */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_POLICY, formatPublishReport, isKept, isPublished, loadPublishPolicy, parsePublishPolicy, publishFilter, publishReport, recentSince } from '../src/data/policy.ts';
import type { PublishContext } from '../src/data/policy.ts';
import type { Work } from '../src/data/types.ts';

const NOW = new Date('2026-11-15T03:00:00Z'); // 日本時間 2026-11-15 12:00
const empty = { actresses: [], series: [], makers: [] };
const ctx = (patch: Partial<PublishContext> = {}): PublishContext => ({ now: NOW, follow: empty, policy: { ...DEFAULT_POLICY }, ...patch });

function makeWork(patch: Partial<Work> = {}): Work {
  return {
    contentId: 'p00001', productId: null, title: '作品', url: null, affiliateUrl: null, volumeMin: 120, releasedAt: '2024-01-01T10:00:00',
    reviewCount: 0, reviewAvg: null, priceMin: null, listPrice: null, deliveries: [], imageList: null, imageSmall: null, imageLarge: null,
    sampleImages: [], sampleMovie: null, campaigns: [], genres: [], actresses: [], series: [], makers: [], labels: [], directors: [],
    rankPosition: null, fetchedAt: '2026-11-01T00:00:00.000Z', status: 'active', ...patch,
  };
}

test('recentSince: 日本時間の今日から N か月前。月末は丸める', () => {
  assert.equal(recentSince(NOW, 3), '2026-08-15');
  assert.equal(recentSince(new Date('2026-05-30T16:00:00Z'), 3), '2026-02-28'); // JST 5/31 → 2/28
  assert.equal(recentSince(new Date('2026-11-14T15:30:00Z'), 0), '2026-11-15'); // UTC では 14 日でも JST は 15 日
  assert.equal(recentSince(new Date('2026-02-15T00:00:00Z'), 3), '2025-11-15'); // 年をまたぐ
});

test('isPublished: 直近 3 か月はレビューが無くても全件。境界の日を含み、配信開始前も含む', () => {
  for (const d of ['2026-08-15T00:00:00', '2026-11-01T10:00:00', '2026-12-20T10:00:00']) assert.equal(isPublished(makeWork({ releasedAt: d }), ctx()), true, d);
  assert.equal(isPublished(makeWork({ releasedAt: '2026-08-14T23:59:00' }), ctx()), false);
});

test('isPublished: それより前はレビュー minReviews 件以上だけ。日付の無い作品も同じ扱い', () => {
  assert.equal(isPublished(makeWork({ reviewCount: 19 }), ctx()), false);
  assert.equal(isPublished(makeWork({ reviewCount: 20 }), ctx()), true);
  assert.equal(isPublished(makeWork({ releasedAt: null, reviewCount: 19 }), ctx()), false);
  assert.equal(isPublished(makeWork({ releasedAt: null, reviewCount: 25 }), ctx()), true);
  assert.equal(isPublished(makeWork({ reviewCount: 5 }), ctx({ policy: { ...DEFAULT_POLICY, minReviews: 5 } })), true);
});

test('isPublished: 人気順の上位は別枠（includeRanked で切り替え）', () => {
  const w = makeWork({ rankPosition: 120 });
  assert.equal(isPublished(w, ctx()), true);
  assert.equal(isPublished(w, ctx({ policy: { ...DEFAULT_POLICY, includeRanked: false } })), false);
});

test('isPublished: follow.json の出演者・シリーズ・メーカーの作品は別枠（includeFollowed で切り替え）', () => {
  const follow = { actresses: [{ id: '11' }], series: [{ id: '22' }], makers: [{ id: '33' }] };
  for (const patch of [{ actresses: [{ id: '11', name: 'A' }] }, { series: [{ id: '22', name: 'S' }] }, { makers: [{ id: '33', name: 'M' }] }]) {
    assert.equal(isPublished(makeWork(patch), ctx({ follow })), true);
    assert.equal(isPublished(makeWork(patch), ctx({ follow, policy: { ...DEFAULT_POLICY, includeFollowed: false } })), false);
  }
  assert.equal(isPublished(makeWork({ actresses: [{ id: '12', name: 'B' }] }), ctx({ follow })), false);
});

test('isPublished: gone の作品はどの枠でも含めない', () => {
  const w = makeWork({ status: 'gone', releasedAt: '2026-11-01T00:00:00', reviewCount: 100, rankPosition: 1 });
  assert.equal(isPublished(w, ctx()), false);
  assert.equal(publishFilter(ctx())({ ...w, status: 'active' }), true);
});

test('loadPublishPolicy: 無ければ既定、欠けた項目は既定値、型が違えば例外', () => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-test-'));
  try {
    assert.deepEqual(loadPublishPolicy(join(dir, 'none.json')), DEFAULT_POLICY);
    writeFileSync(join(dir, 'p.json'), '{"recentMonths": 6}');
    assert.deepEqual(loadPublishPolicy(join(dir, 'p.json')), { ...DEFAULT_POLICY, recentMonths: 6 });
    writeFileSync(join(dir, 'bad.json'), '{');
    assert.throws(() => loadPublishPolicy(join(dir, 'bad.json')), SyntaxError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  for (const bad of [null, [], { recentMonths: -1 }, { minReviews: 1.5 }, { includeRanked: 'yes' }, { keepMinReviews: -1 }, { keepMinReviews: '5' }]) assert.throws(() => parsePublishPolicy(bad), TypeError);
  assert.deepEqual(parsePublishPolicy({ keepMinReviews: null }), { ...DEFAULT_POLICY, keepMinReviews: null });
  assert.deepEqual(loadPublishPolicy(), { recentMonths: 3, minReviews: 20, includeRanked: true, includeFollowed: true, keepMinReviews: 5 }); // config/publish.json
});

// 残る条件（案 C、docs/00 2026-12-13）。直近枠を出てレビュー 20 件未満の作品が対象
const left = { releasedAt: '2026-08-01T10:00:00', reviewCount: 5 };

test('isKept / isPublished: 一度公開した作品は、レビュー keepMinReviews 件以上なら直近枠を出ても残る', () => {
  assert.equal(isPublished(makeWork(left), ctx()), false); // 公開した記録が無ければ残らない
  assert.equal(isPublished(makeWork({ ...left, publishedAt: '2026-10-01' }), ctx()), true);
  assert.equal(isPublished(makeWork({ ...left, reviewCount: 4, publishedAt: '2026-10-01' }), ctx()), false);
  assert.equal(isPublished(makeWork({ ...left, reviewCount: 4, publishedAt: '2026-10-01' }), ctx({ policy: { ...DEFAULT_POLICY, keepMinReviews: 1 } })), true);
  assert.equal(isPublished(makeWork({ ...left, publishedAt: '2026-10-01' }), ctx({ policy: { ...DEFAULT_POLICY, keepMinReviews: null } })), false); // 残る条件を使わない
  assert.equal(isKept(makeWork({ ...left, publishedAt: '2026-10-01', status: 'gone' }), ctx()), true); // isKept は gone を見ない
  assert.equal(isPublished(makeWork({ ...left, publishedAt: '2026-10-01', status: 'gone' }), ctx()), false); // publishFilter 側で除く
});

test('isKept: 運営者の文（copyIds）がある作品はレビューが無くても残る', () => {
  const w = makeWork({ ...left, reviewCount: 0, publishedAt: '2026-10-01' });
  assert.equal(isPublished(w, ctx()), false);
  assert.equal(isPublished(w, ctx({ copyIds: new Set(['p00001']) })), true);
  assert.equal(isPublished(w, ctx({ copyIds: new Set(['p00001']), policy: { ...DEFAULT_POLICY, keepMinReviews: null } })), false);
  assert.equal(isPublished(makeWork({ ...left, reviewCount: 0 }), ctx({ copyIds: new Set(['p00001']) })), false); // 公開した記録が無ければ残らない
});

test('publishReport: 公開対象・残った・外れた件数と、直近 7 日に直近枠を出た作品のレビュー分布', () => {
  // since は 2026-08-15。境界は 8/8〜8/14 に配信開始の作品
  const works = [
    makeWork({ contentId: 'a', releasedAt: '2026-11-01' }), // 直近枠
    makeWork({ contentId: 'b', releasedAt: '2026-08-10', reviewCount: 7, publishedAt: '2026-10-01' }), // 境界、残る
    makeWork({ contentId: 'c', releasedAt: '2026-08-12', reviewCount: 2, publishedAt: '2026-10-01' }), // 境界、外れる
    makeWork({ contentId: 'd', releasedAt: '2026-08-14', reviewCount: 0 }), // 境界、公開記録なし
    makeWork({ contentId: 'e', releasedAt: '2026-08-08', reviewCount: 25 }), // 境界、20 件以上で入る
    makeWork({ contentId: 'f', releasedAt: '2026-08-07', reviewCount: 0 }), // 境界の外
    makeWork({ contentId: 'g', releasedAt: '2026-08-14', reviewCount: 9, publishedAt: '2026-10-01', status: 'gone' }), // gone は数えない
  ];
  const r = publishReport(works, ctx());
  assert.deepEqual(r, { published: 3, kept: 1, dropped: 1, boundary: { total: 4, r0: 1, r1to4: 1, r5to19: 1, r20plus: 1 } });
  const line = formatPublishReport(r, DEFAULT_POLICY);
  assert.match(line, /公開対象 3 件/);
  assert.match(line, /残った 1 件、外れた 1 件/);
  assert.match(line, /0 件 1、1〜4 件 1、5〜19 件 1、20 件以上 1/);
  assert.match(formatPublishReport(r, { ...DEFAULT_POLICY, keepMinReviews: null }), /残る条件なし/);
});
