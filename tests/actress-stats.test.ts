// 出演者の集計（src/lib/actress-stats.ts）のテスト: 単体作品の数え方、人気度、人気順の並び、代表作、記憶（同じ catalog なら同じ Map）
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCatalog } from '../src/lib/catalog.ts';
import type { CatalogWork } from '../src/lib/catalog.ts';
import {
  actressStats, castCount, globalMeanAvg, isSolo, rankActresses, rankBonus, rankByPopularity, workBayes, workPopularity,
} from '../src/lib/actress-stats.ts';

function mk(id: string, over: Partial<CatalogWork> = {}): CatalogWork {
  return {
    contentId: id, productId: null, title: `作品 ${id}`, url: null, affiliateUrl: null,
    volumeMin: 120, releasedAt: '2026-10-01', reviewCount: 10, reviewAvg: 4.0, priceMin: 1480, listPrice: 1980,
    deliveries: [], imageList: null, imageSmall: null, imageLarge: null, sampleImages: [], sampleMovie: null, campaigns: [],
    genres: [], actresses: [], series: [], makers: [], labels: [], directors: [],
    rankPosition: null, fetchedAt: '2026-11-01T00:00:00Z', status: 'active',
    derivedLabels: [], similarIds: [], outboundUrl: null, price: null, ...over,
  };
}
const ref = (id: string, name: string) => ({ id, name });
const A = ref('a1', '出演者A'), B = ref('a2', '出演者B'), C = ref('a3', '出演者C');
const near = (x: number, y: number, msg?: string) => assert.ok(Math.abs(x - y) < 1e-9, msg ?? `${x} と ${y}`);

describe('castCount / isSolo', () => {
  it('出演者 id を重複なく数える。空の id は数えない', () => {
    assert.equal(castCount(mk('w', { actresses: [A] })), 1);
    assert.equal(castCount(mk('w', { actresses: [A, A] })), 1); // 同じ人が 2 回入っていても 1 人
    assert.equal(castCount(mk('w', { actresses: [A, B] })), 2);
    assert.equal(castCount(mk('w', { actresses: [ref('', '名無し'), A] })), 1);
    assert.equal(castCount(mk('w', { actresses: [] })), 0);
  });
  it('単体作品は出演者が 1 人だけのとき', () => {
    assert.equal(isSolo(mk('w', { actresses: [A] })), true);
    assert.equal(isSolo(mk('w', { actresses: [A, A] })), true);
    assert.equal(isSolo(mk('w', { actresses: [A, B] })), false);
    assert.equal(isSolo(mk('w', { actresses: [] })), false);
  });
});

describe('actressStats: 単体作品の数', () => {
  const c = buildCatalog([
    mk('0001', { releasedAt: '2026-10-04', actresses: [A] }),
    mk('0002', { releasedAt: '2026-10-03', actresses: [A, A] }), // 重複 id は 1 人 → 単体
    mk('0003', { releasedAt: '2026-10-02', actresses: [A, B] }),
    mk('0004', { releasedAt: '2026-10-01', actresses: [A, B, C] }),
  ]);
  const s = actressStats(c);
  it('A は 4 本のうち単体 2 本、B は 2 本で単体 0、C は 1 本で単体 0', () => {
    assert.deepEqual([s.get('a1')!.works, s.get('a1')!.solo], [4, 2]);
    assert.deepEqual([s.get('a2')!.works, s.get('a2')!.solo], [2, 0]);
    assert.deepEqual([s.get('a3')!.works, s.get('a3')!.solo], [1, 0]);
  });
});

describe('人気度', () => {
  it('rankBonus: 1〜500 位は (501 - 順位) / 5。501 位以下・null・0 以下は 0', () => {
    assert.equal(rankBonus(1), 100);
    assert.equal(rankBonus(101), 80);
    near(rankBonus(500), 0.2);
    assert.equal(rankBonus(501), 0);
    assert.equal(rankBonus(0), 0);
    assert.equal(rankBonus(null), 0);
  });
  it('workPopularity: (レビュー件数 + 加点) / 出演者数。共演作は人数で割る', () => {
    assert.equal(workPopularity(mk('w', { reviewCount: 10, actresses: [A] })), 10);
    assert.equal(workPopularity(mk('w', { reviewCount: 10, actresses: [A, B] })), 5);
    assert.equal(workPopularity(mk('w', { reviewCount: 10, actresses: [A, B, A] })), 5); // 重複は 1 人
    assert.equal(workPopularity(mk('w', { reviewCount: 10, actresses: [A], rankPosition: 1 })), 110);
    assert.equal(workPopularity(mk('w', { reviewCount: 10, actresses: [A], rankPosition: 501 })), 10); // 501 位以上は加点なし
    assert.equal(workPopularity(mk('w', { reviewCount: 0, reviewAvg: null, actresses: [A, B], rankPosition: 1 })), 50);
    assert.equal(workPopularity(mk('w', { reviewCount: 7, actresses: [] })), 7); // 出演者なしは 1 人として扱う
  });
  it('actressStats: 作品ごとの値の合計', () => {
    const c = buildCatalog([
      mk('0001', { releasedAt: '2026-10-03', reviewCount: 10, actresses: [A] }), // A +10
      mk('0002', { releasedAt: '2026-10-02', reviewCount: 30, actresses: [A, B] }), // A +15, B +15
      mk('0003', { releasedAt: '2026-10-01', reviewCount: 0, reviewAvg: null, rankPosition: 1, actresses: [A, B, C] }), // 各 +100/3
    ]);
    const s = actressStats(c);
    near(s.get('a1')!.popularity, 10 + 15 + 100 / 3);
    near(s.get('a2')!.popularity, 15 + 100 / 3);
    near(s.get('a3')!.popularity, 100 / 3);
  });
});

describe('rankByPopularity', () => {
  const E = ref('a5', '出演者E'), F = ref('a6', '出演者F'), D = ref('a4', 'あ'), C2 = ref('a3', 'い');
  const c = buildCatalog([
    mk('e1', { releasedAt: '2026-01-01', reviewCount: 30, actresses: [E] }), // E: 30
    mk('a1', { releasedAt: '2026-10-01', reviewCount: 20, actresses: [A] }), // A: 20、1 本
    mk('b1', { releasedAt: '2026-09-01', actresses: [B] }), // B: 20、2 本、最新 09-01
    mk('b2', { releasedAt: '2026-08-01', actresses: [B] }),
    mk('c1', { releasedAt: '2026-07-01', actresses: [C2] }), // い: 20、2 本、最新 07-01
    mk('c2', { releasedAt: '2026-06-01', actresses: [C2] }),
    mk('d1', { releasedAt: '2026-07-01', actresses: [D] }), // あ: 20、2 本、最新 07-01（名前順で「い」の前）
    mk('d2', { releasedAt: '2026-05-01', actresses: [D] }),
    mk('f1', { releasedAt: null, actresses: [F] }), // F: 20、2 本、配信日なし（最後）
    mk('f2', { releasedAt: null, actresses: [F] }),
  ]);
  it('人気度の降順 → 作品数 → 最新の配信日（null は最後）→ 名前', () => {
    assert.deepEqual(rankByPopularity(actressStats(c)).map((s) => s.id), ['a5', 'a2', 'a4', 'a3', 'a6', 'a1']);
  });
  it('rankActresses（ベイズ順）は従来どおり作品 3 本未満を除く', () => {
    assert.deepEqual(rankActresses(actressStats(c)).map((s) => s.id), []);
    assert.equal(rankActresses(actressStats(c), { minWorks: 2 }).length, 4);
  });
});

describe('代表作（best）', () => {
  it('単体作品を優先し、その中でベイズ平均が最大のもの。共演作の方が高くても選ばない', () => {
    const c = buildCatalog([
      mk('co', { releasedAt: '2026-10-03', reviewCount: 100, reviewAvg: 5.0, actresses: [A, B] }),
      mk('s1', { releasedAt: '2026-10-02', reviewCount: 50, reviewAvg: 3.0, actresses: [A] }),
      mk('s2', { releasedAt: '2026-10-01', reviewCount: 50, reviewAvg: 3.5, actresses: [A] }),
    ]);
    assert.equal(actressStats(c).get('a1')!.best?.contentId, 's2');
    assert.equal(actressStats(c).get('a2')!.best?.contentId, 'co'); // B は単体が無いので全作品から
  });
  it('同点は配列の先（新しい方）', () => {
    const c = buildCatalog([
      mk('old', { releasedAt: '2026-01-01', reviewCount: 10, reviewAvg: 4.5, actresses: [A] }),
      mk('new', { releasedAt: '2026-10-01', reviewCount: 10, reviewAvg: 4.5, actresses: [A] }),
      mk('mid', { releasedAt: '2026-05-01', reviewCount: 10, reviewAvg: 4.5, actresses: [A] }),
    ]);
    const s = actressStats(c).get('a1')!;
    assert.equal(s.best?.contentId, 'new');
    const mean = globalMeanAvg(c);
    assert.equal(workBayes(c.byId.get('old')!, mean), workBayes(c.byId.get('new')!, mean));
  });
  it('単体作品が無ければ全作品からベイズ平均が最大のもの。作品が無い人はいないので null にならない', () => {
    const c = buildCatalog([
      mk('x1', { releasedAt: '2026-10-02', reviewCount: 10, reviewAvg: 3.0, actresses: [A, B] }),
      mk('x2', { releasedAt: '2026-10-01', reviewCount: 10, reviewAvg: 4.8, actresses: [A, C] }),
    ]);
    assert.equal(actressStats(c).get('a1')!.best?.contentId, 'x2');
    assert.equal(actressStats(c).get('a1')!.solo, 0);
  });
});

describe('記憶（メモ化）', () => {
  const input = () => [mk('0001', { actresses: [A] }), mk('0002', { actresses: [A, B] })];
  it('同じ catalog なら同じ Map と同じ平均を返す', () => {
    const c = buildCatalog(input());
    assert.equal(actressStats(c), actressStats(c));
    assert.equal(globalMeanAvg(c), globalMeanAvg(c));
  });
  it('別に作った catalog は別に計算する（結果が変われば反映される）', () => {
    const c1 = buildCatalog(input());
    const c2 = buildCatalog([...input(), mk('0003', { actresses: [A], reviewAvg: 1.0, reviewCount: 100 })]);
    assert.notEqual(actressStats(c1), actressStats(c2));
    assert.equal(actressStats(c1).get('a1')!.solo, 1);
    assert.equal(actressStats(c2).get('a1')!.solo, 2);
    assert.ok(globalMeanAvg(c2) < globalMeanAvg(c1));
  });
});
