/**
 * 価格履歴（price_history）の純粋な規則。DB に触れるのは db.ts、派生の計算は derive.ts。
 * - 観測日は fetchedAt を日本時間で見た日付（YYYY-MM-DD）
 * - sale_end は「その日に続いているキャンペーンのうち最も早く終わるもの」の終了日（lib/card.ts の saleEnd と同じ考え方）
 * - 行を書くのは「行が無い」「価格・定価・sale_end のどれかが変わった」「最新の行から LIVENESS_DAYS 日以上たった」のどれか
 *   （変化はすべて残し、変わらなくても週 1 回は生存確認を残す。docs/02 5.4）
 * - CSV は cache が消えたときの復元用（列は content_id,seen_on,price_min,list_price,sale_end。NULL は空欄）
 */
import type { Campaign, PriceRow } from './types.ts';

/** 変化が無くても、この日数ごとに生存確認の行を書く */
export const LIVENESS_DAYS = 7;
const DAY = 86_400_000, JST = 9 * 3_600_000;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** ISO 日時（またはタイムゾーンなしの日時）を日本時間の日付（YYYY-MM-DD）にする。読めなければ null */
export function jstDate(iso: string | null | undefined): string | null {
  if (typeof iso !== 'string' || iso.trim() === '') return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : new Date(ms + JST).toISOString().slice(0, 10);
}

/** YYYY-MM-DD の差（a − b、日）。どちらかが日付でなければ NaN */
export function dayDiff(a: string, b: string): number {
  if (!YMD.test(a) || !YMD.test(b)) return NaN;
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY);
}

/**
 * day に続いているキャンペーン（begin ≤ day ≤ end。begin が無ければ開始済みとみなす）のうち、最も早い end の日付。無ければ null。
 * 日付は API の日時（日本時間）の先頭 10 文字で比べる。
 */
export function saleEndOn(campaigns: readonly Campaign[] | null | undefined, day: string): string | null {
  let best: string | null = null;
  for (const c of campaigns ?? []) {
    const end = typeof c?.end === 'string' ? c.end.slice(0, 10) : '';
    const begin = typeof c?.begin === 'string' ? c.begin.slice(0, 10) : '';
    if (!YMD.test(end) || end < day) continue;
    if (begin !== '' && begin > day) continue;
    if (best === null || end < best) best = end;
  }
  return best;
}

/**
 * 観測 next（その作品の今日の値）を書くか。latest はその作品の最新の行（無ければ null）。
 * 同じ日でも値が変わっていれば true（呼び出し側は INSERT OR REPLACE で上書きする）。
 */
export function shouldRecord(latest: PriceRow | null, next: PriceRow): boolean {
  if (latest === null) return true;
  if (latest.priceMin !== next.priceMin || latest.listPrice !== next.listPrice || latest.saleEnd !== next.saleEnd) return true;
  const gap = dayDiff(next.seenOn, latest.seenOn);
  return Number.isFinite(gap) && gap >= LIVENESS_DAYS;
}

// ---- CSV ----

export const CSV_COLUMNS = ['content_id', 'seen_on', 'price_min', 'list_price', 'sale_end'] as const;

/** 1 つの値を CSV の欄にする。null は空欄、区切り・引用符・改行を含む値は引用符で囲む */
function cell(v: string | number | null): string {
  if (v === null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** 行を CSV（見出し行つき、LF 区切り、末尾に改行）にする */
export function toCsv(rows: readonly PriceRow[]): string {
  const lines = [CSV_COLUMNS.join(',')];
  for (const r of rows) lines.push([r.contentId, r.seenOn, r.priceMin, r.listPrice, r.saleEnd].map(cell).join(','));
  return `${lines.join('\n')}\n`;
}

/** CSV の 1 行を欄に分ける（引用符と "" のエスケープに対応） */
function splitLine(line: string): string[] {
  const out: string[] = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

/** 空欄は null、それ以外は 0 以上の整数。違えば例外 */
function intOrNull(s: string, what: string, lineNo: number): number | null {
  if (s === '') return null;
  if (!/^\d+$/.test(s)) throw new SyntaxError(`CSV の ${lineNo} 行目: ${what} が整数ではありません: ${s}`);
  return Number(s);
}

/** toCsv の出力を読む。見出し行が違う・値の形が違う行があれば例外（黙って欠けた履歴を入れない）。空行は飛ばす */
export function parseCsv(text: string): PriceRow[] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const header = (lines.shift() ?? '').trim();
  if (header !== CSV_COLUMNS.join(',')) throw new SyntaxError(`CSV の見出し行が違います（期待: ${CSV_COLUMNS.join(',')}）: ${header}`);
  const rows: PriceRow[] = [];
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    const n = i + 2, f = splitLine(line);
    if (f.length !== CSV_COLUMNS.length) throw new SyntaxError(`CSV の ${n} 行目: 列が ${f.length} 個あります（${CSV_COLUMNS.length} 個のはず）`);
    const [contentId, seenOn, priceMin, listPrice, saleEnd] = f;
    if (contentId === '') throw new SyntaxError(`CSV の ${n} 行目: content_id が空です`);
    if (!YMD.test(seenOn)) throw new SyntaxError(`CSV の ${n} 行目: seen_on が YYYY-MM-DD ではありません: ${seenOn}`);
    if (saleEnd !== '' && !YMD.test(saleEnd)) throw new SyntaxError(`CSV の ${n} 行目: sale_end が YYYY-MM-DD ではありません: ${saleEnd}`);
    rows.push({ contentId, seenOn, priceMin: intOrNull(priceMin, 'price_min', n), listPrice: intOrNull(listPrice, 'list_price', n), saleEnd: saleEnd === '' ? null : saleEnd });
  });
  return rows;
}
