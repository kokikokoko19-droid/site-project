/**
 * 作品データを保存する SQLite 層（Node 組み込みの node:sqlite を使用）。
 * 取得から外れた作品は消さずに gone にし、一定期間たってから purgeGone で削除する。
 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ActressProfile, PriceRow, PriceStats, Similar, Work, WorkStatus } from './types.ts';
import {
  REF_PROPS, SCHEMA_SQL, UPSERT_ACTRESS_SQL, UPSERT_WORK_SQL, actressToParams, loadWorks, priceStatsToParams, priceToParams, rowToActress,
  rowToPrice, rowToPriceStats, workToParams,
} from './db-schema.ts';
import type { ActressProfileRow, PriceHistoryRow, PriceStatsRow, SqlValue, WorkRow } from './db-schema.ts';
import { jstDate, saleEndOn, shouldRecord } from './price-history.ts';

export type ListOptions = { status?: WorkStatus; limit?: number; offset?: number };

/** meta のキー。価格履歴の種入れ（works の現在値から 1 行ずつ）を済ませたら '1' */
export const PRICE_HISTORY_SEEDED_KEY = 'price_history_seeded';

/**
 * 作品データ層の公開API。
 * replaceDerivedLabels / replaceSimilar は、渡した作品の分だけを置き換える（渡さなかった作品には触れない）。
 * upsertWorks は作品ごとに価格履歴（price_history）も記録する（規則は price-history.ts の shouldRecord。取り込みの経路に関係なく同じ）。
 */
export type Db = {
  upsertWorks(works: Work[]): number; // 追加または更新して active に戻す。処理した件数を返す
  setRankPositions(entries: { contentId: string; rankPosition: number | null }[]): void; // 順位を付ける。null を渡すと消す（無い content_id は無視）
  rankPositions(): { contentId: string; rankPosition: number }[]; // 順位を持つ作品（status は問わない）。content_id 昇順
  markGone(activeIds: Iterable<string>, now: string): number; // activeIds にない active を gone にした件数
  markPublished(contentIds: Iterable<string>, on: string): number; // 初めて公開対象になった日（YYYY-MM-DD）を記録する。既に日付のある作品は変えない。新しく記録した件数
  purgeGone(olderThanDays: number, now: string): number; // gone から olderThanDays 日超の作品を関連行ごと消した件数
  getWork(contentId: string): Work | null;
  listWorks(opts?: ListOptions): Work[]; // content_id 昇順（ページングが安定する）
  countWorks(status?: WorkStatus): number;
  replaceDerivedLabels(entries: { contentId: string; labels: string[] }[]): void;
  getLabels(contentId: string): string[]; // 登録した順
  replaceSimilar(entries: Similar[]): void;
  getSimilar(contentId: string): Similar[]; // score の高い順
  upsertActressProfiles(profiles: ActressProfile[]): number; // 追加または更新。処理した件数を返す
  getActressProfile(id: string): ActressProfile | null;
  listActressProfiles(): ActressProfile[]; // id 昇順
  setMeta(key: string, value: string): void;
  getMeta(key: string): string | null;
  getPriceHistory(contentId: string): PriceRow[]; // seen_on 昇順
  listPriceHistory(): PriceRow[]; // 全作品分。content_id、seen_on 昇順（CSV の書き出しと derive 用）
  importPriceHistory(rows: PriceRow[]): number; // INSERT OR IGNORE（既にある日の行は変えない）。追加した件数を返す
  replacePriceStats(entries: PriceStats[]): void; // 全件を作り直す（渡さなかった作品の統計は消える）
  getPriceStats(contentId: string): PriceStats | null;
  close(): void;
};

/** limit / offset が 0 以上の整数かを確かめる */
function checkCount(name: string, v: number | undefined): void {
  if (v === undefined || (Number.isInteger(v) && v >= 0)) return;
  throw new RangeError(`${name} は 0 以上の整数で指定してください: ${v}`);
}

/** DB を開く（':memory:' も可）。初回はスキーマを作成する */
export function openDb(path: string): Db {
  if (path !== ':memory:' && path !== '') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL'); // メモリDBでは無視される
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  // 2026-12-13 に足した列（掲載方針 案 C「残る条件」の判定に使う）。CREATE TABLE IF NOT EXISTS は既存のテーブルに列を足さないので、無ければここで足す
  const workColumns = new Set((db.prepare('PRAGMA table_info(works)').all() as { name: string }[]).map((c) => c.name));
  if (!workColumns.has('published_at')) db.exec('ALTER TABLE works ADD COLUMN published_at TEXT');

  const q = (sql: string) => db.prepare(sql);
  const upsertWork = q(UPSERT_WORK_SQL);
  // 参照マスタ: 名前は新しい値で上書き、ふりがなは null で既存値を消さない
  const upsertRef = q(`INSERT INTO refs (kind, id, name, ruby) VALUES (?, ?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET name = excluded.name, ruby = COALESCE(excluded.ruby, refs.ruby)`);
  const deleteWorkRefs = q('DELETE FROM work_refs WHERE content_id = ?');
  const insertWorkRef = q('INSERT INTO work_refs (content_id, kind, ref_id, position) VALUES (?, ?, ?, ?)');
  const setRank = q('UPDATE works SET rank_position = ? WHERE content_id = ?');
  const selectRanked = q('SELECT content_id, rank_position FROM works WHERE rank_position IS NOT NULL ORDER BY content_id');
  const selectActive = q("SELECT content_id FROM works WHERE status = 'active'");
  const markOne = q("UPDATE works SET status = 'gone', gone_at = ? WHERE content_id = ? AND status = 'active'");
  const markPublishedOne = q('UPDATE works SET published_at = ? WHERE content_id = ? AND published_at IS NULL');
  const selectGone = q("SELECT content_id, gone_at FROM works WHERE status = 'gone' AND gone_at IS NOT NULL");
  const deleteWork = q('DELETE FROM works WHERE content_id = ?');
  const selectWork = q('SELECT * FROM works WHERE content_id = ?');
  const countStmt = q('SELECT COUNT(*) AS n FROM works WHERE (? IS NULL OR status = ?)');
  const deleteLabels = q('DELETE FROM derived_labels WHERE content_id = ?');
  const insertLabel = q('INSERT OR IGNORE INTO derived_labels (content_id, label) VALUES (?, ?)');
  const selectLabels = q('SELECT label FROM derived_labels WHERE content_id = ? ORDER BY rowid');
  const deleteSimilarFrom = q('DELETE FROM similar WHERE content_id = ?');
  const deleteSimilarTo = q('DELETE FROM similar WHERE similar_id = ?');
  const insertSimilar = q('INSERT OR REPLACE INTO similar (content_id, similar_id, score) VALUES (?, ?, ?)');
  const selectSimilar = q(`SELECT content_id, similar_id, score FROM similar
    WHERE content_id = ? ORDER BY score DESC, similar_id`);
  const putMeta = q('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const readMeta = q('SELECT value FROM meta WHERE key = ?');
  const upsertActress = q(UPSERT_ACTRESS_SQL);
  const selectActress = q('SELECT * FROM actress_profiles WHERE id = ?');
  const selectActresses = q('SELECT * FROM actress_profiles ORDER BY id');
  const selectLatestPrice = q('SELECT * FROM price_history WHERE content_id = ? ORDER BY seen_on DESC LIMIT 1');
  const putPrice = q('INSERT OR REPLACE INTO price_history (content_id, seen_on, price_min, list_price, sale_end) VALUES (?, ?, ?, ?, ?)');
  const addPrice = q('INSERT OR IGNORE INTO price_history (content_id, seen_on, price_min, list_price, sale_end) VALUES (?, ?, ?, ?, ?)');
  const selectPrices = q('SELECT * FROM price_history WHERE content_id = ? ORDER BY seen_on');
  const selectAllPrices = q('SELECT * FROM price_history ORDER BY content_id, seen_on');
  const countPrices = q('SELECT COUNT(*) AS n FROM price_history');
  const deletePrices = q('DELETE FROM price_history WHERE content_id = ?');
  const deleteAllStats = q('DELETE FROM price_stats');
  const deleteStats = q('DELETE FROM price_stats WHERE content_id = ?');
  const putStats = q('INSERT OR REPLACE INTO price_stats (content_id, low90, low90_on, high90, first_seen, points_json) VALUES (?, ?, ?, ?, ?, ?)');
  const selectStats = q('SELECT * FROM price_stats WHERE content_id = ?');
  let closed = false;

  /** 書き込みをひとまとめにする。途中で失敗したら全部巻き戻す */
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (e) { try { db.exec('ROLLBACK'); } catch { /* 元のエラーを優先する */ } throw e; }
  };

  /**
   * 作品の今日の観測を price_history に記録する（規則は shouldRecord）。観測日は fetchedAt の日本時間の日付。
   * fetchedAt が日時として読めない作品は記録しない（作品自体の保存は妨げない）
   */
  const recordPrice = (w: Pick<Work, 'contentId' | 'priceMin' | 'listPrice' | 'campaigns' | 'fetchedAt'>): void => {
    const seenOn = jstDate(w.fetchedAt);
    if (seenOn === null) return;
    const next: PriceRow = { contentId: w.contentId, seenOn, priceMin: w.priceMin ?? null, listPrice: w.listPrice ?? null, saleEnd: saleEndOn(w.campaigns, seenOn) };
    const latest = selectLatestPrice.get(w.contentId) as PriceHistoryRow | undefined;
    if (shouldRecord(latest ? rowToPrice(latest) : null, next)) putPrice.run(...priceToParams(next));
  };

  // 初回の移行: price_history が空なら works の現在値（price_min・list_price・fetched_at の日本時間の日付）から 1 行ずつ種を入れる。
  // 既にある観測を無駄にしないため。1 回だけ行い、meta に記録する（以後は空でも入れ直さない）。必要な列だけ読む（参照は結合しない）
  if ((readMeta.get(PRICE_HISTORY_SEEDED_KEY) as { value: string | null } | undefined) === undefined) {
    tx(() => {
      if (Number((countPrices.get() as { n: number }).n) === 0) {
        type SeedRow = Pick<WorkRow, 'content_id' | 'price_min' | 'list_price' | 'campaigns_json' | 'fetched_at'>;
        const rows = db.prepare('SELECT content_id, price_min, list_price, campaigns_json, fetched_at FROM works ORDER BY content_id').all() as SeedRow[];
        for (const r of rows) {
          recordPrice({ contentId: r.content_id, priceMin: r.price_min, listPrice: r.list_price, campaigns: r.campaigns_json === null ? [] : JSON.parse(r.campaigns_json), fetchedAt: r.fetched_at });
        }
      }
      putMeta.run(PRICE_HISTORY_SEEDED_KEY, '1');
    });
  }


  return {
    upsertWorks(works) {
      return tx(() => {
        for (const w of works) {
          upsertWork.run(...workToParams(w));
          recordPrice(w);
          deleteWorkRefs.run(w.contentId);
          for (const [kind, prop] of REF_PROPS) {
            const seen = new Set<string>();
            (w[prop] ?? []).forEach((ref, i) => {
              const id = String(ref.id);
              if (seen.has(id)) return; // 同じ作品の中の重複は先頭だけ残す
              seen.add(id);
              upsertRef.run(kind, id, ref.name, ref.ruby ?? null);
              insertWorkRef.run(w.contentId, kind, id, i);
            });
          }
        }
        return works.length;
      });
    },

    setRankPositions(entries) {
      tx(() => { for (const e of entries) setRank.run(e.rankPosition, e.contentId); });
    },

    rankPositions() {
      return (selectRanked.all() as { content_id: string; rank_position: number }[]).map((r) => ({ contentId: r.content_id, rankPosition: r.rank_position }));
    },

    markGone(activeIds, now) {
      const keep = new Set(activeIds);
      return tx(() => {
        let n = 0;
        for (const row of selectActive.all() as { content_id: string }[]) {
          if (!keep.has(row.content_id)) n += Number(markOne.run(now, row.content_id).changes);
        }
        return n;
      });
    },

    markPublished(contentIds, on) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(on)) throw new RangeError(`published_at は YYYY-MM-DD で指定してください: ${on}`);
      return tx(() => {
        let n = 0;
        for (const id of contentIds) n += Number(markPublishedOne.run(on, id).changes);
        return n;
      });
    },

    purgeGone(olderThanDays, now) {
      const cutoff = Date.parse(now) - olderThanDays * 86_400_000; // 1日 = 86,400,000 ミリ秒
      if (!Number.isFinite(olderThanDays) || olderThanDays < 0 || Number.isNaN(cutoff)) {
        throw new RangeError(`purgeGone の引数が不正です: olderThanDays=${olderThanDays}, now=${now}`);
      }
      return tx(() => {
        let n = 0;
        for (const row of selectGone.all() as { content_id: string; gone_at: string }[]) {
          if (!(Date.parse(row.gone_at) < cutoff)) continue; // 期限内（または日時として読めない）なら残す
          for (const st of [deleteWorkRefs, deleteLabels, deleteSimilarFrom, deleteSimilarTo, deletePrices, deleteStats]) st.run(row.content_id);
          n += Number(deleteWork.run(row.content_id).changes);
        }
        return n;
      });
    },

    getWork(contentId) {
      const row = selectWork.get(contentId) as WorkRow | undefined;
      return row ? loadWorks(db, [row])[0] : null;
    },

    listWorks(opts = {}) {
      const { status, limit, offset } = opts;
      checkCount('limit', limit);
      checkCount('offset', offset);
      const params: SqlValue[] = status ? [status] : [];
      let sql = `SELECT * FROM works${status ? ' WHERE status = ?' : ''} ORDER BY content_id`;
      if (limit !== undefined || offset !== undefined) {
        sql += ' LIMIT ? OFFSET ?';
        params.push(limit ?? -1, offset ?? 0); // SQLite は LIMIT なしの OFFSET を許さないので -1（無制限）
      }
      return loadWorks(db, db.prepare(sql).all(...params) as WorkRow[]);
    },

    countWorks(status) {
      return Number((countStmt.get(status ?? null, status ?? null) as { n: number }).n);
    },

    replaceDerivedLabels(entries) {
      tx(() => {
        for (const e of entries) {
          deleteLabels.run(e.contentId);
          for (const label of e.labels) insertLabel.run(e.contentId, label);
        }
      });
    },
    getLabels(contentId) {
      return (selectLabels.all(contentId) as { label: string }[]).map((r) => r.label);
    },

    replaceSimilar(entries) {
      tx(() => {
        for (const id of new Set(entries.map((e) => e.contentId))) deleteSimilarFrom.run(id);
        for (const e of entries) insertSimilar.run(e.contentId, e.similarId, e.score);
      });
    },
    getSimilar(contentId) {
      const rows = selectSimilar.all(contentId) as { content_id: string; similar_id: string; score: number }[];
      return rows.map((r) => ({ contentId: r.content_id, similarId: r.similar_id, score: r.score }));
    },

    upsertActressProfiles(profiles) {
      return tx(() => {
        for (const a of profiles) upsertActress.run(...actressToParams(a));
        return profiles.length;
      });
    },
    getActressProfile(id) {
      const row = selectActress.get(id) as ActressProfileRow | undefined;
      return row ? rowToActress(row) : null;
    },
    listActressProfiles() {
      return (selectActresses.all() as ActressProfileRow[]).map(rowToActress);
    },

    setMeta(key, value) {
      putMeta.run(key, value);
    },
    getMeta(key) {
      const row = readMeta.get(key) as { value: string | null } | undefined;
      return row?.value ?? null;
    },

    getPriceHistory(contentId) {
      return (selectPrices.all(contentId) as PriceHistoryRow[]).map(rowToPrice);
    },
    listPriceHistory() {
      return (selectAllPrices.all() as PriceHistoryRow[]).map(rowToPrice);
    },
    importPriceHistory(rows) {
      return tx(() => {
        let n = 0;
        for (const r of rows) n += Number(addPrice.run(...priceToParams(r)).changes);
        return n;
      });
    },

    replacePriceStats(entries) {
      tx(() => {
        deleteAllStats.run();
        for (const s of entries) putStats.run(...priceStatsToParams(s));
      });
    },
    getPriceStats(contentId) {
      const row = selectStats.get(contentId) as PriceStatsRow | undefined;
      return row ? rowToPriceStats(row) : null;
    },

    close() {

      if (closed) return; // 二重に閉じてもエラーにしない
      closed = true;
      db.close();
    },
  };
}
