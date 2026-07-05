/** コンソール用サマリと Markdown レポートの生成 */

export function printConsoleSummary(result) {
  console.log('\n=== サマリ ===');
  if (result.static) {
    console.log(`静的解析   : ${staticSummaryLine(result.static)}`);
  }
  if (result.runtime) {
    for (const line of runtimeSummaryLines(result.runtime)) console.log(line);
  }
}

export function printBatchSummary(batch) {
  console.log('\n=== サマリ ===');
  for (const s of batch.statics) {
    console.log(`静的解析 ${s.target.name}: ${staticSummaryLine(s)}`);
  }
  for (const unit of batch.units) {
    for (const line of runtimeSummaryLines(unit.runtime, `${unit.label} `)) console.log(line);
  }
}

function staticSummaryLine(s) {
  const mark = s.totals.errors > 0 ? 'NG' : s.totals.warnings > 0 ? '注意' : 'OK';
  return `[${mark}] エラー ${s.totals.errors} / 警告 ${s.totals.warnings} (PHP ${s.testVersion})`;
}

function runtimeSummaryLines(runtime, prefix = '') {
  return runtime.map((r) => {
    const errs = r.issues.filter((i) => i.severity === 'error').length;
    const warns = r.issues.filter((i) => i.severity === 'warning').length;
    const mark = errs > 0 ? 'NG' : warns > 0 ? '注意' : 'OK';
    return `実動作 ${prefix}PHP ${r.php}: [${mark}] エラー ${errs} / 警告 ${warns}`;
  });
}

/** 単体モード (cli.mjs <path>) 用レポート */
export function buildMarkdownReport(result) {
  const lines = [];
  const { target } = result;
  lines.push(`# wp-checkup レポート: ${target.name}`);
  lines.push('');
  lines.push(`- 対象: \`${target.path}\` (${target.type})`);
  for (const e of result.extras) lines.push(`- 同時マウント: \`${e.path}\` (${e.type})`);
  lines.push(`- PHP バージョン: ${result.phpVersions.join(', ')}`);
  lines.push(`- WordPress バージョン: ${result.wpVersion}`);
  lines.push(`- 実行日時: ${result.ranAt}`);
  lines.push('');

  lines.push('## 総合判定');
  lines.push('');
  lines.push('| チェック | 結果 | エラー | 警告 |');
  lines.push('| --- | --- | ---: | ---: |');
  if (result.static) lines.push(staticVerdictRow(result.static, `静的解析 (PHP ${result.static.testVersion})`));
  if (result.runtime) lines.push(...runtimeVerdictRows(result.runtime));
  lines.push('');

  if (result.static) {
    lines.push('## 静的解析 (PHPCompatibility)');
    lines.push('');
    lines.push(...renderStaticDetail(result.static));
  }
  if (result.runtime) {
    lines.push('## 実動作チェック (WordPress Playground)');
    lines.push('');
    lines.push(...renderRuntimeDetail(result.runtime));
  }
  return lines.join('\n') + '\n';
}

/** バッチモード (targets/ 一括) 用レポート */
export function buildBatchMarkdownReport(batch) {
  const lines = [];
  lines.push(`# wp-checkup 一括レポート`);
  lines.push('');
  lines.push(`- PHP バージョン: ${batch.phpVersions.join(', ')}`);
  lines.push(`- WordPress バージョン: ${batch.wpVersion}`);
  lines.push(`- 実行日時: ${batch.ranAt}`);
  lines.push(`- 対象:`);
  for (const t of batch.targets) lines.push(`  - ${t.name} (${t.type})`);
  lines.push('');

  lines.push('## 総合判定');
  lines.push('');
  lines.push('| チェック | 結果 | エラー | 警告 |');
  lines.push('| --- | --- | ---: | ---: |');
  for (const s of batch.statics) {
    lines.push(staticVerdictRow(s, `静的解析: ${s.target.name} (PHP ${s.testVersion})`));
  }
  for (const unit of batch.units) {
    lines.push(...runtimeVerdictRows(unit.runtime, `実動作: ${unit.label} `));
  }
  lines.push('');

  if (batch.statics.length > 0) {
    lines.push('## 静的解析 (PHPCompatibility)');
    lines.push('');
    for (const s of batch.statics) {
      lines.push(`### ${s.target.name}`);
      lines.push('');
      lines.push(...renderStaticDetail(s));
    }
  }

  for (const unit of batch.units) {
    lines.push(`## 実動作チェック: ${unit.label}`);
    lines.push('');
    if (unit.extras.length > 0) {
      lines.push(`同時マウント: ${unit.extras.map((e) => e.name).join(', ')}`);
      lines.push('');
    }
    lines.push(...renderRuntimeDetail(unit.runtime));
  }
  return lines.join('\n') + '\n';
}

function staticVerdictRow(s, label) {
  return `| ${label} | ${verdict(s.totals.errors, s.totals.warnings)} | ${s.totals.errors} | ${s.totals.warnings} |`;
}

function runtimeVerdictRows(runtime, prefix = '実動作 ') {
  return runtime.map((r) => {
    const errs = r.issues.filter((i) => i.severity === 'error').length;
    const warns = r.issues.filter((i) => i.severity === 'warning').length;
    return `| ${prefix}PHP ${r.php} / WP ${r.wp} | ${verdict(errs, warns)} | ${errs} | ${warns} |`;
  });
}

function renderStaticDetail(s) {
  const lines = [];
  if (s.files.length === 0) {
    lines.push('問題は検出されませんでした。');
    lines.push('');
    return lines;
  }
  for (const f of s.files) {
    lines.push(`#### \`${f.file}\` (エラー ${f.errors} / 警告 ${f.warnings})`);
    lines.push('');
    lines.push('| 行 | 種別 | 内容 |');
    lines.push('| ---: | --- | --- |');
    for (const m of f.messages) {
      lines.push(`| ${m.line} | ${m.type} | ${escapeMd(m.message)} |`);
    }
    lines.push('');
  }
  return lines;
}

function renderRuntimeDetail(runtime) {
  const lines = [];
  for (const r of runtime) {
    lines.push(`### PHP ${r.php} / WP ${r.wp}${r.actualPhp ? ` (実測 PHP ${r.actualPhp})` : ''}`);
    lines.push('');
    if (r.collected && r.collected.length > 0) {
      lines.push('#### 検出エラー詳細 (エラーハンドラによる構造化収集)');
      lines.push('');
      lines.push('| 種別 | 発生元 | 回数 | メッセージ | 場所 | URL |');
      lines.push('| --- | --- | ---: | --- | --- | --- |');
      const rank = { error: 0, warning: 1, deprecated: 2, notice: 3 };
      const sorted = [...r.collected].sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
      for (const e of sorted) {
        const loc = `${String(e.file ?? '').replace(/^\/wordpress\//, '')}:${e.line}`;
        const urls = (e.urls ?? []).slice(0, 3).join(', ');
        lines.push(
          `| ${e.severity === 'error' ? '**' + e.type + '**' : e.type} | ${e.origin ?? '-'} | ${e.count} | ${escapeMd(e.message)} | \`${loc}\` | ${escapeMd(urls)} |`
        );
      }
      lines.push('');
    } else if (r.collectedOk && (!r.collected || r.collected.length === 0)) {
      lines.push('エラーハンドラによる収集: エラーなし。');
      lines.push('');
    } else if (!r.collectedOk && !r.bootError) {
      lines.push('注意: 構造化エラー収集が利用できなかったため、ページ出力のスキャン結果のみです。');
      lines.push('');
    }
    if (r.pages.length > 0) {
      lines.push('#### ページ巡回結果' + (r.collectedOk ? ' (検出内容は表示ベースの参考情報)' : ''));
      lines.push('');
      lines.push('| URL | HTTP | 検出内容 |');
      lines.push('| --- | ---: | --- |');
      for (const p of r.pages) {
        const detail =
          p.issues.length === 0
            ? 'OK'
            : p.issues.map((i) => `**${i.severity}**: ${escapeMd(i.message)}`).join('<br>');
        lines.push(`| \`${p.url}\` | ${p.status ?? '-'} | ${detail} |`);
      }
      lines.push('');
    }
    if (r.bootError) {
      lines.push('Playground の起動/実行に失敗しました:');
      lines.push('');
      lines.push('```');
      lines.push(r.bootError);
      lines.push('```');
      lines.push('');
    }
    if (r.debugLog) {
      lines.push('<details><summary>診断用: Playground ログ (末尾)</summary>');
      lines.push('');
      lines.push('```');
      lines.push(r.debugLog);
      lines.push('```');
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }
  return lines;
}

function verdict(errors, warnings) {
  if (errors > 0) return '❌ NG';
  if (warnings > 0) return '⚠️ 注意';
  return '✅ OK';
}

function escapeMd(s) {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}
