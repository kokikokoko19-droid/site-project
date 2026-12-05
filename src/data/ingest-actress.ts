/**
 * 出演者プロフィール（ActressSearch）の取り込み。
 * works に出てくる出演者 id を1件ずつ actress_id 付きで問い合わせ、正規化して actress_profiles に保存する。
 * 顔写真（imageURL）は規約上使わないので、正規化の時点で捨てる。
 * 仮定: ActressSearch は actress_id で絞り込める（docs/03 の記述に基づく。実 API での確認は未了）。
 * API のエラー（再試行の上限を超えた 5xx など）は 1 人ごとに受け止めて続け、戻り値の failed に数える。取得できなかった人は保存しないので、
 * onlyMissing の次回に回る。連続 maxConsecutiveFailures 人（既定 5）失敗したら API 障害と見て打ち切る（docs/00 2026-12-05）。
 * 引数の誤りや DB の例外はそのまま投げる（途中までに upsert した分は残る）。
 */
import type { SearchResult } from './api.ts';
import type { Db } from './db.ts';
import { DEFAULT_MAX_CONSECUTIVE_FAILURES, reasonOf } from './ingest.ts';
import type { IngestClient, IngestProgress } from './ingest-windows.ts';
import { syntheticActressList } from './synthetic.ts';
import type { ActressProfile } from './types.ts';

export type ActressIngestOptions = {
  ids?: string[]; hits?: number; onProgress?: (info: IngestProgress) => void; now?: () => Date;
  /** true なら、プロフィールを保存済みの出演者は問い合わせない（日次の差分取り込み用） */
  onlyMissing?: boolean;
  /** 1回に問い合わせる人数の上限。超えた分は次回に回す（null か省略なら無制限） */
  max?: number | null;
  /** API のエラーが連続してこの人数に達したら打ち切る（既定 DEFAULT_MAX_CONSECUTIVE_FAILURES） */
  maxConsecutiveFailures?: number;
};
/**
 * requested は問い合わせた人数（API のエラーで取得できなかった人を含む）、skipped は保存済みで飛ばした人数、
 * deferred は上限や打ち切りで次回に回した人数、failed は API のエラーで取得できなかった人数、aborted は連続失敗で打ち切ったか
 */
export type ActressIngestResult = { requested: number; upserted: number; missing: number; skipped: number; deferred: number; failed: number; aborted: boolean };

/** 空文字・空白のみ・null・undefined は null、それ以外は文字列にして前後の空白を除く */
function toText(v: unknown): string | null {
  if (v === null || v === undefined || typeof v === 'object') return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

/** 数値化できるものだけ数値にする（空文字・0 以下・非数は null） */
function toNum(v: unknown): number | null {
  const s = toText(v);
  if (s === null) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** listURL（{ digital, monthly, mono }）から、digital を優先して1つ選ぶ */
function pickListUrl(v: unknown): string | null {
  if (v === null || typeof v !== 'object') return toText(v);
  const o = v as Record<string, unknown>;
  return toText(o.digital) ?? toText(o.monthly) ?? toText(o.mono);
}

/** API の出演者1件を ActressProfile にする。id か name が無ければ null。imageURL は読まない */
export function normalizeActress(raw: unknown, fetchedAt: string): ActressProfile | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = toText(r.id), name = toText(r.name);
  if (id === null || name === null) return null;
  return {
    id, name, ruby: toText(r.ruby), birthday: toText(r.birthday), bloodType: toText(r.blood_type),
    hobby: toText(r.hobby), prefectures: toText(r.prefectures), height: toNum(r.height),
    bust: toNum(r.bust), waist: toNum(r.waist), hip: toNum(r.hip), cup: toText(r.cup),
    listUrl: pickListUrl(r.listURL), fetchedAt,
  };
}

/** works に出てくる出演者 id（重複なし、昇順） */
export function actressIdsInWorks(db: Db): string[] {
  const ids = new Set<string>();
  for (const w of db.listWorks()) for (const a of w.actresses) ids.add(String(a.id));
  return [...ids].sort();
}

/** 取り込み後の共通処理（保存と meta 更新）。touchMeta が false なら meta は更新しない（API から 1 件も取得できなかったとき） */
function save(db: Db, profiles: ActressProfile[], now: Date, touchMeta = true): number {
  const upserted = db.upsertActressProfiles(profiles);
  if (touchMeta) db.setMeta('last_actress_ingest_at', now.toISOString());
  return upserted;
}

/** 問い合わせる id を決める（保存済みを飛ばし、上限で切る）。順序は入力どおり */
export function planActressIds(db: Db, all: string[], opts: Pick<ActressIngestOptions, 'onlyMissing' | 'max'>): { ids: string[]; skipped: number; deferred: number } {
  const have = opts.onlyMissing ? new Set(db.listActressProfiles().map((p) => p.id)) : new Set<string>();
  const wanted = all.filter((id) => !have.has(id));
  const ids = typeof opts.max === 'number' ? wanted.slice(0, opts.max) : wanted;
  return { ids, skipped: all.length - wanted.length, deferred: wanted.length - ids.length };
}

/** ids 省略時は works の出演者全員。1件ずつ問い合わせ、該当 id の行だけ保存する。
 *  onlyMissing なら保存済みの出演者は飛ばし、max があればその人数で切って残りは次回に回す（API の呼び出しは 1 人 1 回なので、日次の時間を抑えるため） */
export async function ingestActressProfiles(
  client: IngestClient, db: Db, opts: ActressIngestOptions = {},
): Promise<ActressIngestResult> {
  const now = (opts.now ?? (() => new Date()))();
  const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
  if (!Number.isInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) throw new RangeError(`maxConsecutiveFailures は 1 以上の整数で指定してください: ${String(maxConsecutiveFailures)}`);
  const notify = opts.onProgress ?? (() => {});
  const all = [...new Set(opts.ids ?? actressIdsInWorks(db))];
  const { ids, skipped, deferred } = planActressIds(db, all, opts);
  if (skipped > 0 || deferred > 0) {
    notify({ kind: 'page', message: `出演者 ${all.length} 人のうち、保存済み ${skipped} 人を飛ばして ${ids.length} 人を問い合わせます（次回に回す ${deferred} 人）` });
  }
  const profiles: ActressProfile[] = [];
  let missing = 0, requested = 0, failed = 0, consecutive = 0, aborted = false;
  for (const [i, id] of ids.entries()) {
    requested += 1;
    let res: SearchResult | undefined;
    try {
      res = await client.actressSearch({ actress_id: id, hits: opts.hits });
    } catch (e) {
      failed += 1; // 取得できなかった人は保存しない（onlyMissing の次回に回る）
      consecutive += 1;
      if (consecutive >= maxConsecutiveFailures) {
        aborted = true;
        notify({ kind: 'warn', message: `出演者プロフィールの問い合わせが ${consecutive} 件連続で失敗したため、${requested} / ${ids.length} 人で打ち切ります（残りは次回に回します。${reasonOf(e)}）` });
        break;
      }
    }
    if (res) {
      consecutive = 0;
      const found = res.list.map((x) => normalizeActress(x, now.toISOString())).find((p) => p?.id === id);
      if (found) profiles.push(found); else missing++;
    }
    if ((i + 1) % 50 === 0) notify({ kind: 'page', message: `出演者 ${i + 1}/${ids.length} 件を処理しました` });
  }
  const deferredAll = deferred + (ids.length - requested); // 打ち切りで問い合わせなかった人も次回に回す
  const upserted = save(db, profiles, now, requested === 0 || failed < requested);
  notify({ kind: 'done', message: `出演者プロフィール ${upserted} 件を保存しました（該当なし ${missing} 件、取得失敗 ${failed} 件、保存済みで飛ばした ${skipped} 件、次回に回した ${deferredAll} 件）${aborted ? '。連続失敗のため打ち切り' : ''}` });
  return { requested, upserted, missing, skipped, deferred: deferredAll, failed, aborted };
}

/** API を使わず syntheticActressList で works の出演者全員分（または ids）を合成して保存する（開発・テスト用） */
export async function ingestSyntheticActressProfiles(
  db: Db, opts: Omit<ActressIngestOptions, 'hits'> & { seed?: number } = {},
): Promise<ActressIngestResult> {
  const now = (opts.now ?? (() => new Date()))();
  const ids = [...new Set(opts.ids ?? actressIdsInWorks(db))];
  const rows: unknown[] = syntheticActressList({ ids, seed: opts.seed }).result.actress;
  const profiles = rows.map((x) => normalizeActress(x, now.toISOString())).filter((p): p is ActressProfile => p !== null);
  const upserted = save(db, profiles, now);
  opts.onProgress?.({ kind: 'done', message: `合成の出演者プロフィール ${upserted} 件を保存しました` });
  return { requested: ids.length, upserted, missing: ids.length - upserted, skipped: 0, deferred: 0, failed: 0, aborted: false };
}
