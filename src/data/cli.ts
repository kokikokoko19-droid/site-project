/**
 * データ層の CLI。使い方: node --experimental-strip-types src/data/cli.ts <command> [--flags]
 *   ingest  FANZA API から取り込む。直近の取り込み（--recent-days N、既定 7）に続けて、--follow（config/follow.json の指定軸の全作品。--follow-config で変更）、
 *           --refresh（取り込み済みの再取得。--refresh-limit N 件、既定 1500。公開対象（--publish-config / --follow-config で判定）を上限の 2/3 まで優先し、どちらも fetchedAt の古い順）、
 *           --ranked-pages N（人気順の上位 N ページ）、--actress-profiles（works の出演者のうちプロフィール未取得の人。1回の上限は --actress-profiles-max N、既定 1500）、
 *           --actress-profiles-all（出演者全員を取り直す。上限は指定時のみ）を行う。--synthetic N なら API を使わず合成データ N 件だけを入れる
 *   derive  ラベル・似た作品・ランキング・今日の候補を再計算する（公開対象だけ。--publish-config で掲載方針、既定 config/publish.json）
 *   export  探索UI・ページ生成用の JSON を出力する（公開対象だけ。derive と同じ掲載方針と --follow-config を使う）
 *   all     ingest（上と同じフラグ）→ derive → export
 *   prices  価格履歴の CSV。export [--out PATH]（既定 data/price-history.csv）で書き出し、import PATH で取り込む（INSERT OR IGNORE。cache が消えたときの復元用）
 * 環境変数: FANZA_API_ID, FANZA_AFFILIATE_ID, DB_PATH（既定 data/catalog.sqlite）, EXPORT_DIR（既定 data/export）
 * 終了コード: 0 成功、1 実行中のエラー、2 使い方・設定の誤り（API ID 未設定を含む）。API ID や URL のクエリは出力しない。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createClient } from './api.ts';
import { openDb } from './db.ts';
import type { Db } from './db.ts';
import { runDerive } from './derive.ts';
import { exportAll } from './export.ts';
import { ingestActressProfiles, ingestSyntheticActressProfiles } from './ingest-actress.ts';
import { ingestFollowed, loadFollowConfig } from './ingest-follow.ts';
import { DEFAULT_REFRESH_LIMIT, ingestRanked, ingestRecent, ingestSynthetic, refreshExisting } from './ingest.ts';
import { loadPublishPolicy } from './policy.ts';
import type { PublishContext } from './policy.ts';
import { parseCsv, toCsv } from './price-history.ts';

const DEFAULT_PRICES_OUT = 'data/price-history.csv';
const USAGE = `使い方: node --experimental-strip-types src/data/cli.ts <command> [--flags]
  ingest  [--recent-days N] [--follow [--follow-config PATH]] [--refresh [--refresh-limit N]] [--ranked-pages N]
          [--actress-profiles | --actress-profiles-all] [--actress-profiles-max N] [--synthetic N] [--publish-config PATH]
  derive  [--publish-config PATH] [--follow-config PATH]
  export  [--publish-config PATH] [--follow-config PATH]
  all     （ingest と同じフラグ。ingest → derive → export）
  prices export [--out PATH]   価格履歴を CSV に書き出す（既定 ${DEFAULT_PRICES_OUT}）
  prices import PATH           CSV の価格履歴を取り込む（既にある日の行は変えない）
  derive・export と ingest の --refresh は、掲載方針（既定 config/publish.json）と指定軸（既定 config/follow.json）で公開対象を判定する
環境変数: FANZA_API_ID, FANZA_AFFILIATE_ID, DB_PATH（既定 data/catalog.sqlite）, EXPORT_DIR（既定 data/export）`;

/** 使い方・設定の誤り（終了コード 2） */
class UsageError extends Error {}

type Flags = {
  follow: boolean; followConfig: string; recentDays: number; refresh: boolean; refreshLimit: number; rankedPages: number | null;
  /** 'missing' は未取得の人だけ、'all' は全員、null は取り込まない */
  actressProfiles: 'missing' | 'all' | null;
  /** 1回に問い合わせる出演者の上限（null は無制限） */
  actressProfilesMax: number | null;
  synthetic: number | null;
  publishConfig: string;
  /** prices export の出力先 */
  out: string;
};

/** フラグの整数を読む（未指定なら fallback） */
function toInt(name: string, v: string | undefined, fallback: number | null, min: number): number | null {
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v) || Number(v) < min) throw new UsageError(`--${name} には ${min} 以上の整数を指定してください: ${v}`);
  return Number(v);
}

/** 解析した引数。prices だけが副コマンド（sub）とパス（path）の位置引数を取る */
type Parsed = { command: string | undefined; sub: string | undefined; path: string | undefined; flags: Flags; help: boolean };

function parseCli(argv: string[]): Parsed {
  try {
    const { values, positionals } = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        'recent-days': { type: 'string' }, refresh: { type: 'boolean' }, 'refresh-limit': { type: 'string' }, follow: { type: 'boolean' }, 'follow-config': { type: 'string' }, 'ranked-pages': { type: 'string' },
        'actress-profiles': { type: 'boolean' }, 'actress-profiles-all': { type: 'boolean' }, 'actress-profiles-max': { type: 'string' },
        'publish-config': { type: 'string' }, synthetic: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
      },
    });
    const [command, sub, path] = positionals;
    const allowed = command === 'prices' ? (sub === 'import' ? 3 : 2) : 1; // prices だけが副コマンド（と import のパス）を取る
    if (positionals.length > allowed) throw new UsageError(`余分な引数があります: ${positionals.slice(allowed).join(' ')}`);

    const flags: Flags = {
      follow: values.follow === true, followConfig: values['follow-config'] ?? 'config/follow.json',
      recentDays: toInt('recent-days', values['recent-days'], 7, 0) as number, refresh: values.refresh === true,
      refreshLimit: toInt('refresh-limit', values['refresh-limit'], DEFAULT_REFRESH_LIMIT, 1) as number,
      actressProfiles: values['actress-profiles-all'] === true ? 'all' : values['actress-profiles'] === true ? 'missing' : null,
      // 未取得分だけのときは既定 1500 人（1 秒 1 回の呼び出しで約 25 分）。全員のときは指定時だけ上限を付ける
      actressProfilesMax: toInt('actress-profiles-max', values['actress-profiles-max'], values['actress-profiles-all'] === true ? null : 1500, 1),
      rankedPages: toInt('ranked-pages', values['ranked-pages'], null, 1), synthetic: toInt('synthetic', values.synthetic, null, 1),
      publishConfig: values['publish-config'] ?? 'config/publish.json',
      out: values.out ?? DEFAULT_PRICES_OUT,
    };
    return { command, sub, path, flags, help: values.help === true };
  } catch (e) {
    throw e instanceof UsageError ? e : new UsageError((e as Error).message);
  }
}

/** 文に API ID・アフィリエイト ID の値や URL のクエリが混ざっていても出さない */
function redact(text: string): string {
  let out = text;
  for (const secret of [process.env.FANZA_API_ID, process.env.FANZA_AFFILIATE_ID]) if (secret) out = out.split(secret).join('***');
  return out.replace(/\b(api_id|affiliate_id)=[^&\s"')]*/gi, '$1=***').replace(/(https?:\/\/[^\s?"')]+)\?[^\s"')]*/g, '$1?…');
}

const log = (line: string): void => console.log(redact(line));

/** 取り込み結果のうち、数値・真偽値の項目だけを「名前=値」で並べる */
const summary = (r: unknown): string =>
  Object.entries((r ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'number' || typeof v === 'boolean').map(([k, v]) => `${k}=${v}`).join(' ');

async function runIngest(db: Db, f: Flags): Promise<void> {
  const onProgress = (p: { message: string }): void => log(`  ${p.message}`);
  if (f.synthetic !== null) {
    log(`[ingest] 合成データ ${f.synthetic} 件を取り込みます`);
    log(`[ingest] 完了: ${summary(await ingestSynthetic(db, { count: f.synthetic, onProgress }))}`);
    if (f.actressProfiles !== null) { // 合成の works に出てくる出演者全員分を合成する
      log('[ingest] 出演者プロフィール（合成）を取り込みます');
      log(`[ingest] 完了: ${summary(await ingestSyntheticActressProfiles(db, { onProgress }))}`);
    }
    return;
  }
  const client = createClient({ apiId: process.env.FANZA_API_ID as string, affiliateId: process.env.FANZA_AFFILIATE_ID as string });
  log(`[ingest] 直近 ${f.recentDays} 日分を取り込みます`);
  log(`[ingest] 完了: ${summary(await ingestRecent(client, db, { days: f.recentDays, onProgress }))}`);
  if (f.follow) { // 順序は recent → follow → refresh → ranked
    log(`[ingest] 指定軸（${f.followConfig}）の全作品を取り込みます`);
    log(`[ingest] 完了: ${summary(await ingestFollowed(client, db, { follow: loadFollowConfig(f.followConfig), onProgress }))}`);
  }
  if (f.refresh) {
    // 公開対象（derive・export と同じ掲載方針と指定軸）を上限の 2/3 まで先に回し、残りをそれ以外に使う（どちらも取得日時の古い順）
    const publish: PublishContext = { now: new Date(), policy: loadPublishPolicy(f.publishConfig), follow: loadFollowConfig(f.followConfig) };
    log(`[ingest] 取り込み済みの作品を最大 ${f.refreshLimit} 件再取得します（公開対象を上限の 2/3 まで優先、残りはその他。いずれも取得日時の古い順）`);
    log(`[ingest] 完了: ${summary(await refreshExisting(client, db, { limit: f.refreshLimit, publish, onProgress }))}`);
  }
  if (f.rankedPages !== null) { // 順位は最後に付ける（後の upsert で消さないため）
    log(`[ingest] 人気順の上位 ${f.rankedPages} ページを取り込みます`);
    log(`[ingest] 完了: ${summary(await ingestRanked(client, db, { pages: f.rankedPages, onProgress }))}`);
  }
  if (f.actressProfiles !== null) { // 出演者は作品の取り込みが済んでから
    const onlyMissing = f.actressProfiles === 'missing';
    const cap = f.actressProfilesMax === null ? '無制限' : `${f.actressProfilesMax} 人`;
    log(`[ingest] 出演者プロフィールを取り込みます（${onlyMissing ? '未取得の人だけ' : '全員'}、1回の上限 ${cap}）`);
    log(`[ingest] 完了: ${summary(await ingestActressProfiles(client, db, { onlyMissing, max: f.actressProfilesMax, onProgress }))}`);
  }
}

/** 価格履歴の CSV（cache が消えたときの復元用。docs/07 12 章） */
function runPrices(db: Db, sub: string | undefined, path: string | undefined, f: Flags): void {
  if (sub === 'export') {
    const rows = db.listPriceHistory();
    mkdirSync(dirname(f.out), { recursive: true });
    writeFileSync(f.out, toCsv(rows));
    log(`[prices] 価格履歴 ${rows.length} 行を ${f.out} に書き出しました`);
  } else if (sub === 'import') {
    if (path === undefined) throw new UsageError('prices import には CSV のパスを指定してください');
    let text: string;
    try { text = readFileSync(path, 'utf8'); } catch (e) { throw new UsageError(`${path} を読めません: ${(e as Error).message}`); }
    const rows = parseCsv(text);
    const added = db.importPriceHistory(rows);
    log(`[prices] ${path} の ${rows.length} 行のうち ${added} 行を追加しました（既にある日の行は変えていません）`);
  } else {
    throw new UsageError(`prices の操作は export か import です: ${sub ?? '（なし）'}`);
  }
}

/** 終了コードを返す（0 成功、1 実行中のエラー、2 使い方・設定の誤り） */
export async function main(argv: string[]): Promise<number> {
  try {
    const { command, sub, path, flags, help } = parseCli(argv);
    if (help) { console.log(USAGE); return 0; }
    if (command === undefined || !['ingest', 'derive', 'export', 'all', 'prices'].includes(command)) {
      throw new UsageError(command === undefined ? 'コマンドを指定してください' : `不明なコマンドです: ${command}`);
    }
    const ingesting = command === 'ingest' || command === 'all';
    const missing = ['FANZA_API_ID', 'FANZA_AFFILIATE_ID'].filter((k) => !process.env[k]);
    if (ingesting && flags.synthetic === null && missing.length > 0) {
      throw new UsageError(`${missing.join(' と ')} が設定されていません。環境変数で指定してください（.env を使う場合は node に --env-file=.env を付けます）。API を使わずに試すなら --synthetic N を指定してください`);
    }
    const dbPath = process.env.DB_PATH || 'data/catalog.sqlite', outDir = process.env.EXPORT_DIR || 'data/export';
    const db = openDb(dbPath);
    try {
      log(`[db] ${dbPath}`);
      if (command === 'prices') { runPrices(db, sub, path, flags); return 0; }
      if (ingesting) await runIngest(db, flags);

      // 掲載方針は derive と export で同じものを使う（now も1回だけ決める）
      const publish: PublishContext | undefined = command === 'ingest' ? undefined
        : { now: new Date(), policy: loadPublishPolicy(flags.publishConfig), follow: loadFollowConfig(flags.followConfig) };
      if (publish) {
        const p = publish.policy;
        log(`[publish] 直近 ${p.recentMonths} か月は全件、それ以前はレビュー ${p.minReviews} 件以上${p.includeRanked ? '＋人気順の上位' : ''}${p.includeFollowed ? '＋指定軸' : ''}`);
      }
      if (command === 'derive' || command === 'all') {
        const r = runDerive(db, { now: publish?.now, publish });
        log(`[derive] 作品 ${r.works} 件を処理: ラベル付き ${r.labeled} 件、似た作品あり ${r.similar} 件`);
      }
      if (command === 'export' || command === 'all') {
        const r = exportAll(db, outDir, { now: publish?.now, publish });
        log(`[export] 作品 ${r.works} 件を ${r.chunks} 個のチャンクに分けて ${outDir} に出力しました`);
      }
    } finally {
      db.close();
    }
    return 0;
  } catch (e) {
    console.error(`エラー: ${redact(e instanceof Error ? e.message : String(e))}`);
    if (e instanceof UsageError) console.error('使い方は --help で確認できます');
    return e instanceof UsageError ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
