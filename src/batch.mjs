import { readdirSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { detectTargetType } from './detect.mjs';
import { runStaticCheck } from './static-check.mjs';
import { runRuntimeCheck } from './runtime-check.mjs';
import { buildBatchMarkdownReport, printBatchSummary } from './report.mjs';

/**
 * バッチモード: targets/ 配下のテーマ・プラグインを一括チェックする。
 *
 * - 静的解析: 各ディレクトリを個別に解析
 * - 実動作: テーマごとに「そのテーマ + 全プラグイン」を 1 サイトとして起動
 *   (テーマが無い場合はプラグインのみをデフォルトテーマでチェック)
 *
 * @param {string} toolRoot ツールのルートディレクトリ
 * @param {object} opts CLI オプション (明示指定分は config より優先)
 * @param {Set<string>} explicit CLI で明示指定されたオプション名
 */
export async function runBatch(toolRoot, opts, explicit) {
  const targetsDir = join(toolRoot, 'targets');
  const config = loadConfig(join(toolRoot, 'wp-checkup.config.json'));

  const phpVersions = (explicit.has('php') ? opts.php.split(',') : config.php)
    .map((v) => String(v).trim())
    .filter(Boolean);
  const wpVersion = explicit.has('wp') ? opts.wp : config.wp;
  const extraUrls = explicit.has('url') && opts.url.length > 0 ? opts.url : config.urls;
  const timeoutSec = explicit.has('timeout') ? Number(opts.timeout) : config.timeout;
  const skipStatic = opts['skip-static'] || (!explicit.has('skip-static') && config.skipStatic);
  const skipRuntime = opts['skip-runtime'] || (!explicit.has('skip-runtime') && config.skipRuntime);

  // targets/ をスキャンしてテーマ/プラグインを検出
  if (!existsSync(targetsDir)) mkdirSync(targetsDir, { recursive: true });
  const entries = readdirSync(targetsDir).filter((d) => {
    if (d.startsWith('.')) return false;
    return statSync(join(targetsDir, d)).isDirectory();
  });
  if (entries.length === 0) {
    console.error(`targets/ が空です。チェックしたいテーマ/プラグインのフォルダを入れてください:\n  ${targetsDir}`);
    process.exit(1);
  }

  const targets = [];
  for (const e of entries) {
    try {
      targets.push(detectTargetType(join(targetsDir, e), 'auto'));
    } catch (err) {
      console.warn(`スキップ: ${e} — ${err.message.split('\n')[0]}`);
    }
  }
  if (targets.length === 0) {
    console.error('targets/ にテーマ/プラグインとして認識できるフォルダがありませんでした。');
    process.exit(1);
  }

  const themes = targets.filter((t) => t.type === 'theme');
  const plugins = targets.filter((t) => t.type === 'plugin');

  console.log(`\n=== wp-checkup (一括モード) ===`);
  console.log(`対象      : テーマ ${themes.length} 件 / プラグイン ${plugins.length} 件`);
  for (const t of targets) console.log(`  - ${t.name} (${t.type})`);
  console.log(`PHP       : ${phpVersions.join(', ')}`);
  console.log(`WordPress : ${wpVersion}\n`);

  const batch = {
    phpVersions,
    wpVersion,
    ranAt: new Date().toISOString(),
    targets,
    statics: [],
    units: [],
  };

  if (!skipStatic) {
    console.log('--- 静的解析 (PHPCompatibility) ---');
    for (const t of targets) {
      console.log(`[${t.name}]`);
      const s = await runStaticCheck(t.path, phpVersions);
      batch.statics.push({ target: t, ...s });
    }
  } else {
    console.log('--- 静的解析: スキップ ---');
  }

  if (!skipRuntime) {
    console.log('\n--- 実動作チェック (WordPress Playground) ---');
    // テーマごとに 1 サイト構成 (テーマ + 全プラグイン) でチェック
    const units =
      themes.length > 0
        ? themes.map((th) => ({ label: th.name, target: th, extras: plugins }))
        : [{ label: plugins[0].name, target: plugins[0], extras: plugins.slice(1) }];

    for (const unit of units) {
      console.log(`\n### ${unit.label} ###`);
      const runtime = await runRuntimeCheck({
        target: unit.target,
        extras: unit.extras,
        phpVersions,
        wpVersion,
        extraUrls,
        timeoutSec,
        maxPages: config.maxPages,
      });
      batch.units.push({ label: unit.label, extras: unit.extras, runtime });
    }
  } else {
    console.log('\n--- 実動作チェック: スキップ ---');
  }

  printBatchSummary(batch);

  const reportsDir = join(toolRoot, 'reports');
  mkdirSync(reportsDir, { recursive: true });
  const stamp = batch.ranAt.replace(/[:T]/g, '-').slice(0, 16);
  const reportPath = explicit.has('output') ? opts.output : join(reportsDir, `report-${stamp}.md`);
  writeFileSync(reportPath, buildBatchMarkdownReport(batch));
  console.log(`\nレポートを書き出しました: ${reportPath}`);
  if (opts.json) {
    writeFileSync(opts.json, JSON.stringify(batch, null, 2));
    console.log(`JSON を書き出しました: ${opts.json}`);
  }

  const hasFailure =
    batch.statics.some((s) => s.totals.errors > 0) ||
    batch.units.some((u) => u.runtime.some((r) => r.issues.some((i) => i.severity === 'error')));
  return hasFailure ? 1 : 0;
}

function loadConfig(path) {
  const defaults = {
    php: ['8.2', '8.3'],
    wp: 'latest',
    urls: [],
    timeout: 300,
    maxPages: 30,
    skipStatic: false,
    skipRuntime: false,
  };
  if (!existsSync(path)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch (e) {
    console.error(`設定ファイルの読み込みに失敗しました (${path}): ${e.message}`);
    process.exit(1);
  }
}
