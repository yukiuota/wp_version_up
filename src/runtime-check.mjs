import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { crawlSite, fetchAndScan } from './crawler.mjs';

const TOOL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// エラー収集用 mu-plugin (構造化されたエラー情報を REST で取得するために同梱)
const COLLECTOR_DIR = join(TOOL_ROOT, 'plugin', 'wp-checkup-collector');

const DEFAULT_URLS = ['/', '/?s=test', '/?p=999999'];
const ADMIN_URLS = [
  '/wp-admin/',
  '/wp-admin/themes.php',
  '/wp-admin/plugins.php',
  '/wp-admin/edit.php',
  '/wp-admin/options-general.php',
];
const DEFAULT_MAX_PAGES = 30; // フロント側の巡回ページ数上限 (サイトマップ + リンク探索)

/**
 * WordPress Playground でテーマ/プラグインを実際に起動し、
 * 各 PHP バージョンでフロント + 管理画面を巡回して PHP エラーを検出する。
 * エラー検出は 2 系統:
 *  1. 構造化収集 — 同梱の wp-checkup-collector (mu-plugin) がエラーハンドラで
 *     捕捉した内容を REST で取得 (ファイル・行番号・回数付き。こちらが正)
 *  2. ページ出力スキャン — HTML 中のエラー表示を正規表現で検出 (フォールバック)
 */
export async function runRuntimeCheck({ target, extras, phpVersions, wpVersion, extraUrls, timeoutSec, maxPages }) {
  const results = [];
  const urls = [...DEFAULT_URLS, ...extraUrls];
  const all = [target, ...extras];

  for (const php of phpVersions) {
    console.log(`\n[PHP ${php} / WP ${wpVersion}] Playground を起動中...`);
    const r = await checkOneVersion({
      all,
      php,
      wpVersion,
      urls,
      timeoutSec,
      maxPages: maxPages || DEFAULT_MAX_PAGES,
    });
    const errs = r.issues.filter((i) => i.severity === 'error').length;
    const warns = r.issues.filter((i) => i.severity === 'warning').length;
    console.log(`[PHP ${php}] 結果: エラー ${errs} 件 / 警告 ${warns} 件${r.collectedOk ? '' : ' (構造化収集は利用不可、ページスキャンのみ)'}`);
    results.push(r);
  }
  return results;
}

async function checkOneVersion({ all, php, wpVersion, urls, timeoutSec, maxPages }) {
  const port = await findFreePort();
  const base = `http://127.0.0.1:${port}`;
  const workDir = mkdtempSync(join(tmpdir(), 'wp-checkup-'));
  const blueprintPath = join(workDir, 'blueprint.json');
  // 注意: --blueprint 併用時は CLI の --php/--wp が無視されるため、
  // バージョン指定は blueprint の preferredVersions で行う (CLI フラグは保険で併記)
  writeFileSync(blueprintPath, JSON.stringify(buildBlueprint(all, php, wpVersion), null, 2));

  // 実際に適用された PHP バージョンを検証するためのプローブ
  const probeDir = join(workDir, 'probe');
  mkdirSync(probeDir);
  writeFileSync(join(probeDir, 'ver.php'), '<?php echo "PHP_VERSION=" . PHP_VERSION;');

  const args = [
    '-y',
    '@wp-playground/cli@latest',
    'server',
    `--port=${port}`,
    `--php=${php}`,
    `--blueprint=${blueprintPath}`,
    `--mount=${probeDir}:/wordpress/wp-checkup-probe`,
    `--mount=${COLLECTOR_DIR}:/wordpress/wp-content/mu-plugins/wp-checkup-collector`,
  ];
  if (wpVersion && wpVersion !== 'latest') args.push(`--wp=${wpVersion}`);
  for (const t of all) {
    const vfs = t.type === 'theme' ? `/wordpress/wp-content/themes/${t.name}` : `/wordpress/wp-content/plugins/${t.name}`;
    args.push(`--mount=${t.path}:${vfs}`);
  }

  const proc = spawn('npx', args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let procOutput = '';
  proc.stdout.on('data', (d) => (procOutput += d));
  proc.stderr.on('data', (d) => (procOutput += d));
  const getOutput = () => procOutput;

  const result = {
    php,
    wp: wpVersion,
    actualPhp: null,
    pages: [],
    issues: [],
    collected: null,
    collectedOk: false,
    bootError: null,
  };
  const abort = (path, exitCode) => {
    result.bootError = `Playground プロセスがチェック中に終了しました (exit ${exitCode})\n--- Playground 出力 (末尾) ---\n${procOutput.slice(-2000)}`;
    result.issues.push({
      severity: 'error',
      kind: 'boot',
      url: path,
      message: 'Playground プロセスがチェック中に終了しました',
    });
  };

  try {
    await waitForServer(`${base}/`, timeoutSec * 1000, proc, getOutput);

    // 適用された PHP バージョンの検証
    try {
      const verBody = await (await fetch(`${base}/wp-checkup-probe/ver.php`)).text();
      result.actualPhp = verBody.match(/PHP_VERSION=([\d.]+)/)?.[1] ?? null;
    } catch {
      /* プローブ失敗は致命的ではない */
    }
    if (result.actualPhp && !result.actualPhp.startsWith(php)) {
      result.issues.push({
        severity: 'error',
        kind: 'env',
        url: '-',
        message: `要求した PHP ${php} ではなく PHP ${result.actualPhp} で起動しています。結果は信頼できません。`,
      });
    }

    // --- フロント側クロール (サイトマップ + ページ内リンクの再帰探索) ---
    const { pages, sitemapCount } = await crawlSite({
      base,
      seeds: urls,
      maxPages,
      shouldStop: () => proc.exitCode !== null,
      onPage: (page) => {
        result.pages.push(page);
        result.issues.push(...page.issues);
      },
    });
    result.crawlInfo = { crawled: pages.length, sitemapCount, maxPages };
    if (proc.exitCode !== null) {
      abort('(クロール中)', proc.exitCode);
    }

    // --- 管理画面クロール (ログインして主要ページを巡回) ---
    if (proc.exitCode === null) {
      const cookie = await adminLogin(base);
      if (cookie) {
        for (const path of ADMIN_URLS) {
          if (proc.exitCode !== null) {
            abort(path, proc.exitCode);
            break;
          }
          const { page } = await fetchAndScan(`${base}${path}`, path, { Cookie: cookie });
          page.area = 'admin';
          result.pages.push(page);
          result.issues.push(...page.issues);
        }
      } else {
        result.issues.push({
          severity: 'warning',
          kind: 'http',
          url: '/wp-login.php',
          message: '管理画面へのログインに失敗したため、管理画面のチェックをスキップしました。',
        });
      }
    }

    // --- 構造化エラーの取得 (wp-checkup-collector の REST エンドポイント) ---
    const collected = await fetchCollectedErrors(base);
    if (collected) {
      result.collected = collected;
      result.collectedOk = true;
      // 構造化収集が使える場合はそちらを正とし、ページスキャンの PHP エラーは
      // 表示専用に格下げする (二重カウント防止)
      const nonPhp = result.issues.filter((i) => i.kind !== 'php');
      const phpIssues = collected.map((e) => ({
        severity: e.severity === 'error' ? 'error' : 'warning',
        kind: 'php',
        url: e.urls?.[0] ?? '-',
        message: `${e.type}: ${e.message} (${shortPath(e.file)}:${e.line}, ${e.count}回)`,
      }));
      result.issues = [...nonPhp, ...phpIssues];
    }
  } catch (e) {
    result.bootError = `${e.message}\n--- Playground 出力 (末尾) ---\n${procOutput.slice(-2000)}`;
    result.issues.push({
      severity: 'error',
      kind: 'boot',
      url: '-',
      message: `Playground の起動に失敗: ${e.message}`,
    });
  } finally {
    // 次のインスタンス起動と重ならないよう、確実に終了させてから戻る
    await killAndWait(proc);
    rmSync(workDir, { recursive: true, force: true });
  }
  // HTTP レベルの失敗があった場合は診断用に Playground ログの末尾を添付する
  if (result.issues.some((i) => i.kind === 'http' && i.severity === 'error') && !result.bootError) {
    const snippets = result.pages
      .filter((p) => p.bodySnippet)
      .slice(0, 3)
      .map((p) => `--- ${p.url} (HTTP ${p.status}) 応答本文 ---\n${p.bodySnippet}`)
      .join('\n');
    result.debugLog = `${procOutput.slice(-1500)}\n${snippets}`;
  }
  return result;
}

async function killAndWait(proc, graceMs = 10000) {
  if (proc.exitCode !== null) return;
  const exited = new Promise((r) => proc.once('exit', r));
  try {
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    /* already dead */
  }
  const timeout = new Promise((r) => setTimeout(r, graceMs));
  await Promise.race([exited, timeout]);
  if (proc.exitCode === null) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      /* already dead */
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  }
  // WASM ワーカーのメモリ解放を待つ小休止
  await new Promise((r) => setTimeout(r, 2000));
}

function buildBlueprint(all, php, wpVersion) {
  const steps = [
    {
      step: 'defineWpConfigConsts',
      consts: {
        WP_DEBUG: true,
        // 表示はオフにする: エラー詳細は collector が構造化収集する。
        // 表示オンだと出力が先行して Cookie が設定できず管理画面ログインが
        // 失敗する (headers already sent) ため、本番同様オフで巡回する。
        WP_DEBUG_DISPLAY: false,
        WP_DEBUG_LOG: false,
        // collector の REST エンドポイントを匿名で読めるようにする (Playground 内限定)
        WP_CHECKUP_ALLOW_ANON: true,
      },
    },
    {
      // mu-plugins 直下のファイルしか自動ロードされないため、ローダーを配置する
      step: 'writeFile',
      path: '/wordpress/wp-content/mu-plugins/0-wp-checkup-loader.php',
      data: "<?php require WPMU_PLUGIN_DIR . '/wp-checkup-collector/wp-checkup-collector.php';",
    },
  ];
  for (const t of all) {
    // activateTheme / activatePlugin ステップは、対象コードが Deprecated 等を
    // 出力しただけで「有効化失敗」としてプロセスごと落ちるため使わない。
    // (エラーの出るコードを検査するツールなので出力には寛容である必要がある)
    if (t.type === 'theme') {
      steps.push({
        step: 'runPHP',
        code: `<?php error_reporting(0); require '/wordpress/wp-load.php'; switch_theme('${t.name}');`,
      });
    } else {
      steps.push({
        step: 'runPHP',
        code:
          `<?php error_reporting(0); require '/wordpress/wp-load.php'; ` +
          `require_once ABSPATH . 'wp-admin/includes/plugin.php'; ` +
          `activate_plugin('${t.name}/${t.pluginMainFile}');`,
      });
    }
  }
  return {
    preferredVersions: { php, wp: wpVersion || 'latest' },
    landingPage: '/',
    steps,
  };
}

/** Playground の既定管理者 (admin/password) でログインし Cookie ヘッダー文字列を返す */
async function adminLogin(base) {
  const testCookie = 'wordpress_test_cookie=WP%20Cookie%20check';
  try {
    const res = await fetch(`${base}/wp-login.php`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: testCookie },
      body: new URLSearchParams({
        log: 'admin',
        pwd: 'password',
        'wp-submit': 'Log In',
        redirect_to: `${base}/wp-admin/`,
        testcookie: '1',
      }).toString(),
      signal: AbortSignal.timeout(60000),
    });
    const setCookies = res.headers.getSetCookie?.() ?? [];
    if (!setCookies.some((c) => c.startsWith('wordpress_logged_in'))) return null;
    return [testCookie, ...setCookies.map((c) => c.split(';')[0])].join('; ');
  } catch {
    return null;
  }
}

/** collector の REST からエラー一覧を取得する。取得できなければ null */
async function fetchCollectedErrors(base) {
  try {
    const res = await fetch(`${base}/?rest_route=/wp-checkup/v1/errors`, {
      signal: AbortSignal.timeout(30000),
    });
    if (res.status !== 200) return null;
    // WP_DEBUG_DISPLAY 有効時は JSON の前に Deprecated 等の表示が混ざることが
    // あるため、本文中から JSON 配列部分を探して取り出す
    const body = await res.text();
    const data = extractJsonArray(body);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** テキスト中から末尾の JSON 配列を取り出す (前方にゴミ出力があっても許容) */
function extractJsonArray(text) {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    /* 前方にエラー表示等が混ざっているケースへフォールバック */
  }
  for (let i = trimmed.indexOf('['); i !== -1; i = trimmed.indexOf('[', i + 1)) {
    try {
      return JSON.parse(trimmed.slice(i));
    } catch {
      /* 次の '[' から再試行 */
    }
  }
  return null;
}

function shortPath(file) {
  return String(file ?? '').replace(/^\/wordpress\//, '');
}

async function waitForServer(url, timeoutMs, proc, getOutput) {
  const start = Date.now();
  let readySeen = false;
  while (Date.now() - start < timeoutMs) {
    if (proc.exitCode !== null) {
      throw new Error(`Playground プロセスが終了しました (exit ${proc.exitCode})`);
    }
    // Blueprint 実行中でも HTTP 応答は返るため、HTTP だけで判定すると
    // ステップ完了前にクロールを始めてしまう。まず stdout の Ready! を待つ。
    if (!readySeen) {
      readySeen = /Ready!/.test(getOutput());
      if (!readySeen) {
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
    }
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      // 起動直後のプロキシは 502/503 を返すことがあるため「準備中」として扱う
      if (res.status > 0 && res.status !== 502 && res.status !== 503) return;
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`起動待ちがタイムアウトしました (${timeoutMs / 1000}s)`);
}

function findFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
    srv.on('error', reject);
  });
}
