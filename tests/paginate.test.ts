// ページ分割（src/lib/paginate.ts）のテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAP, pageNumbers, paginate } from '../src/lib/paginate.ts';

test('paginate: size 件ずつ。端数は最後のページ、空なら 0 ページ。元の配列は変えない', () => {
  assert.deepEqual(paginate([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(paginate([1, 2], 2), [[1, 2]]);
  assert.deepEqual(paginate([1], 120), [[1]]);
  assert.deepEqual(paginate([], 120), []);
  const src = [1, 2, 3];
  paginate(src, 2);
  assert.deepEqual(src, [1, 2, 3]);
  assert.throws(() => paginate([1], 0), RangeError);
  assert.throws(() => paginate([1], 1.5), RangeError);
});

test('pageNumbers: 1 ページだけなら [1]（total が 0 以下や current が範囲外でも）', () => {
  assert.deepEqual(pageNumbers(1, 1), [1]);
  assert.deepEqual(pageNumbers(1, 0), [1]);
  assert.deepEqual(pageNumbers(5, 1), [1]);
});

test('pageNumbers: 35 ページで現在 1・18・35 のとき、先頭・末尾・前後 2 つを残して間を省く', () => {
  assert.deepEqual(pageNumbers(1, 35), [1, 2, 3, GAP, 35]);
  assert.deepEqual(pageNumbers(18, 35), [1, GAP, 16, 17, 18, 19, 20, GAP, 35]);
  assert.deepEqual(pageNumbers(35, 35), [1, GAP, 33, 34, 35]);
});

test('pageNumbers: 抜けが 1 ページだけなら番号を出す。全部つながるときは省略なし', () => {
  assert.deepEqual(pageNumbers(5, 35), [1, 2, 3, 4, 5, 6, 7, GAP, 35]);
  assert.deepEqual(pageNumbers(31, 35), [1, GAP, 29, 30, 31, 32, 33, 34, 35]);
  assert.deepEqual(pageNumbers(3, 5), [1, 2, 3, 4, 5]);
  assert.deepEqual(pageNumbers(2, 7), [1, 2, 3, 4, GAP, 7]);
  assert.deepEqual(pageNumbers(40, 35), [1, GAP, 33, 34, 35]); // 範囲外は末尾に寄せる
});
