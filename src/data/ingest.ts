/**
 * FANZA API の取り込み処理（差分更新）。cli.ts はここから呼ぶ。
 * - ingestWindow / ingestRecent: 期間の窓で新着・更新を取り込む（窓の分割は ingest-windows.ts）
 * - refreshExisting: active の作品を1件ずつ再取得して更新し、配信終了（gone）を判定する（publish を渡すと公開対象を優先する）
 * - ingestRanked: 人気順（sort=rank）の上位を取り込み、順位を付ける
 * - ingestSynthetic: API を使わず合成データを入れる（開発・テスト用）
 * どの関数も処理後に meta の last_ingest_at を更新する（API から 1 件も取得できなかった段階は更新しない）。ログは onProgress で渡し、console には出さない。
 * 例外の扱い: ingestWindow / ingestRecent は握りつぶさず上に投げる（途中までに upsert した分は残る）。
 * refreshExisting / ingestRanked は、1 件（1 ページ）ごとの API のエラーを受け止めて続け、戻り値の failed に数える（2026-12-03 の定期実行で、
 * 再取得の 1,100 件目の status 500 が run 全体を止めたため。docs/00 2026-12-05）。引数の誤り（RangeError）や DB の例外はそのまま投げる。
 */
import type { Db } from './db.ts';
import { normalizeItems } from './normalize.ts';
import { publishFilter } from './policy.ts';
import type { PublishContext } from './policy.ts';
import { jstDate } from './price-history.ts';
import { syntheticItemList, syntheticPriceHistory } from './synthetic.ts';
import type { ItemListResult } from './api.ts';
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

/** 連続して失敗したら打ち切る件数の既定（API 障害の疑いが濃いときに、残りの呼び出しと再試行の待ちを無駄にしないため） */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;

/** 例外の文言。api.ts の例外は URL も API ID も含まない（ログに出す前に cli.ts の redact も通る） */
export const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
 * API のエラー（再試行の上限を超えた 5xx など）は 1 件ごとに受け止め、その作品は「確認できなかった」扱いにする（gone 候補にも確認済みにも入れない。
 * markGone に渡す「残す ID」には含まれるので active のまま残る）。連続 maxConsecutiveFailures 件（既定 DEFAULT_MAX_CONSECUTIVE_FAILURES）失敗したら
 * API 障害と見て warn を 1 行出し、再取得を打ち切る（それまでの upsert は残す）。
 * 戻り値: checked は問い合わせた件数（失敗を含む。打ち切ったときは残りを含まない）、failed は失敗した件数、aborted は打ち切ったか。
 * last_ingest_at は、1 件以上 API から応答を得たとき（または対象が 0 件のとき）だけ更新する。
 */
export async function refreshExisting(
  client: IngestClient, db: Db,
  opts: Common & { limit?: number; publish?: PublishContext; publishShare?: number; maxConsecutiveFailures?: number } = {},
): Promise<{ checked: number; updated: number; gone: number; failed: number; aborted: boolean }> {
  if (opts.limit !== undefined) checkInt('limit', opts.limit, 0);
  const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  checkInt('maxConsecutiveFailures', maxConsecutiveFailures, 1);
  const now = opts.now ?? (() => new Date());
  const notify = opts.onProgress ?? (() => {});
  const active = db.listWorks({ status: 'active' }); // content_id 昇順
  const activeIds = active.map((w) => w.contentId);
  const picked = pickRefreshTargets(active, opts.limit ?? DEFAULT_REFRESH_LIMIT, opts.publish, opts.publishShare);
  const targets = [...picked.published, ...picked.others].map((w) => w.contentId);
  if (opts.publish) notify({ kind: 'check', message: `再取得の対象: 公開対象 ${picked.published.length} 件 + その他 ${picked.others.length} 件（active ${active.length} 件）` });
  const goneIds = new Set<string>();
  let confirmed = 0; // 存在を確認できた件数
  let updated = 0, checked = 0, failed = 0, consecutive = 0, aborted = false;
  for (const [i, cid] of targets.entries()) {
    checked += 1;
    let res: ItemListResult | undefined;
    try {
      res = await client.itemList({ cid, hits: 1 });
    } catch (e) {
      failed += 1; // 確認できなかった作品。gone 候補にも確認済みにも入れない（active のまま残る）
      consecutive += 1;
      if (consecutive >= maxConsecutiveFailures) {
        aborted = true;
        notify({ kind: 'warn', message: `再取得が ${consecutive} 件連続で失敗したため、${checked} / ${targets.length} 件で打ち切ります（API 障害の疑い。${reasonOf(e)}）` });
        break;
      }
    }
    if (res) {
      consecutive = 0;
      if (res.items.length > 0) {
        confirmed += 1;
        updated += upsertInChunks(db, normalizeItems(res.items, { fetchedAt: now().toISOString() }));
      } else if (res.resultCount === 0) {
        goneIds.add(cid); // 件数と items が食い違う異常な応答は、gone 候補にも確認済みにも数えない
      }
    }
    if ((i + 1) % 100 === 0) notify({ kind: 'check', message: `再取得 ${i + 1} / ${targets.length} 件` });
  }
  let gone = 0;
  if (confirmed > 0) {
    gone = db.markGone(activeIds.filter((id) => !goneIds.has(id)), now().toISOString());
  } else if (goneIds.size > 0) {
    notify({ kind: 'warn', message: `存在を確認できた作品が 0 件のため、gone 候補 ${goneIds.size} 件は更新しません（API 障害の疑い）` });
  }
  if (failed < checked || checked === 0) db.setMeta('last_ingest_at', now().toISOString()); // 全件失敗なら「取り込んだ」と記録しない
  notify({ kind: 'done', message: `再取得完了: 確認 ${checked} 件（うち失敗 ${failed} 件）、更新 ${updated} 件、gone ${gone} 件${aborted ? '。連続失敗のため打ち切り' : ''}` });
  return { checked, updated, gone, failed, aborted };
}

/**
 * sort=rank を offset 1 から pages ページ取得し、items を upsert して順位（1 始まり）を付ける。
 * 順位は offset + ページ内の位置（欠けたページがなければ通し番号と同じ）。同じ作品が複数ページに出たら先の順位を採る。
 * total や offset の上限（既定 5000）を超える先は取りに行かない。
 * ページの取得に失敗したら（再試行の上限を超えた 5xx など）warn を 1 行出して打ち切る。最初のページが取れる前なら古い順位は消さず（cleared の仕組み）、
 * 途中なら、そこまでに付けた順位が残る。戻り値の failed は失敗したページ数（0 か 1）。last_ingest_at は 1 ページ以上取れたときだけ更新する。
 */
export async function ingestRanked(
  client: IngestClient, db: Db, opts: Common & { pages: number; hits?: number; maxOffset?: number },
): Promise<{ ranked: number; failed: number }> {
  checkInt('pages', opts.pages, 1);
  const hits = opts.hits ?? 100;
  const maxOffset = opts.maxOffset ?? MAX_OFFSET;
  const now = opts.now ?? (() => new Date());
  const notify = opts.onProgress ?? (() => {});
  const seen = new Set<string>();
  let cleared = false; // 最初のページが取れた時点で古い順位を消す（取得失敗時に順位を失わないため）
  let fetchedPages = 0, failed = 0;
  for (let p = 0; p < opts.pages; p++) {
    const offset = 1 + p * hits;
    if (offset > maxOffset) {
      notify({ kind: 'warn', message: `offset の上限 ${maxOffset} を超えるため、${p} ページで打ち切ります` });
      break;
    }
    let page: ItemListResult;
    try {
      page = await client.itemList({ sort: 'rank', hits, offset });
    } catch (e) {
      failed += 1;
      const kept = cleared ? 'ここまでに付けた順位は残します' : '順位は前回のまま残します';
      notify({ kind: 'warn', message: `人気順 ${offset} 位からのページを取得できなかったため、${p} ページで打ち切ります（${kept}。${reasonOf(e)}）` });
      break;
    }
    fetchedPages += 1;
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
  if (fetchedPages > 0 || failed === 0) db.setMeta('last_ingest_at', now().toISOString()); // 1 ページも取れなかったら「取り込んだ」と記録しない
  notify({ kind: 'done', message: `人気順の取り込み完了: ${seen.size} 件に順位を付けました${failed > 0 ? `（取得に失敗したページ ${failed}）` : ''}` });
  return { ranked: seen.size, failed };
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

