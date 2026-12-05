// cli の runIngest（取り込みの段階の区切りと終了コード）のテスト。fetch を差し替えた偽のクライアントだけを使い、通信はしない。
// テストデータはすべて合成（実在の作品名や実際の API 応答は使わない）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createClient } from '../src/data/api.ts';
import { runIngest } from '../src/data/cli.ts';
import type { Flags } from '../src/data/cli.ts';
import { openDb } from '../src/data/db.ts';
import type { Db } from '../src/data/db.ts';
import { normalizeItems } from '../src/data/normalize.ts';

const CLIENT_OPTS = { apiId: 'TEST_API_ID_DUMMY', affiliateId: 'testaff-990', minIntervalMs: 0, maxRetries: 0, sleep: async () => {} };
const config = (name: string) => fileURLToPath(new URL(`../config/${name}`, import.meta.url));
// 日次と同じ段階（直近 → 再取得 → 人気順）。出演者プロフィールは別のテストで足す
const FLAGS: Flags = {
  follow: false, followConfig: config('follow.json'), recentDays: 1, refresh: true, refreshLimit: 10, rankedPages: 1,
  actressProfiles: null, actressProfilesMax: null, synthetic: null, publishConfig: config('publish.json'), out: 'unused.csv',
};

/** fails が true を返す呼び出しは HTTP 500（maxRetries 0 なので即 Error）、それ以外は合成の 1 件を返す偽のクライアント */
function fakeClient(fails: (q: URLSearchParams, path: string) => boolean) {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const path = url.pathname.split('/').at(-1) as string;
    if (fails(url.searchParams, path)) return new Response('{}', { status: 500 });
    const cid = url.searchParams.get('cid');
    const actressId = url.searchParams.get('actress_id');
    const result = path === 'ActressSearch'
      ? { status: 200, result_count: 1, total_count: 1, first_position: 1, actress: [{ id: actressId, name: `出演者${actressId}` }] }
      : (() => { const items = [cid ? { content_id: cid, title: `新-${cid}` } : { content_id: 'c-001', title: 'テスト作品1', iteminfo: { actress: [{ id: '501', name: '出演者501' }] } }];
          return { status: 200, result_count: items.length, total_count: items.length, first_position: 1, items }; })();
    return new Response(JSON.stringify({ request: { parameters: { api_id: 'TEST_API_ID_DUMMY' } }, result }));
  }) as typeof fetch;
  return { client: createClient({ ...CLIENT_OPTS, fetchImpl }), urls };
}

/** 既存の active 作品を入れた DB */
function seeded(ids: string[]): Db {
  const db = openDb(':memory:');
  db.upsertWorks(normalizeItems(ids.map((content_id) => ({ content_id, title: `旧-${content_id}` })), { fetchedAt: '2026-10-01T00:00:00.000Z' }));
  return db;
}

/** console.log / console.error の出力を捕まえて run を実行する */
async function capture<T>(run: () => Promise<T>): Promise<{ result: T; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const { log, error } = console;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try {
    return { result: await run(), out, err };
  } finally {
    console.log = log;
    console.error = error;
  }
}
const warningsOf = (out: string[]) => out.filter((l) => l.startsWith('::warning title=取り込みの一部が失敗::'));

test('runIngest: 1 つの段階が API のエラーで失敗しても次の段階へ進み、0 を返して失敗した段階を ::warning に出す', async () => {
  const db = seeded(['c-010']);
  const { client, urls } = fakeClient((q) => q.get('sort') === 'rank'); // 人気順だけ 500
  const { result, out, err } = await capture(() => runIngest(db, FLAGS, { client }));
  assert.equal(result, 0);
  assert.ok(urls.some((u) => u.searchParams.get('sort') === 'date')); // 直近
  assert.ok(urls.some((u) => u.searchParams.has('cid'))); // 再取得
  assert.ok(urls.some((u) => u.searchParams.get('sort') === 'rank')); // 人気順（失敗）
  assert.equal(err.length, 1); // 人気順は最初のページで失敗 → 例外ではなく「1 件も取得できず」で段階の失敗になる
  assert.ok(err[0]!.startsWith('エラー: 人気順の取り込みに失敗しました（次の段階へ進みます）: API から 1 件も取得できませんでした（ranked=0 kept=0 cleared=0 failed=1）'));
  assert.ok(out.some((l) => l.includes('人気順 1 位からのページを取得できなかった') && l.includes('HTTP 500'))); // 段階自身の warn はログに出る
  const warnings = warningsOf(out);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes('人気順の取り込み: API から 1 件も取得できませんでした'));
  assert.equal(db.getWork('c-010')!.title, '新-c-010'); // 再取得は終わっている
  assert.ok(db.getMeta('last_ingest_at') !== null);
  db.close();
});

test('runIngest: 全段階が失敗したら 1 を返す。例外を投げない段階でも、API から 1 件も取れなければ失敗に数える。::warning は出さない', async () => {
  const db = seeded(['c-010', 'c-011']);
  const { client } = fakeClient(() => true);
  const { result, out, err } = await capture(() => runIngest(db, FLAGS, { client }));
  assert.equal(result, 1);
  const errors = err.filter((l) => l.startsWith('エラー: '));
  assert.deepEqual(errors.map((l) => l.split('に失敗しました')[0]), ['エラー: 直近の取り込み', 'エラー: 再取得', 'エラー: 人気順の取り込み', 'エラー: 取り込みの全段階が失敗しました（3 段階）']);
  assert.ok(errors[1]!.includes('API から 1 件も取得できませんでした') && errors[2]!.includes('API から 1 件も取得できませんでした'));
  assert.equal(warningsOf(out).length, 0);
  assert.equal(db.getMeta('last_ingest_at'), null);
  assert.equal(db.countWorks('active'), 2); // 失敗で gone にしない
  db.close();
});

test('runIngest: 段階の中の一部失敗（連続失敗の打ち切りを含む）は成功に数えて 0 を返し、::warning に残す。出演者プロフィールの段階も同じ', async () => {
  const ids = Array.from({ length: 8 }, (_, i) => `r-${String(i).padStart(3, '0')}`); // 直近で入る合成作品 c-001 と重ねない
  const db = seeded(ids);
  // 再取得は 3 件目から 500（2 件成功 → 5 件連続失敗で打ち切り）、出演者は全員 500、直近と人気順は成功
  const { client, urls } = fakeClient((q) => (q.has('cid') && !['r-000', 'r-001'].includes(q.get('cid')!)) || q.has('actress_id'));
  const flags: Flags = { ...FLAGS, actressProfiles: 'missing', actressProfilesMax: 10 };
  const { result, out, err } = await capture(() => runIngest(db, flags, { client }));
  assert.equal(result, 0);
  assert.equal(urls.filter((u) => u.searchParams.has('cid')).length, 7);
  assert.equal(err.length, 1); // 出演者プロフィール（全員失敗）だけが段階の失敗
  assert.ok(err[0]!.startsWith('エラー: 出演者プロフィールの取り込みに失敗しました'));
  const warnings = warningsOf(out);
  assert.equal(warnings.length, 2);
  assert.ok(warnings[0]!.includes('出演者プロフィールの取り込み: API から 1 件も取得できませんでした'));
  assert.ok(warnings[1]!.includes('再取得: 一部が失敗しました') && warnings[1]!.includes('failed=5 aborted=true'));
  assert.equal(db.countWorks('active'), ids.length + 1); // 直近で 1 件増え、失敗した作品は gone にならない
  db.close();
});

test('runIngest: 合成データのときは API を使わず 0 を返す（client は不要）', async () => {
  const db = openDb(':memory:');
  const { result, out, err } = await capture(() => runIngest(db, { ...FLAGS, synthetic: 5 }));
  assert.equal(result, 0);
  assert.equal(err.length, 0);
  assert.equal(warningsOf(out).length, 0);
  assert.equal(db.countWorks('active'), 5);
  db.close();
});
