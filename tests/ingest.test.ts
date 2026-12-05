// FANZA 取り込み処理（差分更新）のテスト。fetch を差し替えた合成レスポンスだけを使うので、実際の通信は一切しない。
// テストデータはすべて合成（実在の作品名や実際の API 応答は使わない）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, resolveMaxOffset } from '../src/data/api.ts';
import { openDb } from '../src/data/db.ts';
import type { Db } from '../src/data/db.ts';
import { DEFAULT_PUBLISH_SHARE, DEFAULT_REFRESH_LIMIT, ingestRanked, ingestRecent, ingestSynthetic, ingestWindow, pickRefreshTargets, refreshExisting } from '../src/data/ingest.ts';

import type { IngestProgress } from '../src/data/ingest.ts';
import { MAX_OFFSET } from '../src/data/ingest-windows.ts';
import { normalizeItems } from '../src/data/normalize.ts';

type Item = { content_id: string; title: string };
type Reply = { total: number; items?: Item[]; resultCount?: number; status?: number };
const CLIENT_OPTS = { apiId: 'TEST_API_ID_DUMMY', affiliateId: 'testaff-990', minIntervalMs: 0, maxRetries: 0, sleep: async () => {} };
const oneDay = ['2026-10-01T00:00:00', '2026-10-01T23:59:59'] as const;

// respond の返す内容を、実応答と同じ外枠（request に API ID が入る）の ItemList 応答にして返すクライアント。
// 呼ばれた URL を urls に記録する。items を省くと、実 API の 0 件と同じく items のキー自体が欠落する。
// status に 400 以上を入れると、その HTTP エラーを返す（maxRetries 0 なので再試行なしで Error になる）。
function setup(respond: (q: URLSearchParams) => Reply, maxOffset?: number) {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const r = respond(url.searchParams);
    if (r.status !== undefined && r.status >= 400) return new Response('{}', { status: r.status });
    const result = {
      status: 200, result_count: r.resultCount ?? r.items?.length ?? 0, total_count: r.total,
      first_position: Number(url.searchParams.get('offset') ?? 1), ...(r.items && { items: r.items }),
    };
    return new Response(JSON.stringify({ request: { parameters: { api_id: 'TEST_API_ID_DUMMY' } }, result }));
  }) as typeof fetch;
  return { client: createClient({ ...CLIENT_OPTS, maxOffset, fetchImpl }), urls };
}
// total 件のうち、リクエストの offset から hits 件ぶんの合成 item。content_id は「並び順＋窓の始点＋位置」で窓ごとに重ならない。
function pageItems(q: URLSearchParams, total: number): Item[] {
  const offset = Number(q.get('offset'));
  const n = Math.max(0, Math.min(Number(q.get('hits')), total - offset + 1));
  const prefix = `${q.get('sort')}${(q.get('gte_date') ?? '').replace(/\D/g, '')}`;
  return Array.from({ length: n }, (_, i) => ({ content_id: `${prefix}-${String(offset + i).padStart(6, '0')}`, title: `テスト作品${offset + i}` }));
}
// 標準の応答: cid 指定ならその作品を1件、それ以外は total 件のうち該当ページ
const standard = (total: number) => (q: URLSearchParams): Reply =>
  q.has('cid') ? { total: 1, items: [{ content_id: q.get('cid')!, title: `新-${q.get('cid')}` }] } : { total, items: pageItems(q, total) };
// 再取得用の応答: goneIds の cid は 0 件（items なし）、それ以外は返す
const refreshApi = (...goneIds: string[]) => (q: URLSearchParams): Reply =>
  goneIds.includes(q.get('cid')!) ? { total: 0, resultCount: 0 } : standard(1)(q);
// API のエラー（HTTP 500）の応答
const FAIL: Reply = { total: 0, status: 500 };
const offsetsOf = (urls: URL[]) => urls.map((u) => Number(u.searchParams.get('offset')));
const secs = (s: string) => Date.parse(`${s}Z`) / 1000;
// 既存の active 作品を ids の分だけ入れる
function seed(db: Db, ids: string[]): void {
  const items = ids.map((content_id) => ({ content_id, title: `旧-${content_id}` }));
  db.upsertWorks(normalizeItems(items, { fetchedAt: '2026-10-01T00:00:00.000Z' }));
}

test('ingestWindow: offset は 1 始まりで hits ずつ進む（total 250・hits 100 なら 1, 101, 201 の3回）', async () => {
  const db = openDb(':memory:');
  const { client, urls } = setup(standard(250));
  const r = await ingestWindow(client, db, { gteDate: oneDay[0], lteDate: oneDay[1] });
  assert.deepEqual(offsetsOf(urls), [1, 101, 201]);
  assert.deepEqual(r, { fetched: 250, upserted: 250, windows: 1 });
  assert.equal(db.countWorks('active'), 250);
  const q = urls[0]!.searchParams;
  assert.deepEqual([q.get('sort'), q.get('hits'), q.get('gte_date'), q.get('lte_date')], ['date', '100', ...oneDay]);
});

test('ingestWindow: 最初の応答の total が 6000 なら（上限 5000 で取り切れないので）中点で分割し、分割後の窓は上限内として取得する', async () => {
  const db = openDb(':memory:');
  const whole = ['2026-10-01T00:00:00', '2026-10-31T23:59:59'] as const;
  const span = (q: URLSearchParams) => secs(q.get('lte_date')!) - secs(q.get('gte_date')!);
  // 10日を超える窓は 6000 件、それ以下は 120 件（全体は 31 日なので、最初の応答は 6000 になり、再帰して分割される）
  const { client, urls } = setup((q) => { const total = span(q) > 10 * 86400 ? 6000 : 120; return { total, items: pageItems(q, total) }; });
  const infos: IngestProgress[] = [];
  const r = await ingestWindow(client, db, { gteDate: whole[0], lteDate: whole[1], maxOffset: 5000, onProgress: (i) => infos.push(i) });
  const windows = [...new Set(urls.map((u) => `${u.searchParams.get('gte_date')}|${u.searchParams.get('lte_date')}`))]
    .map((s) => s.split('|') as [string, string]);
  assert.deepEqual(windows[0], [...whole]); // 最初に全体の窓を問い合わせる
  const leaves = windows.filter(([g, l]) => secs(l) - secs(g) <= 10 * 86400).sort((a, b) => secs(a[0]) - secs(b[0]));
  assert.ok(leaves.length >= 2); // 分割後の窓（total は 120 で上限内）
  assert.equal(leaves[0]![0], whole[0]);
  assert.equal(leaves.at(-1)![1], whole[1]);
  leaves.slice(1).forEach(([g], i) => assert.equal(secs(g) - secs(leaves[i]![1]), 1)); // 重ならず、隙間もない
  assert.deepEqual(r, { fetched: leaves.length * 120, upserted: leaves.length * 120, windows: leaves.length });
  assert.equal(db.countWorks('active'), leaves.length * 120);
  assert.ok(infos.some((i) => i.kind === 'split'));
});

test('ingestWindow: 既定の上限は 5000。total 5000 は分割せず取り切り、5001 以上は分割する', async () => {
  assert.equal(MAX_OFFSET, 5000);
  const whole = ['2026-10-01T00:00:00', '2026-10-03T23:59:59'] as const;
  const full = setup(standard(5000));
  const r = await ingestWindow(full.client, openDb(':memory:'), { gteDate: whole[0], lteDate: whole[1] });
  assert.deepEqual(r, { fetched: 5000, upserted: 5000, windows: 1 });
  assert.equal(full.urls.length, 50);
  const over = setup(standard(5001));
  const infos: IngestProgress[] = [];
  await ingestWindow(over.client, openDb(':memory:'), { gteDate: whole[0], lteDate: whole[1], onProgress: (i) => infos.push(i) });
  assert.ok(infos.some((i) => i.kind === 'split'));
});

test('ingestWindow: 1日以下の窓は分割せず、offset が上限 5000 を超えないよう取れる範囲だけ取り、警告を通知する', async () => {
  const db = openDb(':memory:');
  const { client, urls } = setup(standard(6000));
  const infos: IngestProgress[] = [];
  const r = await ingestWindow(client, db, { gteDate: oneDay[0], lteDate: oneDay[1], onProgress: (i) => infos.push(i) });
  const offsets = offsetsOf(urls);
  assert.equal(offsets.length, 50); // 1, 101, …, 4901
  assert.equal(offsets.at(-1), 4901);
  assert.ok(offsets.every((o) => o <= 5000));
  assert.deepEqual(r, { fetched: 5000, upserted: 5000, windows: 1 });
  assert.equal(infos.filter((i) => i.kind === 'warn').length, 1);
});

test('ingestWindow: maxOffset に 50000 を渡せば旧挙動（total 6000 は分割せず1窓で取り切る）', async () => {
  const { client, urls } = setup(standard(6000), 50000);
  const infos: IngestProgress[] = [];
  const r = await ingestWindow(client, openDb(':memory:'), {
    gteDate: '2026-10-01T00:00:00', lteDate: '2026-10-31T23:59:59', maxOffset: 50000, onProgress: (i) => infos.push(i),
  });
  assert.deepEqual(r, { fetched: 6000, upserted: 6000, windows: 1 });
  assert.equal(urls.length, 60);
  assert.ok(!infos.some((i) => i.kind === 'split'));
  // 1日窓で total 60000 なら、旧上限どおり 50000 件（offset 49901 まで）
  const old = setup(standard(60000), 50000);
  const r2 = await ingestWindow(old.client, openDb(':memory:'), { gteDate: oneDay[0], lteDate: oneDay[1], maxOffset: 50000 });
  assert.equal(offsetsOf(old.urls).at(-1), 49901);
  assert.equal(r2.fetched, 50000);
});

test('resolveMaxOffset: 環境変数 FANZA_MAX_OFFSET（既定 5000）。不正な値は例外', () => {
  assert.equal(resolveMaxOffset({}), 5000);
  assert.equal(resolveMaxOffset({ FANZA_MAX_OFFSET: '' }), 5000);
  assert.equal(resolveMaxOffset({ FANZA_MAX_OFFSET: '50000' }), 50000);
  for (const bad of ['0', '-1', '1.5', 'abc']) assert.throws(() => resolveMaxOffset({ FANZA_MAX_OFFSET: bad }), RangeError);
});

test('ingestRanked: offset の上限で打ち切り、警告を通知する', async () => {
  const db = openDb(':memory:');
  const { client, urls } = setup((q) => ({ total: 60000, items: pageItems(q, 60000) }));
  const infos: IngestProgress[] = [];
  await ingestRanked(client, db, { pages: 80, onProgress: (i) => infos.push(i) });
  assert.equal(urls.length, 50);
  assert.ok(offsetsOf(urls).every((o) => o <= 5000));
  assert.equal(infos.filter((i) => i.kind === 'warn').length, 1);
});

test('refreshExisting: result_count が 0 の作品だけが gone になり、返ってきた作品は更新される', async () => {
  const db = openDb(':memory:');
  seed(db, ['t-001', 't-002', 't-003']);
  const { client, urls } = setup(refreshApi('t-002'));
  assert.deepEqual(await refreshExisting(client, db), { checked: 3, updated: 2, gone: 1, failed: 0, aborted: false });
  assert.deepEqual(urls.map((u) => u.searchParams.get('cid')), ['t-001', 't-002', 't-003']); // 1件ずつ
  assert.deepEqual(db.listWorks({ status: 'gone' }).map((w) => w.contentId), ['t-002']);
  assert.equal(db.getWork('t-001')!.title, '新-t-001');
});

test('refreshExisting: 確認できた作品が 0 件（API 全滅の疑い）なら markGone を呼ばず、全件 active のまま', async () => {
  const db = openDb(':memory:');
  seed(db, ['t-001', 't-002', 't-003']);
  let calls = 0;
  const spy: Db = { ...db, markGone: (ids, now) => { calls += 1; return db.markGone(ids, now); } };
  const { client } = setup(() => ({ total: 0, resultCount: 0 }));
  const infos: IngestProgress[] = [];
  const r = await refreshExisting(client, spy, { onProgress: (i) => infos.push(i) });
  assert.deepEqual(r, { checked: 3, updated: 0, gone: 0, failed: 0, aborted: false });
  assert.equal(calls, 0);
  assert.equal(db.countWorks('active'), 3);
  assert.ok(infos.some((i) => i.kind === 'warn'));
});

test('refreshExisting: limit で確認しなかった作品は gone にならない', async () => {
  const db = openDb(':memory:');
  seed(db, ['t-001', 't-002', 't-003', 't-004']);
  const { client, urls } = setup(refreshApi('t-002'));
  assert.deepEqual(await refreshExisting(client, db, { limit: 2 }), { checked: 2, updated: 1, gone: 1, failed: 0, aborted: false });
  assert.equal(urls.length, 2);
  assert.deepEqual(db.listWorks({ status: 'active' }).map((w) => w.contentId), ['t-001', 't-003', 't-004']);
});

test('ingestRanked: sort=rank で offset 1 から取り、rankPosition が 1 始まりの通し番号で付く', async () => {
  const db = openDb(':memory:');
  const { client, urls } = setup(standard(5));
  assert.deepEqual(await ingestRanked(client, db, { pages: 5, hits: 3 }), { ranked: 5, kept: 0, cleared: 0, failed: 0 });
  // total（5件）を超える先は取りに行かない
  assert.deepEqual(urls.map((u) => [u.searchParams.get('sort'), u.searchParams.get('offset')]), [['rank', '1'], ['rank', '4']]);
  assert.deepEqual(db.listWorks().map((w) => w.rankPosition), [1, 2, 3, 4, 5]); // content_id 昇順 = 順位順
  const second = setup(standard(5)); // pages が小さければそのページ数で止まる
  assert.deepEqual(await ingestRanked(second.client, openDb(':memory:'), { pages: 1, hits: 3 }), { ranked: 3, kept: 0, cleared: 0, failed: 0 });
  assert.equal(second.urls.length, 1);
});

test('ingestSynthetic: API を使わず count 件を生成して upsert する', async () => {
  const db = openDb(':memory:');
  assert.deepEqual(await ingestSynthetic(db, { count: 40, seed: 7 }), { upserted: 40 });
  assert.equal(db.countWorks('active'), 40);
});

test('last_ingest_at: どの取り込みも、処理後に now の時刻で更新する', async () => {
  const db = openDb(':memory:');
  const { client } = setup(standard(1));
  assert.equal(db.getMeta('last_ingest_at'), null);
  const steps: Array<(now: () => Date) => Promise<unknown>> = [
    (now) => ingestSynthetic(db, { count: 1, now }),
    (now) => ingestWindow(client, db, { gteDate: oneDay[0], lteDate: oneDay[1], now }),
    (now) => ingestRecent(client, db, { days: 1, now }),
    (now) => ingestRanked(client, db, { pages: 1, now }),
    (now) => refreshExisting(client, db, { now }),
  ];
  for (const [i, step] of steps.entries()) {
    const iso = `2026-11-01T0${i}:00:00.000Z`;
    await step(() => new Date(iso));
    assert.equal(db.getMeta('last_ingest_at'), iso);
  }
});

test('ingestRecent: days 日前の 00:00:00 から今日の 23:59:59 まで（始点は UTC、終点は JST の日付）の窓で取得する', async () => {
  const { client, urls } = setup(standard(1));
  // 2026-11-01 20:00 UTC は JST では 2026-11-02 05:00。どちらの日付で解釈されても取りこぼさない窓になる
  await ingestRecent(client, openDb(':memory:'), { days: 7, now: () => new Date('2026-11-01T20:00:00Z') });
  const q = urls[0]!.searchParams;
  assert.deepEqual([q.get('gte_date'), q.get('lte_date')], ['2026-10-25T00:00:00', '2026-11-02T23:59:59']);
});

test('API の失敗: ingestWindow は握りつぶさず上に投げ、refreshExisting は受け止めて failed に数える。どちらも last_ingest_at を更新せず、gone にしない', async () => {
  const db = openDb(':memory:');
  seed(db, ['t-001']);
  const client = createClient({ ...CLIENT_OPTS, fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch });
  await assert.rejects(ingestWindow(client, db, { gteDate: oneDay[0], lteDate: oneDay[1] }), /HTTP 500/);
  const infos: IngestProgress[] = [];
  assert.deepEqual(await refreshExisting(client, db, { onProgress: (i) => infos.push(i) }), { checked: 1, updated: 0, gone: 0, failed: 1, aborted: false });
  assert.equal(db.getMeta('last_ingest_at'), null); // 1 件も取得できなかった段階は「取り込んだ」と記録しない
  assert.equal(db.countWorks('active'), 1); // 失敗時に gone にしない
  assert.ok(infos.some((i) => i.kind === 'done' && i.message.includes('うち失敗 1 件')));
});

test('refreshExisting: 途中の 1 件が API のエラーでも続け、失敗した作品は gone にも確認済みにも入れず active のまま残す', async () => {
  const db = openDb(':memory:');
  seed(db, ['t-001', 't-002', 't-003', 't-004']);
  const { client, urls } = setup((q) => (q.get('cid') === 't-002' ? FAIL : refreshApi('t-003')(q))); // t-002 は 500、t-003 は 0 件
  const infos: IngestProgress[] = [];
  const r = await refreshExisting(client, db, { now: () => new Date('2026-12-05T00:00:00Z'), onProgress: (i) => infos.push(i) });
  assert.deepEqual(r, { checked: 4, updated: 2, gone: 1, failed: 1, aborted: false });
  assert.equal(urls.length, 4); // 失敗の後も残りを問い合わせる
  assert.deepEqual(db.listWorks({ status: 'active' }).map((w) => w.contentId), ['t-001', 't-002', 't-004']);
  assert.deepEqual(db.listWorks({ status: 'gone' }).map((w) => w.contentId), ['t-003']);
  assert.equal(db.getWork('t-002')!.title, '旧-t-002'); // 失敗した作品は更新されない
  assert.equal(db.getMeta('last_ingest_at'), '2026-12-05T00:00:00.000Z'); // 1 件以上取得できたので更新する
  assert.ok(!infos.some((i) => i.kind === 'warn')); // 連続 5 件に達していないので打ち切らない
  assert.ok(infos.some((i) => i.kind === 'done' && i.message.includes('うち失敗 1 件')));
});

test('refreshExisting: 連続 5 件（既定）の失敗で warn を 1 行出して打ち切り、それまでの更新は残り、残りの作品は gone にならない', async () => {
  const db = openDb(':memory:');
  const ids = Array.from({ length: 10 }, (_, i) => `t-${String(i + 1).padStart(3, '0')}`);
  seed(db, ids);
  const { client, urls } = setup((q) => (['t-001', 't-002'].includes(q.get('cid')!) ? refreshApi()(q) : FAIL)); // 3 件目から全部 500
  const infos: IngestProgress[] = [];
  const r = await refreshExisting(client, db, { now: () => new Date('2026-12-05T00:00:00Z'), onProgress: (i) => infos.push(i) });
  assert.deepEqual(r, { checked: 7, updated: 2, gone: 0, failed: 5, aborted: true });
  assert.equal(urls.length, 7); // 2 件成功 + 5 件失敗で止まり、残り 3 件は問い合わせない
  assert.equal(db.countWorks('active'), 10); // 失敗した作品も、問い合わせなかった作品も active のまま
  assert.equal(db.getWork('t-002')!.title, '新-t-002'); // 打ち切る前の更新は残る
  assert.equal(db.getMeta('last_ingest_at'), '2026-12-05T00:00:00.000Z');
  const warns = infos.filter((i) => i.kind === 'warn');
  assert.equal(warns.length, 1);
  assert.ok(warns[0]!.message.includes('5 件連続') && warns[0]!.message.includes('7 / 10 件') && warns[0]!.message.includes('HTTP 500'));
  assert.ok(infos.some((i) => i.kind === 'done' && i.message.includes('打ち切り')));
  // maxConsecutiveFailures は変えられ、成功が挟まれば数え直す: t-001 失敗 → t-002 成功 → t-003・t-004 失敗で打ち切り
  const db2 = openDb(':memory:');
  seed(db2, ids.slice(0, 6));
  const second = setup((q) => (q.get('cid') === 't-002' ? refreshApi()(q) : FAIL));
  assert.deepEqual(await refreshExisting(second.client, db2, { maxConsecutiveFailures: 2 }), { checked: 4, updated: 1, gone: 0, failed: 3, aborted: true });
  assert.equal(second.urls.length, 4);
  await assert.rejects(refreshExisting(second.client, db2, { maxConsecutiveFailures: 0 }), RangeError);
});

test('ingestRanked: ページの取得に失敗したら warn を出して打ち切る。先に付けた順位は残り、最初のページで失敗したら前回の順位を消さない', async () => {
  const db = openDb(':memory:');
  const t1 = '2026-12-05T01:00:00.000Z';
  const first = setup((q) => (q.get('offset') === '4' ? FAIL : standard(5)(q))); // 2 ページ目（offset 4）だけ 500
  const infos: IngestProgress[] = [];
  assert.deepEqual(await ingestRanked(first.client, db, { pages: 5, hits: 3, now: () => new Date(t1), onProgress: (i) => infos.push(i) }), { ranked: 3, kept: 0, cleared: 0, failed: 1 });
  assert.equal(first.urls.length, 2); // 失敗したページで止める
  assert.deepEqual(db.listWorks().map((w) => w.rankPosition), [1, 2, 3]); // 1 ページ目で付けた順位は残る
  const warns = infos.filter((i) => i.kind === 'warn');
  assert.equal(warns.length, 1);
  assert.ok(warns[0]!.message.includes('4 位以下の古い順位は残します'));
  assert.equal(db.getMeta('last_ingest_at'), t1); // 1 ページ取れたので更新する
  assert.ok(infos.some((i) => i.kind === 'done' && i.message === '人気順の取り込み完了: 3 件に順位を付けました（取得に失敗したページ 1）'));
  // 最初のページから失敗: 順位は前回のまま残し（kept に数える）、last_ingest_at も更新しない
  const second = setup(() => FAIL);
  const infos2: IngestProgress[] = [];
  const r2 = await ingestRanked(second.client, db, { pages: 5, hits: 3, now: () => new Date('2026-12-05T02:00:00.000Z'), onProgress: (i) => infos2.push(i) });
  assert.deepEqual(r2, { ranked: 0, kept: 3, cleared: 0, failed: 1 });
  assert.equal(second.urls.length, 1);
  assert.deepEqual(db.listWorks().map((w) => w.rankPosition), [1, 2, 3]);
  assert.equal(db.getMeta('last_ingest_at'), t1);
  assert.ok(infos2.some((i) => i.kind === 'warn' && i.message.includes('前回のまま')));
});

// ---- 人気順の部分的な取り直し（docs/00 2026-12-05。取得できたページの範囲だけ順位を置き換え、取り直せなかった範囲の古い順位は残す） ----
const rid = (n: number) => `rank-${String(n).padStart(6, '0')}`; // pageItems が sort=rank（gte_date なし）で作る content_id
/** 1〜15 位（hits 3 × 5 ページ）の順位を持つ DB を、前日の全件実行として作る（rid(1)〜rid(15) が順位どおり） */
async function rankedDb(): Promise<Db> {
  const db = openDb(':memory:');
  const r = await ingestRanked(setup(standard(15)).client, db, { pages: 5, hits: 3, now: () => new Date('2026-12-04T16:30:00.000Z') });
  assert.deepEqual(r, { ranked: 15, kept: 0, cleared: 0, failed: 0 });
  return db;
}
const rankOf = (db: Db): Record<string, number | null> => Object.fromEntries(db.listWorks().map((w) => [w.contentId, w.rankPosition]));
/** 並び order（1 位から）の人気順を返す応答。ページは offset と hits で切る */
const fromOrder = (order: string[]) => (q: URLSearchParams): Reply => {
  const offset = Number(q.get('offset'));
  return { total: order.length, items: order.slice(offset - 1, offset - 1 + Number(q.get('hits'))).map((content_id) => ({ content_id, title: `新-${content_id}` })) };
};
// 翌日の人気順: 新しい作品 rid(99) が 2 位に入り、旧 3 位の rid(3) は圏外に落ちる。4 位以下は前日と同じ
const NEXT_DAY = [rid(2), rid(99), rid(1), ...Array.from({ length: 12 }, (_, i) => rid(i + 4))];
const UNCHANGED_4_TO_15 = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [rid(i + 4), i + 4]));
/** ranks のうち rid(4)〜rid(15) の分 */
const tailOf = (ranks: Record<string, number | null>) => Object.fromEntries(Object.entries(ranks).filter(([k]) => k in UNCHANGED_4_TO_15));

test('ingestRanked: pages 1（--ranked-pages 1 相当）では 1 ページ目の範囲だけ順位を置き換え、2〜5 ページ目の範囲にある古い順位は残る', async () => {
  const db = await rankedDb();
  const { client, urls } = setup(fromOrder(NEXT_DAY));
  const infos: IngestProgress[] = [];
  assert.deepEqual(await ingestRanked(client, db, { pages: 1, hits: 3, onProgress: (i) => infos.push(i) }), { ranked: 3, kept: 12, cleared: 1, failed: 0 });
  assert.equal(urls.length, 1);
  const ranks = rankOf(db);
  assert.deepEqual([ranks[rid(2)], ranks[rid(99)], ranks[rid(1)]], [1, 2, 3]); // 1 ページ目は新しい順位
  assert.equal(ranks[rid(3)], null); // 1 ページ目の範囲にいて結果から外れた作品は消える（圏外か下に落ちた）
  assert.deepEqual(tailOf(ranks), UNCHANGED_4_TO_15); // 取り直していない 4〜15 位は前回のまま
  assert.ok(infos.some((i) => i.kind === 'done' && i.message === '人気順の取り込み完了: 3 件に順位を付けました（取り直せなかった範囲の古い順位 12 件はそのまま、圏外になった 1 件は消しました）'));
  assert.ok(!infos.some((i) => i.kind === 'warn'));
});

test('ingestRanked: 全ページ取り直したときは、結果から外れた作品の順位が消え、残す古い順位は 0 件', async () => {
  const db = await rankedDb();
  const { client, urls } = setup(fromOrder(NEXT_DAY));
  assert.deepEqual(await ingestRanked(client, db, { pages: 5, hits: 3 }), { ranked: 15, kept: 0, cleared: 1, failed: 0 });
  assert.equal(urls.length, 5);
  const ranks = rankOf(db);
  assert.deepEqual([ranks[rid(2)], ranks[rid(99)], ranks[rid(1)], ranks[rid(3)]], [1, 2, 3, null]);
  assert.deepEqual(tailOf(ranks), UNCHANGED_4_TO_15);
  assert.deepEqual(db.rankPositions().length, 15);
});

test('ingestRanked: 途中のページが失敗したら、成功したページの範囲は置き換わり、失敗したページ以降の範囲にある古い順位は残る', async () => {
  const db = await rankedDb();
  const t2 = '2026-12-05T16:30:00.000Z';
  const { client, urls } = setup((q) => (q.get('offset') === '4' ? FAIL : fromOrder(NEXT_DAY)(q))); // 2 ページ目（offset 4）だけ 500
  const infos: IngestProgress[] = [];
  const r = await ingestRanked(client, db, { pages: 5, hits: 3, now: () => new Date(t2), onProgress: (i) => infos.push(i) });
  assert.deepEqual(r, { ranked: 3, kept: 12, cleared: 1, failed: 1 });
  assert.equal(urls.length, 2); // 失敗したページで打ち切る（3 ページ目以降は問い合わせない）
  const ranks = rankOf(db);
  assert.deepEqual([ranks[rid(2)], ranks[rid(99)], ranks[rid(1)], ranks[rid(3)]], [1, 2, 3, null]); // 成功した 1 ページ目は置き換わる
  assert.deepEqual(tailOf(ranks), UNCHANGED_4_TO_15); // 失敗した 2 ページ目と、その先の 3〜5 ページ目の範囲は前回のまま
  const warns = infos.filter((i) => i.kind === 'warn');
  assert.equal(warns.length, 1);
  assert.ok(warns[0]!.message.includes('4 位以下の古い順位は残します') && warns[0]!.message.includes('HTTP 500'));
  assert.ok(infos.some((i) => i.kind === 'done' && i.message === '人気順の取り込み完了: 3 件に順位を付けました（取り直せなかった範囲の古い順位 12 件はそのまま、圏外になった 1 件は消しました、取得に失敗したページ 1）'));
  assert.equal(db.getMeta('last_ingest_at'), t2); // 1 ページ取れたので更新する
});

test('ingestRanked: 全ページ失敗なら順位に触れず（setRankPositions を呼ばない）、last_ingest_at も更新しない', async () => {
  const db = await rankedDb();
  const before = rankOf(db), stamp = db.getMeta('last_ingest_at');
  let writes = 0;
  const spy: Db = { ...db, setRankPositions: (entries) => { writes += 1; db.setRankPositions(entries); } };
  const { client, urls } = setup(() => FAIL);
  const infos: IngestProgress[] = [];
  assert.deepEqual(await ingestRanked(client, spy, { pages: 5, hits: 3, onProgress: (i) => infos.push(i) }), { ranked: 0, kept: 15, cleared: 0, failed: 1 });
  assert.equal(urls.length, 1);
  assert.equal(writes, 0);
  assert.deepEqual(rankOf(db), before);
  assert.equal(db.getMeta('last_ingest_at'), stamp);
  assert.ok(infos.some((i) => i.kind === 'warn' && i.message.includes('順位は前回のまま残します')));
  assert.ok(infos.some((i) => i.kind === 'done' && i.message === '人気順の取り込み完了: 0 件に順位を付けました（取り直せなかった範囲の古い順位 15 件はそのまま、取得に失敗したページ 1）'));
});

test('ingestRanked: 1 ページ目が 0 件なら「取れなかった」扱いにして順位に触れず（setRankPositions を呼ばない）、last_ingest_at も更新しない', async () => {
  const db = await rankedDb();
  const before = rankOf(db), stamp = db.getMeta('last_ingest_at');
  let writes = 0;
  const spy: Db = { ...db, setRankPositions: (entries) => { writes += 1; db.setRankPositions(entries); } };
  const { client, urls } = setup(() => ({ total: 15 })); // items なし（実 API の 0 件と同じ形）。total は残っている
  const infos: IngestProgress[] = [];
  const r = await ingestRanked(client, spy, { pages: 5, hits: 3, now: () => new Date('2026-12-05T16:30:00.000Z'), onProgress: (i) => infos.push(i) });
  assert.deepEqual(r, { ranked: 0, kept: 15, cleared: 0, failed: 1 }); // cli の全失敗判定（ranked 0 かつ failed > 0）に乗る
  assert.equal(urls.length, 1); // 2 ページ目以降は問い合わせない
  assert.equal(writes, 0);
  assert.deepEqual(rankOf(db), before);
  assert.equal(db.getMeta('last_ingest_at'), stamp);
  const warns = infos.filter((i) => i.kind === 'warn');
  assert.equal(warns.length, 1);
  assert.ok(warns[0]!.message.includes('1 ページ目が 0 件') && warns[0]!.message.includes('順位には触れません'));
  // 2 ページ目以降の空ページは末尾として扱う: 1 ページ目が取れていれば、その先の範囲の古い順位は消える
  const second = setup((q) => (q.get('offset') === '1' ? fromOrder(NEXT_DAY)(q) : { total: 15 }));
  assert.deepEqual(await ingestRanked(second.client, db, { pages: 5, hits: 3 }), { ranked: 3, kept: 0, cleared: 13, failed: 0 }); // 旧 3 位 + 旧 4〜15 位
  assert.equal(second.urls.length, 2);
  assert.deepEqual([rankOf(db)[rid(2)], rankOf(db)[rid(99)], rankOf(db)[rid(1)]], [1, 2, 3]);
});

test('ingestRanked: 末尾まで取れたときは、それより下の古い順位も消える（人気順の件数が減っても古い順位が残らない）', async () => {
  const db = await rankedDb();
  const { client, urls } = setup(fromOrder(NEXT_DAY.slice(0, 7))); // 人気順が 7 件に減った
  assert.deepEqual(await ingestRanked(client, db, { pages: 5, hits: 3 }), { ranked: 7, kept: 0, cleared: 9, failed: 0 }); // 消えるのは旧 3 位（圏外）1 件 + 旧 8〜15 位（末尾より下）8 件
  assert.equal(urls.length, 3); // offset 1, 4, 7（7 + 3 > 7 で末尾）
  const ranks = rankOf(db);
  assert.deepEqual(NEXT_DAY.slice(0, 7).map((id) => ranks[id]), [1, 2, 3, 4, 5, 6, 7]);
  assert.ok([rid(3), ...NEXT_DAY.slice(7)].every((id) => ranks[id] === null)); // 旧 3 位（圏外）と旧 8〜15 位（末尾より下）
});

test('不正な引数（窓の前後逆・日付形式・存在しない日付・days）は RangeError で、通信しない', async () => {
  const db = openDb(':memory:');
  const { client, urls } = setup(standard(1));
  await assert.rejects(ingestWindow(client, db, { gteDate: oneDay[1], lteDate: oneDay[0] }), RangeError);
  await assert.rejects(ingestWindow(client, db, { gteDate: '2026-10-01', lteDate: oneDay[1] }), RangeError);
  await assert.rejects(ingestWindow(client, db, { gteDate: '2026-02-30T00:00:00', lteDate: oneDay[1] }), RangeError);
  await assert.rejects(ingestRecent(client, db, { days: -1 }), RangeError);
  assert.equal(urls.length, 0);
});

test('api の検証: offset は 1 以上 上限以下（既定 5000）。maxOffset に 50000 を渡せば旧上限、Search 系も同じ上限', async () => {
  const { client, urls } = setup(standard(10));
  for (const offset of [0, 5001, 50000]) await assert.rejects(() => client.itemList({ offset }), RangeError, String(offset));
  await assert.rejects(() => client.genreSearch({ floor_id: 43, offset: 5001 }), RangeError);
  await assert.rejects(() => client.actressSearch({ offset: 5001 }), RangeError);
  assert.equal(urls.length, 0); // 通信しない
  await client.itemList({ offset: 5000 });
  assert.equal(urls.length, 1);
  const old = createClient({ ...CLIENT_OPTS, maxOffset: 50000, fetchImpl: (async () => new Response(JSON.stringify({ result: { status: 200, result_count: 0, total_count: 0 } }))) as typeof fetch });
  await old.itemList({ offset: 50000 });
  await assert.rejects(() => old.itemList({ offset: 50001 }), RangeError);
});

test('refreshExisting: fetchedAt の古い順に limit 件だけ確認する（同じ日時なら content_id 昇順）', async () => {
  const db = openDb(':memory:');
  const at = (ids: string[], fetchedAt: string) => db.upsertWorks(normalizeItems(ids.map((content_id) => ({ content_id, title: `旧-${content_id}` })), { fetchedAt }));
  at(['t-001', 't-002'], '2026-10-20T00:00:00.000Z');
  at(['t-004', 't-003'], '2026-10-01T00:00:00.000Z');
  at(['t-005'], '2026-10-10T00:00:00.000Z');
  const { client, urls } = setup(refreshApi());
  assert.deepEqual(await refreshExisting(client, db, { limit: 3 }), { checked: 3, updated: 3, gone: 0, failed: 0, aborted: false });
  assert.deepEqual(urls.map((u) => u.searchParams.get('cid')), ['t-003', 't-004', 't-005']);
});

test('refreshExisting: limit を省くと既定の上限（DEFAULT_REFRESH_LIMIT 件）で止まる', async () => {
  const db = openDb(':memory:');
  seed(db, Array.from({ length: DEFAULT_REFRESH_LIMIT + 5 }, (_, i) => `t-${String(i).padStart(5, '0')}`));
  const { client, urls } = setup(refreshApi());
  assert.equal((await refreshExisting(client, db)).checked, DEFAULT_REFRESH_LIMIT);
  assert.equal(urls.length, DEFAULT_REFRESH_LIMIT);
  assert.equal(db.countWorks('active'), DEFAULT_REFRESH_LIMIT + 5); // 確認しなかった作品は gone にならない
});

test('refreshExisting: publish を渡すと公開対象を上限の 2/3 まで先に、残りをそれ以外から（どちらも古い順）。足りない側の分は他方に回す', async () => {
  const db = openDb(':memory:');
  const at = (id: string, fetchedAt: string, recent: boolean) => db.upsertWorks(normalizeItems(
    [{ content_id: id, title: `旧-${id}`, ...(recent ? { date: '2026-10-20 00:00:00' } : {}) }], { fetchedAt }));
  // 公開対象（直近の配信）p-1..p-4 と、それ以外 o-1..o-4。取得日時は p-3 → p-1 → p-2 → p-4、o-2 → o-1 → o-3 → o-4 の順に古い
  at('p-3', '2026-10-01T00:00:00.000Z', true); at('p-1', '2026-10-02T00:00:00.000Z', true); at('p-2', '2026-10-03T00:00:00.000Z', true); at('p-4', '2026-10-04T00:00:00.000Z', true);
  at('o-2', '2026-09-01T00:00:00.000Z', false); at('o-1', '2026-09-02T00:00:00.000Z', false); at('o-3', '2026-09-03T00:00:00.000Z', false); at('o-4', '2026-09-04T00:00:00.000Z', false);
  const publish = { now: new Date('2026-11-01T00:00:00Z'), policy: { recentMonths: 3, minReviews: 20, includeRanked: true, includeFollowed: true }, follow: { actresses: [], series: [], makers: [] } };
  const ids = (list: { contentId: string }[]) => list.map((w) => w.contentId);
  const active = db.listWorks({ status: 'active' });
  let r = pickRefreshTargets(active, 6, publish);
  assert.deepEqual([ids(r.published), ids(r.others)], [['p-3', 'p-1', 'p-2', 'p-4'], ['o-2', 'o-1']]); // 2/3 = 4 件 + 2 件
  r = pickRefreshTargets(active, 3, publish);
  assert.deepEqual([ids(r.published), ids(r.others)], [['p-3', 'p-1'], ['o-2']]);
  r = pickRefreshTargets(active, 9, publish, 0.5);
  assert.deepEqual([ids(r.published), ids(r.others)], [['p-3', 'p-1', 'p-2', 'p-4'], ['o-2', 'o-1', 'o-3', 'o-4']]); // 上限 9 に 8 件しか無い
  r = pickRefreshTargets(active.filter((w) => !w.contentId.startsWith('o-') || w.contentId === 'o-2'), 6, publish); // それ以外が 1 件 → 残りは公開対象で埋める
  assert.deepEqual([ids(r.published), ids(r.others)], [['p-3', 'p-1', 'p-2', 'p-4'], ['o-2']]);
  r = pickRefreshTargets(active.filter((w) => w.contentId === 'p-3' || w.contentId.startsWith('o-')), 6, publish); // 公開対象が 1 件 → 残りはそれ以外に回す
  assert.deepEqual([ids(r.published), ids(r.others)], [['p-3'], ['o-2', 'o-1', 'o-3', 'o-4']]);
  assert.deepEqual([ids(pickRefreshTargets(active, 3).published), ids(pickRefreshTargets(active, 3).others)], [[], ['o-2', 'o-1', 'o-3']]); // publish なしは従来どおり古い順
  assert.throws(() => pickRefreshTargets(active, 3, publish, 1.5), RangeError);
  assert.equal(DEFAULT_PUBLISH_SHARE, 2 / 3);
  const { client, urls } = setup(refreshApi());
  const infos: IngestProgress[] = [];
  assert.deepEqual(await refreshExisting(client, db, { limit: 6, publish, onProgress: (i) => infos.push(i) }), { checked: 6, updated: 6, gone: 0, failed: 0, aborted: false });
  assert.deepEqual(urls.map((u) => u.searchParams.get('cid')), ['p-3', 'p-1', 'p-2', 'p-4', 'o-2', 'o-1']);
  assert.ok(infos.some((i) => i.message.includes('公開対象 4 件 + その他 2 件')));
});
