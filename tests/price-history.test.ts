/** src/data/price-history.ts のテスト（純粋な規則: 観測日・sale_end・行を書くか・CSV）。
 *  実行: node --experimental-strip-types --test tests/price-history.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CSV_COLUMNS, LIVENESS_DAYS, dayDiff, jstDate, parseCsv, saleEndOn, shouldRecord, toCsv } from '../src/data/price-history.ts';
import type { PriceRow } from '../src/data/types.ts';

const row = (patch: Partial<PriceRow> = {}): PriceRow => ({ contentId: 'a', seenOn: '2026-11-01', priceMin: 980, listPrice: 1980, saleEnd: null, ...patch });
const HEADER = CSV_COLUMNS.join(',');

test('jstDate: 日本時間の日付（UTC の 15 時以降は翌日）。読めない値は null', () => {
  assert.equal(jstDate('2026-11-01T14:59:59Z'), '2026-11-01');
  assert.equal(jstDate('2026-11-01T15:00:00Z'), '2026-11-02');
  assert.equal(jstDate('2026-11-01T20:00:00.000Z'), '2026-11-02');
  assert.deepEqual([jstDate('いつか'), jstDate(''), jstDate(null), jstDate(undefined)], [null, null, null, null]);
});

test('dayDiff は日付の差（a − b）。saleEndOn はその日に続いているキャンペーンの最も早い終了日', () => {
  assert.equal(dayDiff('2026-11-08', '2026-11-01'), 7);
  assert.equal(dayDiff('2026-11-01', '2026-11-08'), -7);
  assert.equal(dayDiff('2027-01-01', '2026-12-31'), 1);
  assert.ok(Number.isNaN(dayDiff('2026/11/01', '2026-11-08')));
  const c = (begin: string | null, end: string | null) => ({ title: 'c', begin, end });
  assert.equal(saleEndOn([c('2026-11-01T00:00:00', '2026-11-30T23:59:59'), c(null, '2026-11-20T23:59:59')], '2026-11-15'), '2026-11-20');
  // 終わったもの・まだ始まっていないもの・終了日の無いものは数えない
  assert.equal(saleEndOn([c(null, '2026-11-14T23:59:59'), c('2026-11-20T00:00:00', '2026-11-25T00:00:00'), c(null, null)], '2026-11-15'), null);
  assert.equal(saleEndOn([c(null, '2026-11-15T00:00:00')], '2026-11-15'), '2026-11-15'); // 今日終わる
  assert.equal(saleEndOn([], '2026-11-15'), null);
  assert.equal(saleEndOn(undefined, '2026-11-15'), null);
});

test('shouldRecord: 行が無い・値が変わった・7 日以上たった → 書く。同じ値で 6 日以内（同じ日を含む）→ 書かない', () => {
  const base = row();
  assert.equal(LIVENESS_DAYS, 7);
  assert.equal(shouldRecord(null, base), true);
  assert.equal(shouldRecord(base, row()), false);
  assert.equal(shouldRecord(base, row({ seenOn: '2026-11-07' })), false);
  assert.equal(shouldRecord(base, row({ seenOn: '2026-11-08' })), true);
  assert.equal(shouldRecord(base, row({ priceMin: 780 })), true);
  assert.equal(shouldRecord(base, row({ priceMin: null })), true);
  assert.equal(shouldRecord(base, row({ listPrice: null })), true);
  assert.equal(shouldRecord(base, row({ saleEnd: '2026-11-10' })), true);
  assert.equal(shouldRecord(row({ saleEnd: '2026-11-10' }), row()), true); // セールが終わった（sale_end が消えた）
});

test('CSV: 見出し・空欄の NULL・引用符を往復し、BOM と CRLF と空行を受け、壊れた入力は例外', () => {
  const rows = [row(), row({ seenOn: '2026-11-08', priceMin: null, listPrice: null, saleEnd: '2026-11-10' }), row({ contentId: 'a,"b"' })];
  const csv = toCsv(rows);
  const lines = csv.split('\n');
  assert.deepEqual([lines[0], lines[1], lines[2], lines[3], lines[4]], [HEADER, 'a,2026-11-01,980,1980,', 'a,2026-11-08,,,2026-11-10', '"a,""b""",2026-11-01,980,1980,', '']);
  assert.deepEqual(parseCsv(csv), rows);
  assert.deepEqual(parseCsv(`${HEADER}\n\n`), []);
  assert.deepEqual(parseCsv(`﻿${HEADER}\r\na,2026-11-01,980,1980,\r\n`), [row()]);
  assert.throws(() => parseCsv('id,seen_on\n'), SyntaxError);
  assert.throws(() => parseCsv(`${HEADER}\na,2026-11-01,abc,,\n`), SyntaxError);
  assert.throws(() => parseCsv(`${HEADER}\na,20261101,980,,\n`), SyntaxError);
  assert.throws(() => parseCsv(`${HEADER}\na,2026-11-01,980,,11-10\n`), SyntaxError);
  assert.throws(() => parseCsv(`${HEADER}\n,2026-11-01,980,,\n`), SyntaxError);
  assert.throws(() => parseCsv(`${HEADER}\na,2026-11-01,980\n`), SyntaxError);
});
