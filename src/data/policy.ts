/**
 * 掲載方針（docs/00 の 2026-11-15 の決定「案 A」）。config/publish.json の値で、サイトに出す作品を決める。
 * - 配信開始日が now から recentMonths か月以内の作品は全件
 * - それより前（配信開始日が無い作品を含む）は、レビュー minReviews 件以上のもの
 * - 別枠: 人気順の上位（rankPosition が数値。includeRanked）と、follow.json の出演者・シリーズ・メーカーの作品（includeFollowed）
 * - status が gone の作品は含めない
 * - 残る条件（案 C、docs/00 2026-12-13）: 一度公開対象になった作品（publishedAt あり）は、上の条件から外れても、レビュー keepMinReviews 件以上か
 *   運営者の文（copyIds）があれば残す。keepMinReviews が null なら残る条件は使わない（外れたら 404）
 * DB には全件が入っている前提で、derive と export がこの判定で絞る。月の数え方は日本時間の暦日。
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FollowConfig } from './ingest-follow.ts';
import type { Work } from './types.ts';

export type PublishPolicy = { recentMonths: number; minReviews: number; includeRanked: boolean; includeFollowed: boolean; keepMinReviews: number | null };
/** copyIds は運営者の文（data/copy.json）がある作品の content_id。省くと「運営者の文あり」の残る条件は効かない */
export type PublishContext = { now: Date; follow: FollowConfig; policy: PublishPolicy; copyIds?: ReadonlySet<string> };

/** 既定の設定ファイル（リポジトリ直下の config/publish.json） */
export const DEFAULT_PUBLISH_PATH = fileURLToPath(new URL('../../config/publish.json', import.meta.url));
export const DEFAULT_POLICY: PublishPolicy = { recentMonths: 3, minReviews: 20, includeRanked: true, includeFollowed: true, keepMinReviews: 5 };

const JST = 9 * 3_600_000;

/** JSON の値を検証して方針にする。欠けた項目は既定値、型が違えば例外（黙って全件公開・全件非公開にしない） */
export function parsePublishPolicy(raw: unknown): PublishPolicy {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new TypeError('publish: オブジェクトで指定してください');
  const o = raw as Record<string, unknown>, out = { ...DEFAULT_POLICY };
  for (const k of ['recentMonths', 'minReviews'] as const) {
    if (o[k] === undefined) continue;
    if (!Number.isInteger(o[k]) || (o[k] as number) < 0) throw new TypeError(`publish: ${k} は 0 以上の整数で指定してください`);
    out[k] = o[k] as number;
  }
  for (const k of ['includeRanked', 'includeFollowed'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'boolean') throw new TypeError(`publish: ${k} は true か false で指定してください`);
    out[k] = o[k] as boolean;
  }
  if (o.keepMinReviews !== undefined) {
    if (o.keepMinReviews !== null && (!Number.isInteger(o.keepMinReviews) || (o.keepMinReviews as number) < 0)) {
      throw new TypeError('publish: keepMinReviews は 0 以上の整数か null（残る条件を使わない）で指定してください');
    }
    out.keepMinReviews = o.keepMinReviews as number | null;
  }
  return out;
}

/** 方針を読む。ファイルが無ければ既定値（案 A） */
export function loadPublishPolicy(path: string = DEFAULT_PUBLISH_PATH): PublishPolicy {
  if (!existsSync(path)) return { ...DEFAULT_POLICY };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { throw new SyntaxError(`publish: ${path} を JSON として読めません`); }
  return parsePublishPolicy(raw);
}

/** 直近枠の始まりの日（YYYY-MM-DD。日本時間の今日から recentMonths か月前。月末は丸める: 5/31 の 3 か月前は 2/28 か 2/29） */
export function recentSince(now: Date, months: number): string {
  const t = new Date(now.getTime() + JST); // 日本時間の日付を UTC の項目で読む
  const y = t.getUTCFullYear(), m = t.getUTCMonth() - months, d = t.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(); // さかのぼった月の末日
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}

/** 判定関数を作る（follow の ID と境界日を先に求める。多数の作品を判定するときはこちら） */
export function publishFilter(ctx: PublishContext): (work: Work) => boolean {
  const { policy, follow } = ctx, since = recentSince(ctx.now, policy.recentMonths);
  const ids = (list: { id: string }[]) => new Set(list.map((e) => String(e.id)));
  const fa = ids(follow.actresses), fs = ids(follow.series), fm = ids(follow.makers);
  const hit = (refs: { id: string }[], set: Set<string>) => refs.some((r) => set.has(String(r.id)));
  const enters = (w: Work): boolean => {
    const d = /^\d{4}-\d{2}-\d{2}/.test(w.releasedAt ?? '') ? (w.releasedAt as string).slice(0, 10) : null; // normalize で ISO にそろっている
    if (d !== null && d >= since) return true; // 配信開始前の作品も直近に含める
    if (w.reviewCount >= policy.minReviews) return true;
    if (policy.includeRanked && typeof w.rankPosition === 'number') return true;
    return policy.includeFollowed && (hit(w.actresses, fa) || hit(w.series, fs) || hit(w.makers, fm));
  };
  const keeps = (w: Work): boolean => isKept(w, ctx);
  return (w) => w.status !== 'gone' && (enters(w) || keeps(w));
}

/** 残る条件（案 C）だけの判定。入る条件は見ない。gone も見ない（publishFilter 側で除く） */
export function isKept(w: Work, ctx: PublishContext): boolean {
  const k = ctx.policy.keepMinReviews;
  if (k === null || !w.publishedAt) return false;
  return w.reviewCount >= k || (ctx.copyIds?.has(w.contentId) ?? false);
}

/** 公開判定の内訳（日次の要約に出す。docs/07 3.3） */
export type PublishReport = {
  published: number;      // 公開対象の件数
  kept: number;           // 入る条件から外れたが、残る条件で残った件数
  dropped: number;        // 一度公開対象になったが、今回は外れた件数（404 になる）
  boundary: { total: number; r0: number; r1to4: number; r5to19: number; r20plus: number }; // 直近 7 日に直近枠を出た作品のレビュー件数の分布
};

/** active の作品から公開判定の内訳を数える。boundary は配信開始日が [since − 7 日, since) の作品 */
export function publishReport(active: readonly Work[], ctx: PublishContext): PublishReport {
  const sinceDay = recentSince(ctx.now, ctx.policy.recentMonths);
  const fromDay = new Date(Date.parse(`${sinceDay}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const enterOnly = publishFilter({ ...ctx, policy: { ...ctx.policy, keepMinReviews: null } });
  const full = publishFilter(ctx);
  const r: PublishReport = { published: 0, kept: 0, dropped: 0, boundary: { total: 0, r0: 0, r1to4: 0, r5to19: 0, r20plus: 0 } };
  for (const w of active) {
    if (w.status === 'gone') continue;
    const pub = full(w);
    if (pub) r.published++;
    if (pub && !enterOnly(w)) r.kept++;
    if (!pub && w.publishedAt) r.dropped++;
    const d = (w.releasedAt ?? '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d >= fromDay && d < sinceDay) {
      r.boundary.total++;
      const n = w.reviewCount;
      if (n === 0) r.boundary.r0++; else if (n < 5) r.boundary.r1to4++; else if (n < 20) r.boundary.r5to19++; else r.boundary.r20plus++;
    }
  }
  return r;
}

/** 要約用の 1 行（本文は含まない） */
export function formatPublishReport(r: PublishReport, policy: PublishPolicy): string {
  const keep = policy.keepMinReviews === null ? '残る条件なし' : `残る条件: レビュー ${policy.keepMinReviews} 件以上か運営者の文あり`;
  const b = r.boundary;
  return `公開対象 ${r.published} 件（${keep}。残った ${r.kept} 件、外れた ${r.dropped} 件）。直近 7 日に直近枠を出た ${b.total} 件のレビュー件数: 0 件 ${b.r0}、1〜4 件 ${b.r1to4}、5〜19 件 ${b.r5to19}、20 件以上 ${b.r20plus}`;
}

/** 1 件の判定 */
export function isPublished(work: Work, ctx: PublishContext): boolean {
  return publishFilter(ctx)(work);
}
