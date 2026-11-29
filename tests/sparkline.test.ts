/** src/lib/sparkline.ts のテスト（作品ページの「価格の推移」の折れ線）。実行: node --experimental-strip-types --test tests/sparkline.test.ts */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SPARK_H, SPARK_PAD, SPARK_W, sparkline, sparklineSvg } from '../src/lib/sparkline.ts';

test('点が 2 つ未満・today が読めない・日付の幅が無いときは null', () => {
  assert.equal(sparkline([], '2026-11-01'), null);
  assert.equal(sparkline([['2026-10-01', 1000]], '2026-11-01'), null);
  assert.equal(sparkline([['2026-10-01', 1000], ['2026/10/15', 900]], '2026-11-01'), null); // 読めない日付は除かれて 1 点
  assert.equal(sparkline([['2026-10-01', 1000], ['2026-10-01', 900]], '2026-10-01'), null); // 同じ日は 1 点
  assert.equal(sparkline([['2026-10-01', 1000], ['2026-10-15', NaN]], '2026-11-01'), null); // 数でない価格は除く
  assert.equal(sparkline([['2026-10-01', 1000], ['2026-10-15', 900]], 'いつか'), null);
  assert.equal(sparklineSvg([], '2026-11-01', 'x'), null);
});

test('段階状の線: 横（H）→ 縦（V）で進み、最後の観測から今日まで横に伸ばし、今日の位置に点を置く。viewBox は固定', () => {
  const s = sparkline([['2026-10-01', 2000], ['2026-10-11', 1000]], '2026-10-21')!;
  assert.deepEqual([SPARK_W, SPARK_H, SPARK_PAD], [240, 40, 5]);
  assert.equal(s.viewBox, '0 0 240 40');
  // 高い価格が上（y 小）、安い価格が下。10 日 / 20 日 で横の真ん中。右端は今日
  assert.equal(s.line, 'M5 5H120V35H235');
  assert.equal(s.dot, 'M235 35h0');
});

test('価格が同じなら真ん中の高さの平らな線。today が最後の点より前なら最後の点が右端。並びは問わず同じ日は後のもの', () => {
  const flat = sparkline([['2026-10-01', 500], ['2026-10-02', 500]], '2026-10-03')!;
  assert.equal(flat.line, 'M5 20H120V20H235');
  const back = sparkline([['2026-10-11', 1000], ['2026-10-01', 2000], ['2026-10-11', 900]], '2026-10-05')!;
  assert.equal(back.line, 'M5 5H235V35');
  assert.equal(back.dot, 'M235 35h0');
  // 小数は 1 桁に丸める
  const third = sparkline([['2026-10-01', 2000], ['2026-10-02', 1000]], '2026-10-04')!;
  assert.equal(third.line, 'M5 5H81.7V35H235');
});

test('sparklineSvg: role="img" と aria-label（エスケープ）、幅 100%・高さ 40・non-scaling-stroke の線と点。買い時は class に bargain', () => {
  const svg = sparklineSvg([['2026-10-01', 2000], ['2026-10-11', 1000]], '2026-10-21', '90 日の最安 1,000円（10/11）・最高 <"2,000円"> & x')!;
  assert.match(svg, /^<svg class="spark" viewBox="0 0 240 40" width="100%" height="40" preserveAspectRatio="none" role="img" aria-label="90 日の最安 1,000円（10\/11）・最高 &lt;&quot;2,000円&quot;&gt; &amp; x" focusable="false">/);
  assert.equal((svg.match(/vector-effect="non-scaling-stroke"/g) ?? []).length, 2);
  assert.match(svg, /<path class="spark-line" d="M5 5H120V35H235" fill="none" stroke-width="2"/);
  assert.match(svg, /<path class="spark-dot" d="M235 35h0" fill="none" stroke-width="8" stroke-linecap="round"/);
  assert.ok(svg.endsWith('</svg>'));
  assert.ok(!svg.includes('<circle'));
  assert.match(sparklineSvg([['2026-10-01', 2000], ['2026-10-11', 1000]], '2026-10-21', 'x', { bargain: true })!, /^<svg class="spark bargain"/);
});
