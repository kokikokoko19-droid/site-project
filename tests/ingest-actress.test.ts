// 出演者プロフィールの取り込み（ingest-actress）のテスト。fetch を差し替えた合成レスポンスだけを使い、通信はしない。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClient } from '../src/data/api.ts';
import { openDb } from '../src/data/db.ts';
import { exportAll } from '../src/data/export.ts';
import { actressIdsInWorks, ingestActressProfiles, ingestSyntheticActressProfiles, normalizeActress } from '../src/data/ingest-actress.ts';
import type { IngestProgress } from '../src/data/ingest.ts';
import { normalizeItems } from '../src/data/normalize.ts';
import { syntheticActressList, syntheticItemList } from '../src/data/synthetic.ts';

const CLIENT_OPTS = { apiId: 'TEST_API_ID_DUMMY', affiliateId: 'testaff-990', minIntervalMs: 0, maxRetries: 0, sleep: async () => {} };
const AT = '2026-11-03T00:00:00.000Z';
const NOW = () => new Date(AT);

/** actress_id に応じて、その1人だけを返す fetch の差し替え。imageURL つき */
function setup() {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const id = url.searchParams.get('actress_id') as string;
    const body = syntheticActressList({ ids: [id], seed: 3 });
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  return { client: createClient({ ...CLIENT_OPTS, fetchImpl }), urls };
}

/** 合成の作品を入れた DB */
function dbWithWorks(count: number) {
  const db = openDb(':memory:');
  db.upsertWorks(normalizeItems(syntheticItemList({ count }).result.items, { fetchedAt: AT }));
  return db;
}

test('正規化: 数値化・null化・imageURL の除外', () => {
  const p = normalizeActress({
    id: 101, name: '出演者X', ruby: '', birthday: null, blood_type: 'A', hobby: '',
    prefectures: '東京都', height: '160', bust: '84', waist: '', hip: '0',
    imageURL: { small: 'https://example.invalid/a.jpg' },
    listURL: { digital: 'https://example.invalid/l', monthly: '', mono: '' },
  }, AT);
  assert.deepEqual(p, {
    id: '101', name: '出演者X', ruby: null, birthday: null, bloodType: 'A', hobby: null,
    prefectures: '東京都', height: 160, bust: 84, waist: null, hip: null, cup: null,
    listUrl: 'https://example.invalid/l', fetchedAt: AT,
  });
  assert.ok(!JSON.stringify(p).includes('imageURL') && !JSON.stringify(p).includes('a.jpg'));
  assert.equal(normalizeActress({ name: 'ID無し' }, AT), null);
});

test('ids 省略時は works の出演者全員が対象になり、DB に画像URLなしで保存される', async () => {
  const db = dbWithWorks(30);
  const expected = actressIdsInWorks(db);
  assert.ok(expected.length > 1);
  const { client, urls } = setup();
  const res = await ingestActressProfiles(client, db, { now: NOW });
  assert.equal(res.requested, expected.length);
  assert.equal(res.upserted, expected.length);
  assert.deepEqual(urls.map((u) => u.searchParams.get('actress_id')).sort(), expected);
  assert.deepEqual(db.listActressProfiles().map((a) => a.id).sort(), expected);
  assert.equal(db.getMeta('last_actress_ingest_at'), AT);
  const one = db.getActressProfile(expected[0] as string);
  assert.ok(one && !('imageURL' in one) && one.fetchedAt === AT);
  assert.equal(db.getActressProfile('no-such-id'), null);
  db.close();
});

test('ids 指定時はその分だけ問い合わせ、応答に該当 id が無ければ missing に数える', async () => {
  const db = dbWithWorks(5);
  const fetchImpl = (async () => new Response(JSON.stringify(syntheticActressList({ ids: ['999'] })))) as typeof fetch;
  const client = createClient({ ...CLIENT_OPTS, fetchImpl });
  const res = await ingestActressProfiles(client, db, { ids: ['999', '888'], now: NOW });
  assert.deepEqual(res, { requested: 2, upserted: 1, missing: 1, skipped: 0, deferred: 0, failed: 0, aborted: false });
  assert.deepEqual(db.listActressProfiles().map((a) => a.id), ['999']);
  db.close();
});

test('onlyMissing と max: 保存済みの出演者は問い合わせず、上限を超えた分は次回に回す', async () => {
  const db = dbWithWorks(60);
  const all = actressIdsInWorks(db);
  assert.ok(all.length >= 8, `出演者が少なすぎます: ${all.length}`);
  // 先に 2 人分を入れておく
  await ingestActressProfiles(setup().client, db, { ids: all.slice(0, 2), now: NOW });
  const { client, urls } = setup();
  const res = await ingestActressProfiles(client, db, { onlyMissing: true, max: 3, now: NOW });
  assert.deepEqual(res, { requested: 3, upserted: 3, missing: 0, skipped: 2, deferred: all.length - 5, failed: 0, aborted: false });
  assert.deepEqual(urls.map((u) => u.searchParams.get('actress_id')), all.slice(2, 5));
  assert.equal(db.listActressProfiles().length, 5);
  // 2 回目は続きから。上限なしなら残り全員
  const second = setup();
  const res2 = await ingestActressProfiles(second.client, db, { onlyMissing: true, now: NOW });
  assert.deepEqual([res2.requested, res2.skipped, res2.deferred], [all.length - 5, 5, 0]);
  assert.deepEqual(db.listActressProfiles().map((a) => a.id).sort(), all);
  // onlyMissing なしなら保存済みでも全員問い合わせる（取り直し）
  const third = setup();
  const res3 = await ingestActressProfiles(third.client, db, { now: NOW });
  assert.deepEqual([res3.requested, res3.skipped, res3.deferred, third.urls.length], [all.length, 0, 0, all.length]);
  db.close();
});

/** fails が true を返す呼び出しだけ HTTP 500 にする fetch の差し替え（maxRetries 0 なので再試行なしで Error になる） */
function setupFailing(fails: (id: string) => boolean) {
  const urls: URL[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    const id = url.searchParams.get('actress_id') as string;
    if (fails(id)) return new Response('{}', { status: 500 });
    return new Response(JSON.stringify(syntheticActressList({ ids: [id], seed: 3 })));
  }) as typeof fetch;
  return { client: createClient({ ...CLIENT_OPTS, fetchImpl }), urls };
}

test('API のエラー: 1 人の失敗は飛ばして続け（保存されず次回に回る）、連続 5 人で warn を出して打ち切る', async () => {
  const db = dbWithWorks(60);
  const all = actressIdsInWorks(db);
  assert.ok(all.length >= 8, `出演者が少なすぎます: ${all.length}`);
  const one = setupFailing((id) => id === all[1]); // 2 人目だけ 500
  const res = await ingestActressProfiles(one.client, db, { onlyMissing: true, max: 4, now: NOW });
  assert.deepEqual(res, { requested: 4, upserted: 3, missing: 0, skipped: 0, deferred: all.length - 4, failed: 1, aborted: false });
  assert.equal(one.urls.length, 4); // 失敗の後も続ける
  assert.deepEqual(db.listActressProfiles().map((a) => a.id).sort(), [all[0], all[2], all[3]].sort());
  assert.equal(db.getMeta('last_actress_ingest_at'), AT);
  // 次回は失敗した人から続く（保存されていないので onlyMissing で拾う）。全部 500 なら 5 人で打ち切り、残りは次回に回す
  const down = setupFailing(() => true);
  const infos: IngestProgress[] = [];
  const res2 = await ingestActressProfiles(down.client, db, { onlyMissing: true, now: () => new Date('2026-11-04T00:00:00.000Z'), onProgress: (i) => infos.push(i) });
  assert.equal(down.urls[0]!.searchParams.get('actress_id'), all[1]);
  assert.deepEqual(res2, { requested: 5, upserted: 0, missing: 0, skipped: 3, deferred: all.length - 3 - 5, failed: 5, aborted: true });
  assert.equal(down.urls.length, 5);
  const warns = infos.filter((i) => i.kind === 'warn');
  assert.equal(warns.length, 1);
  assert.ok(warns[0]!.message.includes('5 件連続') && warns[0]!.message.includes(`5 / ${all.length - 3} 人`));
  assert.equal(db.getMeta('last_actress_ingest_at'), AT); // 1 件も取得できなかったので更新しない
  assert.equal(db.listActressProfiles().length, 3);
  // 打ち切る件数は変えられる
  const r3 = await ingestActressProfiles(setupFailing(() => true).client, db, { onlyMissing: true, maxConsecutiveFailures: 2, now: NOW });
  assert.deepEqual([r3.requested, r3.failed, r3.aborted], [2, 2, true]);
  await assert.rejects(ingestActressProfiles(down.client, db, { maxConsecutiveFailures: 0, now: NOW }), RangeError);
  db.close();
});

test('合成経路: works の出演者全員分が入り、欠損パターンが混ざる', async () => {
  const db = dbWithWorks(40);
  const expected = actressIdsInWorks(db);
  const res = await ingestSyntheticActressProfiles(db, { now: NOW });
  assert.equal(res.upserted, expected.length);
  const list = db.listActressProfiles();
  assert.ok(list.some((a) => a.birthday === null) && list.some((a) => a.cup === null) && list.some((a) => a.hobby === null));
  assert.ok(list.every((a) => a.name.startsWith('出演者')));
  db.close();
});

test('export: actresses.json に works に出てくる出演者だけが出る', async () => {
  const db = dbWithWorks(20);
  await ingestSyntheticActressProfiles(db, { now: NOW });
  db.upsertActressProfiles([{ ...(db.listActressProfiles()[0] as object), id: 'unused-1', name: '出演者Z' } as never]);
  const dir = mkdtempSync(join(tmpdir(), 'actress-export-'));
  try {
    exportAll(db, join(dir, 'out'), { now: new Date(AT) });
    const out = JSON.parse(readFileSync(join(dir, 'out', 'actresses.json'), 'utf8')) as { id: string }[];
    assert.deepEqual(out.map((a) => a.id), actressIdsInWorks(db).filter((id) => db.getActressProfile(id)));
    assert.ok(!out.some((a) => a.id === 'unused-1'));
    assert.ok(!readFileSync(join(dir, 'out', 'actresses.json'), 'utf8').includes('imageURL'));
  } finally { rmSync(dir, { recursive: true, force: true }); db.close(); }
});
