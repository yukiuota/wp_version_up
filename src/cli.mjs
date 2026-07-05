#!/usr/bin/env node
/**
 * wp-checkup — WordPress / PHP バージョンアップ前の互換性チェックツール
 *
 * 使い方:
 *   wp-checkup                              targets/ 配下を一括チェック (バッチモード)
 *   wp-checkup <テーマ/プラグインのパス>     単体チェック
 *
 * バッチモードの設定は wp-checkup.config.json で行う (CLI フラグが優先)。
 *
 * オプション:
 *   --php <list>       チェック対象の PHP バージョン (カンマ区切り, 例: 7.4,8.2,8.3) [default: 8.2,8.3]
 *   --wp <version>     チェック対象の WordPress バージョン (例: 6.9 / latest)       [default: latest]
 *   --type <type>      theme | plugin | auto                                        [default: auto]
 *   --with <path>      一緒にマウントする追加プラグイン/テーマ (繰り返し指定可)
 *   --url <path>       実動作チェックで追加取得する URL パス (繰り返し指定可)
 *   --skip-static      静的解析をスキップ
 *   --skip-runtime     実動作チェックをスキップ
 *   --output <file>    Markdown レポートの出力先 [default: ./wp-checkup-report.md]
 *   --json <file>      JSON レポートの出力先 (省略時は出力しない)
 *   --timeout <sec>    Playground 起動待ちタイムアウト秒 [default: 300]
 */
import { parseArgs } from 'node:util';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, writeFileSync } from 'node:fs';
import { detectTargetType } from './detect.mjs';
import { runStaticCheck } from './static-check.mjs';
import { runRuntimeCheck } from './runtime-check.mjs';
import { buildMarkdownReport, printConsoleSummary } from './report.mjs';
import { runBatch } from './batch.mjs';

const TOOL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    php: { type: 'string', default: '8.2,8.3' },
    wp: { type: 'string', default: 'latest' },
    type: { type: 'string', default: 'auto' },
    with: { type: 'string', multiple: true, default: [] },
    url: { type: 'string', multiple: true, default: [] },
    'skip-static': { type: 'boolean', default: false },
    'skip-runtime': { type: 'boolean', default: false },
    output: { type: 'string', default: './wp-checkup-report.md' },
    json: { type: 'string' },
    timeout: { type: 'string', default: '300' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (opts.help) {
  console.log(`wp-checkup — WordPress / PHP バージョンアップ前の互換性チェックツール

使い方:
  wp-checkup                            targets/ 配下を一括チェック (バッチモード)
  wp-checkup <テーマ/プラグインのパス>   単体チェック

バッチモードは wp-checkup.config.json の設定で動きます (CLI フラグが優先)。

  --php <list>       チェック対象の PHP バージョン (例: 7.4,8.2,8.3) [default: 8.2,8.3]
  --wp <version>     チェック対象の WP バージョン (例: 6.9 / latest) [default: latest]
  --type <type>      theme | plugin | auto [default: auto]
  --with <path>      一緒にマウントする追加プラグイン/テーマ (繰り返し可)
  --url <path>       実動作チェックで追加取得する URL パス (繰り返し可)
  --skip-static      静的解析をスキップ
  --skip-runtime     実動作チェック (Playground) をスキップ
  --output <file>    Markdown レポート出力先
  --json <file>      JSON レポート出力先
  --timeout <sec>    Playground 起動待ちタイムアウト秒 [default: 300]`);
  process.exit(0);
}

if (positionals.length === 0) {
  // バッチモード: CLI で明示指定されたフラグだけ config より優先する
  const explicit = new Set(
    process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.slice(2).split('=')[0])
  );
  const exitCode = await runBatch(TOOL_ROOT, opts, explicit);
  process.exit(exitCode);
}

const targetPath = resolve(positionals[0]);
if (!existsSync(targetPath)) {
  console.error(`エラー: パスが存在しません: ${targetPath}`);
  process.exit(1);
}

const phpVersions = opts.php.split(',').map((v) => v.trim()).filter(Boolean);
const target = detectTargetType(targetPath, opts.type);
const extras = opts.with.map((p) => detectTargetType(resolve(p), 'auto'));

console.log(`\n=== wp-checkup ===`);
console.log(`対象      : ${target.name} (${target.type})`);
for (const e of extras) console.log(`同時マウント: ${e.name} (${e.type})`);
console.log(`PHP       : ${phpVersions.join(', ')}`);
console.log(`WordPress : ${opts.wp}\n`);

const result = {
  target,
  extras,
  phpVersions,
  wpVersion: opts.wp,
  ranAt: new Date().toISOString(),
  static: null,
  runtime: null,
};

if (!opts['skip-static']) {
  console.log('--- 静的解析 (PHPCompatibilityWP) ---');
  result.static = await runStaticCheck(targetPath, phpVersions);
} else {
  console.log('--- 静的解析: スキップ ---');
}

if (!opts['skip-runtime']) {
  console.log('\n--- 実動作チェック (WordPress Playground) ---');
  result.runtime = await runRuntimeCheck({
    target,
    extras,
    phpVersions,
    wpVersion: opts.wp,
    extraUrls: opts.url,
    timeoutSec: Number(opts.timeout),
  });
} else {
  console.log('\n--- 実動作チェック: スキップ ---');
}

printConsoleSummary(result);

const md = buildMarkdownReport(result);
writeFileSync(resolve(opts.output), md);
console.log(`\nレポートを書き出しました: ${resolve(opts.output)}`);
if (opts.json) {
  writeFileSync(resolve(opts.json), JSON.stringify(result, null, 2));
  console.log(`JSON を書き出しました: ${resolve(opts.json)}`);
}

const hasFailure =
  (result.static && result.static.totals.errors > 0) ||
  (result.runtime && result.runtime.some((r) => r.issues.some((i) => i.severity === 'error')));
process.exit(hasFailure ? 1 : 0);
