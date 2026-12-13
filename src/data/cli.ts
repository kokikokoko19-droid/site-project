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
 * ingest は段階（直近 → 指定軸 → 再取得 → 人気順 → 出演者プロフィール）ごとに区切り、API のエラーで 1 つの段階が失敗しても次へ進む。
 * 1 つでも成功すれば 0（失敗した段階は `::warning` で GitHub Actions の要約に出す）、全段階が失敗したら 1（runIngest）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createClient } from './api.ts';
import type { Client } from './api.ts';
import { openDb } from './db.ts';
import type { Db } from './db.ts';
import { runDerive } from './derive.ts';
import { exportAll } from './export.ts';
import { ingestActressProfiles, ingestSyntheticActressProfiles } from './ingest-actress.ts';
import { ingestFollowed, loadFollowConfig } from './ingest-follow.ts';
import { DEFAULT_REFRESH_LIMIT, ingestRanked, ingestRecent, ingestSynthetic, reasonOf, refreshExisting } from './ingest.ts';
import { formatPublishReport, loadPublishPolicy, publishFilter, publishReport, recentSince } from './policy.ts';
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

export type Flags = {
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

/** 取り込みの 1 段階の結果のうち、失敗の件数と打ち切りの有無（refreshExisting・ingestRanked・ingestActressProfiles が返す。無い段階は例外で失敗を知らせる） */
type StageResult = { failed?: number; aborted?: boolean };

/** runIngest の依存の差し替え（テスト用）。client を渡すと環境変数から API クライアントを作らない */
export type IngestDeps = { client?: Client };

/**
 * 取り込み。終了コード（0 か 1）を返す。
 * 直近 → 指定軸 → 再取得 → 人気順 → 出演者プロフィールの順に行い、各段階を try/catch で区切る。API のエラーで 1 つの段階が失敗しても
 * `エラー: …` を出して次の段階へ進み、1 つでも成功すれば 0 を返す（失敗・一部失敗した段階は `::warning` で GitHub Actions の要約に出す。
 * 2026-12-03 の定期実行で再取得の途中の status 500 が run 全体を止めたため。docs/00 2026-12-05）。
 * 段階が例外を投げなくても、API から 1 件も取得できなかったとき（全件失敗・最初のページで失敗）は失敗に数える。全段階が失敗したら 1。
 * last_ingest_at は成功した段階が自分で更新する（ここでは触らない）。合成データは API を使わないので段階の区切りはなく、例外はそのまま投げる。
 */
export async function runIngest(db: Db, f: Flags, deps: IngestDeps = {}): Promise<number> {
  const onProgress = (p: { message: string }): void => log(`  ${p.message}`);
  if (f.synthetic !== null) {
    log(`[ingest] 合成データ ${f.synthetic} 件を取り込みます`);
    log(`[ingest] 完了: ${summary(await ingestSynthetic(db, { count: f.synthetic, onProgress }))}`);
    if (f.actressProfiles !== null) { // 合成の works に出てくる出演者全員分を合成する
      log('[ingest] 出演者プロフィール（合成）を取り込みます');
      log(`[ingest] 完了: ${summary(await ingestSyntheticActressProfiles(db, { onProgress }))}`);
    }
    return 0;
  }
  const client = deps.client ?? createClient({ apiId: process.env.FANZA_API_ID as string, affiliateId: process.env.FANZA_AFFILIATE_ID as string });
  const failures: string[] = []; // 失敗した段階（`::warning` の文）
  const partials: string[] = []; // 成功したが一部が失敗した段階
  let succeeded = 0;
  const fail = (name: string, reason: string): void => {
    console.error(redact(`エラー: ${name}に失敗しました（次の段階へ進みます）: ${reason}`));
    failures.push(`${name}: ${reason}`);
  };
  /** 1 段階を実行する。例外と allFailed（API から 1 件も取得できなかった）は失敗、failed > 0 の一部失敗は成功に数えつつ警告を残す */
  async function stage<T extends StageResult>(name: string, run: () => Promise<T>, allFailed: (r: T) => boolean = () => false): Promise<void> {
    let r: T;
    try {
      r = await run();
    } catch (e) {
      fail(name, reasonOf(e));
      return;
    }
    if (allFailed(r)) {
      fail(name, `API から 1 件も取得できませんでした（${summary(r)}）`);
      return;
    }
    log(`[ingest] 完了: ${summary(r)}`);
    succeeded += 1;
    if ((r.failed ?? 0) > 0 || r.aborted === true) partials.push(`${name}: 一部が失敗しました（${summary(r)}）`);
  }

  log(`[ingest] 直近 ${f.recentDays} 日分を取り込みます`);
  await stage('直近の取り込み', () => ingestRecent(client, db, { days: f.recentDays, onProgress }));
  if (f.follow) { // 順序は recent → follow → refresh → ranked
    log(`[ingest] 指定軸（${f.followConfig}）の全作品を取り込みます`);
    const follow = loadFollowConfig(f.followConfig); // 設定の誤りは API のエラーではないので、段階の外で投げる（従来どおり run を止める）
    await stage('指定軸の取り込み', () => ingestFollowed(client, db, { follow, onProgress }));
  }
  if (f.refresh) {
    // 公開対象（derive・export と同じ掲載方針と指定軸）を上限の 2/3 まで先に回し、残りをそれ以外に使う（どちらも取得日時の古い順）
    const publish: PublishContext = { now: new Date(), policy: loadPublishPolicy(f.publishConfig), follow: loadFollowConfig(f.followConfig) };
    log(`[ingest] 取り込み済みの作品を最大 ${f.refreshLimit} 件再取得します（公開対象を上限の 2/3 まで優先、残りはその他。いずれも取得日時の古い順）`);
    await stage('再取得', () => refreshExisting(client, db, { limit: f.refreshLimit, publish, onProgress }), (r) => r.checked > 0 && r.failed === r.checked);
  }
  const pages = f.rankedPages;
  if (pages !== null) { // 順位は最後に付ける（後の upsert で消さないため）
    log(`[ingest] 人気順の上位 ${pages} ページを取り込みます`);
    await stage('人気順の取り込み', () => ingestRanked(client, db, { pages, onProgress }), (r) => r.ranked === 0 && r.failed > 0);
  }
  if (f.actressProfiles !== null) { // 出演者は作品の取り込みが済んでから
    const onlyMissing = f.actressProfiles === 'missing';
    const cap = f.actressProfilesMax === null ? '無制限' : `${f.actressProfilesMax} 人`;
    log(`[ingest] 出演者プロフィールを取り込みます（${onlyMissing ? '未取得の人だけ' : '全員'}、1回の上限 ${cap}）`);
    await stage('出演者プロフィールの取り込み', () => ingestActressProfiles(client, db, { onlyMissing, max: f.actressProfilesMax, onProgress }), (r) => r.requested > 0 && r.failed === r.requested);
  }
  if (succeeded === 0) {
    console.error(`エラー: 取り込みの全段階が失敗しました（${failures.length} 段階）`);
    return 1;
  }
  // 終了コードは 0 なので、失敗・一部失敗した段階は GitHub Actions の注釈（要約の Annotations）に出して気づけるようにする
  for (const line of [...failures, ...partials]) log(`::warning title=取り込みの一部が失敗::${line}`);
  return 0;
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
      if (ingesting) {
        const code = await runIngest(db, flags);
        if (code !== 0) return code; // 全段階が失敗。derive・export には進まない
      }

      // 掲載方針は derive と export で同じものを使う（now も1回だけ決める）。運営者の文のある作品は「残る条件」に使う（data/copy.json。無ければ空）
      const publish: PublishContext | undefined = command === 'ingest' ? undefined
        : { now: new Date(), policy: loadPublishPolicy(flags.publishConfig), follow: loadFollowConfig(flags.followConfig), copyIds: loadCopyIds() };
      if (publish) {
        const p = publish.policy;
        const keep = p.keepMinReviews === null ? '' : `。一度公開した作品はレビュー ${p.keepMinReviews} 件以上か運営者の文があれば残す`;
        log(`[publish] 直近 ${p.recentMonths} か月は全件、それ以前はレビュー ${p.minReviews} 件以上${p.includeRanked ? '＋人気順の上位' : ''}${p.includeFollowed ? '＋指定軸' : ''}${keep}`);
        log(`[publish] ${formatPublishReport(publishReport(db.listWorks({ status: 'active' }), publish), p)}`);
      }
      if (command === 'derive' || command === 'all') {
        const r = runDerive(db, { now: publish?.now, publish });
        log(`[derive] 作品 ${r.works} 件を処理: ラベル付き ${r.labeled} 件、似た作品あり ${r.similar} 件`);
      }
      if (command === 'export' || command === 'all') {
        const r = exportAll(db, outDir, { now: publish?.now, publish });
        log(`[export] 作品 ${r.works} 件を ${r.chunks} 個のチャンクに分けて ${outDir} に出力しました`);
        // 今回公開対象になった作品に、初めて公開した日を記録する（残る条件の判定に使う。既に日付のある作品は変えない）
        if (publish) {
          const ids = db.listWorks({ status: 'active' }).filter(publishFilter(publish)).map((w) => w.contentId);
          const n = db.markPublished(ids, recentSince(publish.now, 0));
          log(`[publish] 初めて公開対象になった作品 ${n} 件に公開日を記録しました`);
        }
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

/**
 * data/copy.json（運営者の文。scripts/fetch-copy.mjs が書く）から作品の content_id だけを集める。
 * 掲載方針の「残る条件」に使う。無い・読めないときは空（本文は読まない）。場所は環境変数 DATA_DIR（既定 data）の下
 */
export function loadCopyIds(path = join(process.env.DATA_DIR || 'data', 'copy.json')): Set<string> {
  const out = new Set<string>();
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { items?: unknown };
    if (Array.isArray(raw.items)) {
      for (const it of raw.items as { kind?: unknown; id?: unknown }[]) if (it && it.kind === 'work' && typeof it.id === 'string') out.add(it.id);
    }
  } catch (e) {
    console.warn(`[publish] ${path} を読めませんでした（${(e as Error).message}）。運営者の文なしで判定します`);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
