/**
 * 出演者ごとの集計（作品数・単体作品数・レビュー・直近の配信・共演・シリーズ・人気度・代表作）。
 * ベイズ平均は事前の重みを 20 件分とし、事前平均はカタログ全体のレビュー加重平均を使う。
 * actressStats と globalMeanAvg は出演者ページ（4,000 枚以上）から毎回呼ばれるので、catalog ごとに WeakMap で記憶する
 * （同じ catalog なら同じ Map を返す。buildCatalog を別々に作れば別に計算する）。
 */
import type { Catalog, CatalogWork } from './catalog.ts';

export const PRIOR_WEIGHT = 20;

/** 人気度の加点の対象にする FANZA の人気順の下限（この順位までの作品に加点する） */
export const RANK_BONUS_MAX = 500;

type Ref = { id: string; name: string; count: number };

export type ActressStat = {
  id: string;
  name: string;
  works: number;
  /** 単体作品の数（出演者がこの人 1 人だけの作品。共演作・総集編は含めない） */
  solo: number;
  reviewTotal: number;
  reviewAvg: number | null;
  bayes: number;
  latest: string | null;
  onSale: number;
  /** 人気度（出演者一覧の並び順）。作品ごとの (レビュー件数 + 人気順の加点) / 出演者数 の合計（workPopularity） */
  popularity: number;
  /** 代表作。単体作品のうちベイズ平均が最大の 1 件（同点は配列の先＝新しい方）。単体作品が無ければ全作品から選ぶ */
  best: CatalogWork | null;
  coStars: Ref[];
  series: Ref[];
};

/** 作品の出演者の数（id の重複を除く）。出演者の無い作品は 0 */
export function castCount(w: CatalogWork): number {
  const ids = new Set<string>();
  for (const a of w.actresses) if (a.id) ids.add(a.id);
  return ids.size;
}

/** 単体作品かどうか（出演者が 1 人だけ）。共演作・総集編（出演者 2 人以上）は false */
export function isSolo(w: CatalogWork): boolean {
  return castCount(w) === 1;
}

/** 人気順の加点。FANZA の人気順 1〜500 位の作品に (501 - 順位) / 5 点（1 位で 100 点、500 位で 0.2 点）。それ以外は 0 */
export function rankBonus(rankPosition: number | null): number {
  if (typeof rankPosition !== 'number' || !Number.isFinite(rankPosition) || rankPosition < 1 || rankPosition > RANK_BONUS_MAX) return 0;
  return (RANK_BONUS_MAX + 1 - rankPosition) / 5;
}

/** 作品 1 件が出演者 1 人にもたらす人気度: (レビュー件数 + 人気順の加点) / 出演者数。共演作は人数で割る（出演者数は 1 以上として扱う） */
export function workPopularity(w: CatalogWork): number {
  const k = Math.max(1, castCount(w));
  const reviews = typeof w.reviewCount === 'number' && Number.isFinite(w.reviewCount) && w.reviewCount > 0 ? w.reviewCount : 0;
  return (reviews + rankBonus(w.rankPosition)) / k;
}

const MEAN_CACHE = new WeakMap<Catalog, number>();
const STATS_CACHE = new WeakMap<Catalog, Map<string, ActressStat>>();

/** カタログ全体のレビュー加重平均。レビューが1件も無ければ 0。catalog ごとに記憶する */
export function globalMeanAvg(catalog: Catalog): number {
  const hit = MEAN_CACHE.get(catalog);
  if (hit !== undefined) return hit;
  let sum = 0, n = 0;
  for (const w of catalog.works) {
    if (w.reviewAvg !== null && w.reviewCount > 0) { sum += w.reviewAvg * w.reviewCount; n += w.reviewCount; }
  }
  const mean = n > 0 ? sum / n : 0;
  MEAN_CACHE.set(catalog, mean);
  return mean;
}

/** ベイズ平均。avg が null（レビューなし）のときは事前平均そのもの */
export function bayesAvg(avg: number | null, count: number, meanAvg: number): number {
  if (avg === null || count <= 0) return meanAvg;
  return (avg * count + meanAvg * PRIOR_WEIGHT) / (count + PRIOR_WEIGHT);
}

/** 作品単位のベイズ平均（おすすめ作品の並べ替えに使う） */
export function workBayes(w: CatalogWork, meanAvg: number): number {
  return bayesAvg(w.reviewAvg, w.reviewCount, meanAvg);
}

/** list の作品に付く参照を、件数の多い順に上位 n 件。同数は先に現れた順。exclude は除く */
function countRefs(list: CatalogWork[], pick: (w: CatalogWork) => { id: string; name: string }[], exclude?: string): Ref[] {
  const m = new Map<string, Ref>();
  for (const w of list) {
    const seen = new Set<string>();
    for (const r of pick(w)) {
      if (!r.id || r.id === exclude || seen.has(r.id)) continue;
      seen.add(r.id);
      const hit = m.get(r.id);
      if (hit) hit.count++; else m.set(r.id, { id: r.id, name: r.name, count: 1 });
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

/** 全出演者の集計。catalog ごとに記憶する（同じ catalog なら同じ Map） */
export function actressStats(catalog: Catalog): Map<string, ActressStat> {
  const hit = STATS_CACHE.get(catalog);
  if (hit) return hit;
  const meanAvg = globalMeanAvg(catalog);
  const out = new Map<string, ActressStat>();
  for (const [id, works] of catalog.byActress) {
    let sum = 0, reviewTotal = 0, onSale = 0, solo = 0, popularity = 0;
    let latest: string | null = null;
    // 代表作: 単体作品を優先し、同じ区分の中ではベイズ平均が最大のもの（同点は先に現れた＝新しい方）
    let best: CatalogWork | null = null, bestScore = -Infinity, bestSolo = false;
    for (const w of works) {
      if (w.reviewAvg !== null && w.reviewCount > 0) { sum += w.reviewAvg * w.reviewCount; reviewTotal += w.reviewCount; }
      if (w.derivedLabels.includes('セール中')) onSale++;
      const d = typeof w.releasedAt === 'string' ? w.releasedAt.slice(0, 10) : '';
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && (latest === null || d > latest)) latest = d;
      const single = isSolo(w);
      if (single) solo++;
      popularity += workPopularity(w);
      const score = workBayes(w, meanAvg);
      if (best === null || (single && !bestSolo) || (single === bestSolo && score > bestScore)) {
        best = w; bestScore = score; bestSolo = single;
      }
    }
    const reviewAvg = reviewTotal > 0 ? sum / reviewTotal : null;
    out.set(id, {
      id,
      name: catalog.refNames.actress.get(id) ?? id,
      works: works.length,
      solo,
      reviewTotal,
      reviewAvg,
      bayes: bayesAvg(reviewAvg, reviewTotal, meanAvg),
      latest,
      onSale,
      popularity,
      best,
      coStars: countRefs(works, (w) => w.actresses, id),
      series: countRefs(works, (w) => w.series),
    });
  }
  STATS_CACHE.set(catalog, out);
  return out;
}

/** ベイズ平均の降順。作品数が minWorks 未満は除く。同点は作品数の多い順（出演者ランキング /ranking/actress/） */
export function rankActresses(stats: Map<string, ActressStat>, opts: { minWorks?: number } = {}): ActressStat[] {
  const { minWorks = 3 } = opts;
  return [...stats.values()]
    .filter((s) => s.works >= minWorks)
    .sort((a, b) => b.bayes - a.bayes || b.works - a.works);
}

/** 最新の配信日の新しい順（null は最後） */
function latestDesc(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? 1 : -1;
}

/** 人気度の降順（出演者一覧の並び）。同点は作品数の多い順 → 最新の配信日の新しい順（無い人は後）→ 名前順 */
export function rankByPopularity(stats: Map<string, ActressStat>): ActressStat[] {
  return [...stats.values()].sort(
    (a, b) => b.popularity - a.popularity || b.works - a.works || latestDesc(a.latest, b.latest) || a.name.localeCompare(b.name, 'ja'),
  );
}
