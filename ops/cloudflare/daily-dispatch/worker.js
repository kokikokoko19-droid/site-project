/**
 * AVめぐりの日次更新（GitHub Actions の daily.yml）を、毎日決まった時刻に起動する Cloudflare Worker。
 *
 * 目的: GitHub の schedule は混雑で 2〜21 時間遅れることがあり、2026-12-03 は 1 日分が抜けた。Cloudflare の Cron Trigger（27 16 * * * = UTC 16:27 =
 * 日本時間 01:27）は時刻どおりに動くので、ここから GitHub の workflow_dispatch を叩く。これを正とし、GitHub 側の schedule は保険として残す
 * （同じ日に既に走っていれば daily.yml の gate ジョブが飛ばす）。手順と確認方法は docs/07_運用手順.md の 3.9 節。
 *
 * 設定: Worker の Secret `GITHUB_TOKEN`（GitHub の Fine-grained personal access token。Repository access は site-project だけ、
 * Permissions は Actions: Read and write）。値は env からだけ読み、このファイルにも文書にもログにも書かない。
 * 宛先のリポジトリは下の定数で決める（別のリポジトリに流用するときはここだけ変える）。
 */
const OWNER = 'kokikokoko19-droid'; // GitHub のリポジトリの所有者（ユーザー名）
const REPO = 'site-project'; // リポジトリ名
const WORKFLOW = 'daily.yml'; // 起動するワークフローのファイル名（.github/workflows/ 直下）
const REF = 'main'; // workflow_dispatch を掛けるブランチ（workflow_dispatch は既定ブランチの定義で動く）

export default {
  /** Cron Trigger から呼ばれる。GitHub に workflow_dispatch を送り、結果はログ（Worker の Logs / Real-time logs）に残す */
  async scheduled(event, env, ctx) {
    if (!env.GITHUB_TOKEN) {
      console.error('GITHUB_TOKEN が設定されていません（Worker の Settings → Variables and Secrets に Secret として登録してください）');
      return;
    }
    const url = `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'avmeguri-daily-dispatch',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref: REF }),
      });
    } catch (e) {
      console.error(`GitHub への接続に失敗しました: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (res.status !== 204) {
      // 401 はトークンの失効・権限不足、404 はリポジトリ名やワークフロー名の誤り（または権限不足）、422 は ref の誤り。本文には token は入らない
      const body = await res.text().catch(() => '');
      console.error(`workflow_dispatch に失敗しました: HTTP ${res.status}（${WORKFLOW}, ref=${REF}）${body ? ` ${body.slice(0, 200)}` : ''}`);
      return;
    }
    console.log(`workflow_dispatch を送りました（${OWNER}/${REPO} ${WORKFLOW}, ref=${REF}, cron=${event.cron}）`);
  },

  /** HTTP で開かれても何もしない（公開の URL から起動させない） */
  async fetch() {
    return new Response('このエンドポイントは定期実行専用です', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  },
};
