/**
 * 出演者一覧（/actress/ と /actress/row/{slug}/）の並びと五十音の行分け。
 * 並びは人気順（actress-stats.ts の rankByPopularity）。順位は全体の通し番号で、行ページでも同じ番号を出す。
 * 行は出演者プロフィールのふりがな（無ければ名前）の先頭で決め、かなで始まらないものは「英数ほか」に入れる（従来の一覧と同じ）。
 * 名前の無い出演者（参照名が空）は一覧に出さない。
 */
import type { Catalog } from './catalog.ts';
import type { ActressStat } from './actress-stats.ts';
import { actressStats, rankByPopularity } from './actress-stats.ts';
import { KANA_ROWS, kanaRow } from './format.ts';

export type RowSlug = 'a' | 'ka' | 'sa' | 'ta' | 'na' | 'ha' | 'ma' | 'ya' | 'ra' | 'wa' | 'other';
/** 行の定義。slug は URL（/actress/row/{slug}/）、key は kanaRow の値（英数ほかは OTHER_ROW）、label は表示名 */
export type RowDef = { slug: RowSlug; key: string; label: string };

/** 1 ページに並べる人数 */
export const INDEX_PER_PAGE = 120;

export const OTHER_ROW = '英数ほか';
const KANA_SLUGS: readonly RowSlug[] = ['a', 'ka', 'sa', 'ta', 'na', 'ha', 'ma', 'ya', 'ra', 'wa'];

/** 行の一覧（タブと URL の順。あ〜わ行のあとに英数ほか） */
export const ROWS: readonly RowDef[] = [
  ...KANA_ROWS.map((key, i) => ({ slug: KANA_SLUGS[i] as RowSlug, key, label: `${key}行` })),
  { slug: 'other', key: OTHER_ROW, label: OTHER_ROW },
];

/** slug から行の定義を引く。無い slug は undefined */
export function rowDef(slug: string): RowDef | undefined {
  return ROWS.find((r) => r.slug === slug);
}

export type IndexEntry = { rank: number; stat: ActressStat; row: RowSlug };

/** 出演者の行（slug）。読みはプロフィールのふりがな、無ければ名前。かなで始まらなければ other */
export function rowOf(catalog: Catalog, stat: Pick<ActressStat, 'id' | 'name'>): RowSlug {
  const reading = catalog.actressProfiles.get(stat.id)?.ruby ?? stat.name;
  const key = kanaRow(reading) ?? kanaRow(stat.name) ?? OTHER_ROW;
  return ROWS.find((r) => r.key === key)?.slug ?? 'other';
}

const INDEX_CACHE = new WeakMap<Catalog, IndexEntry[]>();

/** 名前のある出演者を人気順に並べ、通し順位と行を付ける。catalog ごとに記憶する */
export function actressIndex(catalog: Catalog): IndexEntry[] {
  const hit = INDEX_CACHE.get(catalog);
  if (hit) return hit;
  const out = rankByPopularity(actressStats(catalog))
    .filter((s) => s.name.trim() !== '')
    .map((stat, i) => ({ rank: i + 1, stat, row: rowOf(catalog, stat) }));
  INDEX_CACHE.set(catalog, out);
  return out;
}

/** 行ごとの出演者（人気順のまま、通し順位つき） */
export function rowEntries(catalog: Catalog, slug: RowSlug): IndexEntry[] {
  return actressIndex(catalog).filter((e) => e.row === slug);
}
