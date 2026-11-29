/**
 * 作品ページの「価格の推移」の小さな折れ線（inline SVG）を作る純粋関数。JS を使わず、ビルド時に path を計算する。
 * 価格は「次の観測までその価格が続く」段階関数なので、線は段階状（横 → 縦）に描き、最後の観測から今日まで横に伸ばして、今日の位置に点を置く。
 * viewBox は固定（幅 SPARK_W、高さ SPARK_H）。幅 100% で横に伸ばして使うので、線と点は vector-effect="non-scaling-stroke" で太さを保つ
 * （点は長さ 0 の線分に丸い端。circle は横に伸びて楕円になるため）。
 * 色は CSS（.spark-line / .spark-dot。通常は --accent、買い時は --seal）。dataviz スキルに従い、線 2px、点 8px、軸と目盛は出さず、
 * role="img" と aria-label に文の要約を持たせる（同じ文を折れ線の上にも出す）。
 */

export const SPARK_W = 240;
export const SPARK_H = 40;
/** 線と点が端で切れないための余白（点の半径 4px + 線 1px） */
export const SPARK_PAD = 5;
const DAY = 86_400_000;

export type Sparkline = {
  viewBox: string;
  /** 段階状の線の path（M … H … V … H …） */
  line: string;
  /** 今日の点（長さ 0 の線分）の path */
  dot: string;
};

/** YYYY-MM-DD を暦日番号に。読めなければ null */
function dayOf(s: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isNaN(ms) ? null : Math.round(ms / DAY);
}
const r1 = (n: number): string => String(Math.round(n * 10) / 10);

/**
 * points は [YYYY-MM-DD, 価格]（並びは問わない。同じ日が重なれば後のもの）、today は YYYY-MM-DD。
 * 有効な点が 2 つ未満、today が読めない、日付の幅が無いときは null（折れ線を出さず文だけにする）。
 * 価格の幅が無い（ずっと同じ）ときは真ん中の高さの平らな線になる。
 */
export function sparkline(points: readonly (readonly [string, number])[], today: string): Sparkline | null {
  const byDay = new Map<number, number>();
  for (const [d, p] of points) {
    const day = dayOf(d);
    if (day !== null && typeof p === 'number' && Number.isFinite(p)) byDay.set(day, p);
  }
  const pts = [...byDay].sort((a, b) => a[0] - b[0]);
  const t = dayOf(today);
  if (pts.length < 2 || t === null) return null;
  const d0 = pts[0][0], d1 = Math.max(t, pts[pts.length - 1][0]);
  if (d1 <= d0) return null;
  let lo = Infinity, hi = -Infinity;
  for (const [, p] of pts) { lo = Math.min(lo, p); hi = Math.max(hi, p); }
  const innerW = SPARK_W - 2 * SPARK_PAD, innerH = SPARK_H - 2 * SPARK_PAD;
  const x = (day: number): number => SPARK_PAD + ((day - d0) / (d1 - d0)) * innerW;
  const y = (p: number): number => (hi === lo ? SPARK_H / 2 : SPARK_PAD + (1 - (p - lo) / (hi - lo)) * innerH);
  let line = `M${r1(x(pts[0][0]))} ${r1(y(pts[0][1]))}`;
  for (let i = 1; i < pts.length; i++) line += `H${r1(x(pts[i][0]))}V${r1(y(pts[i][1]))}`;
  const last = pts[pts.length - 1];
  const xt = x(d1), yt = y(last[1]);
  if (last[0] < d1) line += `H${r1(xt)}`;
  return { viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, line, dot: `M${r1(xt)} ${r1(yt)}h0` };
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * 折れ線の SVG（文字列）。label は読み上げ用の要約（1 行目の文と同じ）。bargain なら class に bargain を足す（色は CSS）。
 * sparkline が null なら null
 */
export function sparklineSvg(points: readonly (readonly [string, number])[], today: string, label: string, opts: { bargain?: boolean } = {}): string | null {
  const s = sparkline(points, today);
  if (s === null) return null;
  return `<svg class="spark${opts.bargain ? ' bargain' : ''}" viewBox="${s.viewBox}" width="100%" height="${SPARK_H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}" focusable="false">`
    + `<path class="spark-line" d="${s.line}" fill="none" stroke-width="2" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
    + `<path class="spark-dot" d="${s.dot}" fill="none" stroke-width="8" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`
    + '</svg>';
}
