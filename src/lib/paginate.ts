/**
 * ページ分割の小さな道具（出演者一覧など）。Astro のページ生成とテストの双方から使うため、Node 固有の API は使わない。
 */

/** list を size 件ずつに分ける。空の list は 0 ページ（[]）。size は 1 以上の整数 */
export function paginate<T>(list: readonly T[], size: number): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`size は 1 以上の整数にしてください: ${size}`);
  const pages: T[][] = [];
  for (let i = 0; i < list.length; i += size) pages.push(list.slice(i, i + size));
  return pages;
}

/** ページ番号列の省略の印 */
export const GAP = '…';
export type PageNumber = number | typeof GAP;

/**
 * ページ送りに並べる番号。先頭・末尾・現在の前後 around（既定 2）を残し、抜けた区間は '…' 1 つにまとめる。
 * 抜けが 1 ページだけの区間は '…' の代わりに番号そのものを出す（「1 … 3」より「1 2 3」）。
 * total が 1 以下なら [1]。current が範囲の外なら両端に寄せる
 */
export function pageNumbers(current: number, total: number, around = 2): PageNumber[] {
  const n = Math.max(1, Math.floor(total));
  const cur = Math.min(n, Math.max(1, Math.floor(current)));
  const keep = new Set<number>([1, n]);
  for (let k = cur - around; k <= cur + around; k++) if (k >= 1 && k <= n) keep.add(k);
  const sorted = [...keep].sort((a, b) => a - b);
  const out: PageNumber[] = [];
  sorted.forEach((p, i) => {
    if (i > 0) {
      const gap = p - (sorted[i - 1] as number);
      if (gap === 2) out.push(p - 1);
      else if (gap > 2) out.push(GAP);
    }
    out.push(p);
  });
  return out;
}
