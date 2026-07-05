import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * 対象ディレクトリがテーマかプラグインかを判定する。
 * テーマ: style.css に "Theme Name:" ヘッダーがある
 * プラグイン: 直下の *.php に "Plugin Name:" ヘッダーがある
 */
export function detectTargetType(targetPath, forcedType = 'auto') {
  if (!statSync(targetPath).isDirectory()) {
    throw new Error(`ディレクトリを指定してください: ${targetPath}`);
  }
  const name = basename(targetPath);

  const styleCss = join(targetPath, 'style.css');
  const isTheme =
    existsSync(styleCss) && /^[ \t\/*#@]*Theme Name\s*:/im.test(readFileSync(styleCss, 'utf8').slice(0, 8192));

  let pluginMainFile = null;
  for (const f of readdirSync(targetPath)) {
    if (!f.endsWith('.php')) continue;
    const head = readFileSync(join(targetPath, f), 'utf8').slice(0, 8192);
    if (/^[ \t\/*#@]*Plugin Name\s*:/im.test(head)) {
      pluginMainFile = f;
      break;
    }
  }

  let type = forcedType;
  if (forcedType === 'auto') {
    if (isTheme) type = 'theme';
    else if (pluginMainFile) type = 'plugin';
    else {
      throw new Error(
        `テーマ/プラグインを判別できませんでした: ${targetPath}\n` +
          `style.css の "Theme Name:" も、直下 PHP ファイルの "Plugin Name:" も見つかりません。--type で明示してください。`
      );
    }
  }

  if (type === 'plugin' && !pluginMainFile) {
    throw new Error(`プラグインのメインファイル ("Plugin Name:" ヘッダー付き PHP) が見つかりません: ${targetPath}`);
  }

  return { path: targetPath, name, type, pluginMainFile };
}
