import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PHPCS = join(TOOL_ROOT, 'vendor', 'bin', 'phpcs');
// PHPCompatibilityWP 相当の自前ルールセット (PHPCS 4 対応版)
const RULESET = join(TOOL_ROOT, 'rulesets', 'PHPCompatWPCheckup.xml');

/**
 * PHPCS + PHPCompatibilityWP で PHP 互換性の静的解析を実行する。
 * @param {string} targetPath
 * @param {string[]} phpVersions 例: ['7.4', '8.3']
 */
export async function runStaticCheck(targetPath, phpVersions) {
  ensurePhpcsInstalled();

  // PHPCompatibility の testVersion: 複数指定時は min-max のレンジで検査
  const sorted = [...phpVersions].sort(compareVersions);
  const testVersion = sorted.length > 1 ? `${sorted[0]}-${sorted[sorted.length - 1]}` : sorted[0];

  console.log(`testVersion=${testVersion} で phpcs を実行中...`);
  const res = spawnSync(
    PHPCS,
    [
      '-q',
      `--standard=${RULESET}`,
      `--runtime-set`, `testVersion`, testVersion,
      '--extensions=php',
      '--ignore=*/vendor/*,*/node_modules/*',
      '--report=json',
      targetPath,
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  );

  // phpcs は違反ありでも exit 1/2 を返すため、JSON が取れているかで成否を判断
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error(`phpcs の実行に失敗しました:\n${res.stderr || res.stdout}`);
  }

  const files = [];
  for (const [file, data] of Object.entries(parsed.files)) {
    if (data.messages.length === 0) continue;
    files.push({
      file: relative(targetPath, file),
      errors: data.errors,
      warnings: data.warnings,
      messages: data.messages.map((m) => ({
        line: m.line,
        type: m.type, // ERROR | WARNING
        message: m.message,
        source: m.source,
      })),
    });
  }
  files.sort((a, b) => b.errors - a.errors || b.warnings - a.warnings);

  const totals = { errors: parsed.totals.errors, warnings: parsed.totals.warnings, files: files.length };
  console.log(`結果: エラー ${totals.errors} 件 / 警告 ${totals.warnings} 件 (${totals.files} ファイル)`);
  return { testVersion, totals, files };
}

function ensurePhpcsInstalled() {
  if (existsSync(PHPCS)) return;
  console.log('phpcs が未インストールのため composer install を実行します...');
  execFileSync('composer', ['install', '--no-interaction'], { cwd: TOOL_ROOT, stdio: 'inherit' });
  if (!existsSync(PHPCS)) {
    throw new Error('composer install 後も vendor/bin/phpcs が見つかりません。');
  }
}

function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
