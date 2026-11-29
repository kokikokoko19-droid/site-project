/**
 * FANZA API の取り込み処理（差分更新）。cli.ts はここから呼ぶ。
 * - ingestWindow / ingestRecent: 期間の窓で新着・更新を取り込む（窓の分割は ingest-windows.ts）
 * - refreshExisting: active の作品を1件ずつ再取得して更新し、配信終了（gone）を判定する（publish を渡すと公開対象を優先する）
 * - ingestRanked: 人気順（sort=rank）の上位を取り込み、順位を付ける
 * - ingestSynthetic: API を使わず合成データを入れる（開発・テスト用）
 * どの関数も処理後に meta の last_ingest_at を更新する。ログは onProgress で渡し、console には出さない。
 * 例外は握りつぶさず上に投げる（途中までに upsert した分は残る）。
 */
import type { Db } from './db.ts';
import { normalizeItems } from './normalize.ts';
import { publishFilter } from './policy.ts';
import type { PublishContext } from './policy.ts';
import { jstDate } from './price-history.ts';
import { syntheticItemList, syntheticPriceHistory } from './synthetic.ts';
import { MAX_OFFSET, ingestWindow, secondsToApiDate, upsertInChunks } from './ingest-windows.ts';
import type { IngestClient, IngestProgress, WindowResult } from './ingest-windows.ts';
import type { Work } from './types.ts';

export { ingestWindow };
export type { IngestClient, IngestProgress, WindowResult };

/** 各関数に共通の任意オプション（now は時計の差し替え用、onProgress はログの受け口） */
type Common = { now?: () => Date; onProgress?: (info: IngestProgress) => void };
const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 3_600_000;

function checkInt(name: string, v: unknown, min: number): void {
  if (!Number.isInteger(v) || (v as number) < min) throw new RangeError(`${name} は ${min} 以上の整数で指定してください: ${String(v)}`);
}

/**
 * 今日から days 日前〜今日の窓で ingestWindow を呼ぶ。API の日時のタイムゾーンは未確認（docs/03）なので、
 * UTC と JST のどちらで解釈されても取りこぼさないよう、始点は UTC の日付、終点は JST の日付から決めて広めに取る。
 * 重なった分は upsert が上書きするだけで害はない。
 */
export async function ingestRecent(
  client: IngestClient, db: Db, opts: Common & { days: number; hits?: number },
): Promise<WindowResult> {
  checkInt('days', opts.days, 0);
  const t = (opts.now ?? (() => new Date()))().getTime();
  const utcDay = Math.floor(t / DAY_MS) * DAY_MS;
  const jstDay = Math.floor((t + JST_OFFSET_MS) / DAY_MS) * DAY_MS; // JST の今日の 0 時（UTC として表した値）
  return ingestWindow(client, db, {
    gteDate: secondsToApiDate((utcDay - opts.days * DAY_MS) / 1000),
    lteDate: secondsToApiDate((jstDay + DAY_MS) / 1000 - 1),
    hits: opts.hits, onProgress: opts.onProgress, now: opts.now,
  });
}

/** refreshExisting の1回の上限の既定（1 秒 1 回の呼び出しで約 25 分。C-1） */
export const DEFAULT_REFRESH_LIMIT = 1500;
/** refreshExisting で公開対象に割り当てる上限の割合の既定（docs/00 2026-11-29。残りはそれ以外の作品） */
export const DEFAULT_PUBLISH_SHARE = 2 / 3;

/** fetchedAt の古い順。sort は安定なので、同じ日時なら元の並び（content_id 昇順）のまま */
const byOldest = (a: Work, b: Work): number => (a.fetchedAt < b.fetchedAt ? -1 : a.fetchedAt > b.fetchedAt ? 1 : 0);

/**
 * 再取得の対象を選ぶ。publish が無ければ fetchedAt の古い順に limit 件。
 * publish があれば、公開対象（publishFilter）を先に上限の publishShare まで古い順で取り、残りをそれ以外から古い順で取る。
 * 公開対象が割合に満たなければ残りはそれ以外に回し、それ以外が足りなければ公開対象で埋める（上限いっぱいまで使う）。
 * 並びは公開対象 → それ以外（それぞれ古い順）
 */
export function pickRefreshTargets(
  active: readonly Work[], limit: number, publish?: PublishContext, publishShare = DEFAULT_PUBLISH_SHARE,
): { published: Work[]; others: Work[] } {
  if (!publish) return { published: [], others: [...active].sort(byOldest).slice(0, limit) };
  if (!(publishShare >= 0 && publishShare <= 1)) throw new RangeError(`publishShare は 0 以上 1 以下で指定してください: ${publishShare}`);
  const isPublished = publishFilter(publish);
  const pub = active.filter(isPublished).sort(byOldest), rest = active.filter((w) => !isPublished(w)).sort(byOldest);
  const head = Math.min(pub.length, Math.ceil(limit * publishShare));
  const others = rest.slice(0, limit - head);
  const published = pub.slice(0, Math.min(pub.length, limit - others.length)); // head 件に、それ以外で埋まらなかった分を足す
  return { published, others };
}

/**
 * active の作品を cid 指定で1件ずつ再取得する（limit で上限、既定 DEFAULT_REFRESH_LIMIT。fetchedAt の古い順、同じなら content_id 昇順）。
 * 古い順に回すので、毎日上限まで回せば全件が順番に新しくなる。publish（掲載方針）を渡すと、公開対象を上限の publishShare（既定 2/3）まで
 * 先に回し、残りをそれ以外に使う（公開対象の価格を数日ごとに観測するため。pickRefreshTargets）。
 * 返ってきた作品は upsert、resultCount が 0 の作品は gone 候補にして、最後に markGone する。
 * markGone には「gone 候補以外の active 全ID」を渡す（limit で確認しなかった作品を巻き込まないため）。
 * 安全装置: 1件も存在を確認できなかったとき（API 全滅の疑い）は markGone を呼ばない。
 */
export async function refreshExisting(
  client: IngestClient, db: Db, opts: Common & { limit?: number; publish?: PublishContext; publishShare?: number } = {},
): Promise<{ checked: number; updated: number; gone: number }> {
  if (opts.limit !== undefined) checkInt('limit', opts.limit, 0);
  const now = opts.now ?? (() => new Date());
  const notify = opts.onProgress ?? (() => {});
  const active = db.listWorks({ status: 'active' }); // content_id 昇順
  const activeIds = active.map((w) => w.contentId);
  const picked = pickRefreshTargets(active, opts.limit ?? DEFAULT_REFRESH_LIMIT, opts.publish, opts.publishShare);
  const targets = [...picked.published, ...picked.others].map((w) => w.contentId);
  if (opts.publish) notify({ kind: 'check', message: `再取得の対象: 公開対象 ${picked.published.length} 件 + その他 ${picked.others.length} 件（active ${active.length} 件）` });
  const goneIds = new Set<string>();
  let confirmed = 0; // 存在を確認できた件数
  let updated = 0;
  for (const [i, cid] of targets.entries()) {
    const res = await client.itemList({ cid, hits: 1 });
    if (res.items.length > 0) {
      confirmed += 1;
      updated += upsertInChunks(db, normalizeItems(res.items, { fetchedAt: now().toISOString() }));
    } else if (res.resultCount === 0) {
      goneIds.add(cid); // 件数と items が食い違う異常な応答は、gone 候補にも確認済みにも数えない
    }
    if ((i + 1) % 100 === 0) notify({ kind: 'check', message: `再取得 ${i + 1} / ${targets.length} 件` });
  }
  let gone = 0;
  if (confirmed > 0) {
    gone = db.markGone(activeIds.filter((id) => !goneIds.has(id)), now().toISOString());
  } else if (goneIds.size > 0) {
    notify({ kind: 'warn', message: `存在を確認できた作品が 0 件のため、gone 候補 ${goneIds.size} 件は更新しません（API 障害の疑い）` });
  }
  db.setMeta('last_ingest_at', now().toISOString());
  notify({ kind: 'done', message: `再取得完了: 確認 ${targets.length} 件、更新 ${updated} 件、gone ${gone} 件` });
  return { checked: targets.length, updated, gone };
}

/**
 * sort=rank を offset 1 から pages ページ取得し、items を upsert して順位（1 始まり）を付ける。
 * 順位は offset + ページ内の位置（欠けたページがなければ通し番号と同じ）。同じ作品が複数ページに出たら先の順位を採る。
 * total や offset の上限（既定 5000）を超える先は取りに行かない。
 */
export async function ingestRanked(
  client: IngestClient, db: Db, opts: Common & { pages: number; hits?: number; maxOffset?: number },
): Promise<{ ranked: number }> {
  checkInt('pages', opts.pages, 1);
  const hits = opts.hits ?? 100;
  const maxOffset = opts.maxOffset ?? MAX_OFFSET;
  const now = opts.now ?? (() => new Date());
  const notify = opts.onProgress ?? (() => {});
  const seen = new Set<string>();
  let cleared = false; // 最初のページが取れた時点で古い順位を消す（取得失敗時に順位を失わないため）
  for (let p = 0; p < opts.pages; p++) {
    const offset = 1 + p * hits;
    if (offset > maxOffset) {
      notify({ kind: 'warn', message: `offset の上限 ${maxOffset} を超えるため、${p} ページで打ち切ります` });
      break;
    }
    const page = await client.itemList({ sort: 'rank', hits, offset });
    const works = normalizeItems(page.items, { fetchedAt: now().toISOString() });
    if (!cleared) { db.clearRankPositions(); cleared = true; }
    upsertInChunks(db, works);
    const entries: { contentId: string; rankPosition: number }[] = [];
    works.forEach((w, i) => {
      if (seen.has(w.contentId)) return;
      seen.add(w.contentId);
      entries.push({ contentId: w.contentId, rankPosition: offset + i });
    });
    db.setRankPositions(entries);
    notify({ kind: 'rank', message: `人気順 ${offset} 位から ${works.length} 件を取得（全 ${page.totalCount} 件）`, offset, totalCount: page.totalCount });
    if (works.length === 0 || offset + hits > page.totalCount) break; // 空ページ・末尾で止める
  }
  db.setMeta('last_ingest_at', now().toISOString());
  notify({ kind: 'done', message: `人気順の取り込み完了: ${seen.size} 件に順位を付けました` });
  return { ranked: seen.size };
}

/**
 * API を使わず syntheticItemList で count 件を生成し、正規化して upsert する（開発・テスト用）。
 * 3 作品に 1 つには過去 120 日分の合成の価格履歴も入れる（syntheticPriceHistory。今日の行は upsert が書く）ので、
 * 合成ビルドでも価格の推移・「買い時」・棚・セールページの絞り込みが見える
 */
export async function ingestSynthetic(
  db: Db, opts: Common & { count: number; seed?: number },
): Promise<{ upserted: number }> {
  checkInt('count', opts.count, 0);
  const now = opts.now ?? (() => new Date());
  const items: unknown[] = syntheticItemList({ count: opts.count, seed: opts.seed }).result.items;
  const works = normalizeItems(items, { fetchedAt: now().toISOString() });
  const upserted = upsertInChunks(db, works);
  const today = jstDate(now().toISOString()) as string;
  const history = db.importPriceHistory(works.flatMap((w, k) => (k % 3 === 0 ? syntheticPriceHistory(w, today, opts.seed ?? 1, k) : [])));
  db.setMeta('last_ingest_at', now().toISOString());
  opts.onProgress?.({ kind: 'done', message: `合成データ ${upserted} 件を保存しました（合成の価格履歴 ${history} 行）` });
  return { upserted };
}

