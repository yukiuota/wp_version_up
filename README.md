# wp-checkup

WordPress / PHP バージョンアップ前に、テーマ・プラグインが新バージョンで動くかをチェックする CLI ツール。

2 段構えでチェックします:

1. **静的解析** — PHPCS + PHPCompatibility (WP ポリフィル考慮) で、指定 PHP バージョンで削除・非推奨になった関数や構文を検出
2. **実動作チェック** — WordPress Playground で指定の PHP / WP バージョンを実際に起動してテーマ/プラグインを有効化し、フロント + 管理画面を巡回して PHP エラーを検出

実動作チェックのエラー検出は同梱の **WP Checkup Collector プラグイン** ([plugin/wp-checkup-collector/](plugin/wp-checkup-collector/)) が行います:

- mu-plugin として Playground に自動マウントされ、PHP のエラーハンドラで全エラーを構造化収集
  (種別 / メッセージ / ファイル:行 / 回数 / 発生 URL / 発生元がテーマかプラグインかコアか)
- 収集結果は REST (`/wp-json/wp-checkup/v1/errors`) で CLI が取得しレポートに反映
- **管理画面 (ツール → WP Checkup) でエラー一覧を閲覧可能**。通常のプラグインとして
  実案件のステージング環境にインストールすれば、実データ・実プラグイン構成での
  エラー収集にも使える (絞り込み・クリア機能付き)
- **「サイト全体を自動巡回してチェック」ボタン**: 投稿・固定ページ・カスタム投稿・
  タクソノミーアーカイブ・検索・404 をサイト内 URL 一覧 (上限 400 件) として列挙し、
  ブラウザが訪問者として全ページへ自動アクセス。ページを手動で見て回らなくても
  発生エラーが一覧に集まる (進捗表示付き、サーバーのループバック設定に依存しない)
- 本番での REST 匿名公開はされない (`WP_CHECKUP_ALLOW_ANON` 定数を定義した場合のみ。管理画面・巡回は manage_options 権限)

CLI の巡回範囲: `wp-sitemap.xml` の全 URL + ページ内リンクの再帰探索 (上限は config の `maxPages`、既定 30) + 検索 / 404 + ログインして管理画面 5 ページ (`admin`/`password` は Playground の既定アカウント)。

## 必要環境

- Node.js >= 20.18
- PHP + Composer (静的解析用)

## セットアップ

```bash
composer install
```

(未インストールでも初回実行時に自動で `composer install` します)

## 使い方 (一括モード — おすすめ)

1. チェックしたいテーマ・プラグインのフォルダを `targets/` に入れる
2. [wp-checkup.config.json](wp-checkup.config.json) に PHP / WP バージョンを書く

```json
{
  "php": ["7.4", "8.2"],
  "wp": "latest"
}
```

3. 実行:

```bash
npm run check
```

`targets/` 内はテーマ/プラグインを自動判別し、静的解析は各ディレクトリ個別に、
実動作チェックは「テーマ + 全プラグイン」を 1 サイトとして起動して行います
(テーマが複数あればテーマごとに 1 サイト)。レポートは `reports/report-<日時>.md` に出力されます。

動作を試したいときは `examples/` のテスト用テーマ/プラグインを `targets/` にコピーしてください
(`legacy-theme` は PHP 8 で fatal になる `each()` 入り)。

設定項目: `php` (配列) / `wp` / `urls` (追加チェック URL) / `maxPages` (巡回ページ数上限、既定 30) / `timeout` / `skipStatic` / `skipRuntime`。
CLI フラグ (`--php` 等) を付ければ config より優先されます。

## 使い方 (単体モード)

```bash
# 基本: テーマを PHP 8.2 / 8.3 でチェック
node src/cli.mjs /path/to/theme

# 現行 PHP と移行先 PHP を並べて比較 (バージョンアップ判断に便利)
node src/cli.mjs /path/to/theme --php 7.4,8.2

# WP バージョンも固定
node src/cli.mjs /path/to/theme --php 8.2 --wp 6.9

# プラグインも一緒にマウントして総合チェック
node src/cli.mjs /path/to/theme --with /path/to/plugin-a --with /path/to/plugin-b

# プラグイン単体のチェック (テーマ/プラグインは自動判別)
node src/cli.mjs /path/to/plugin

# 重要ページを追加で見る
node src/cli.mjs /path/to/theme --url /contact/ --url "/?cat=1"
```

`npm link` すれば `wp-checkup` コマンドとしても使えます。

## オプション

| オプション | 説明 | デフォルト |
| --- | --- | --- |
| `--php <list>` | チェック対象 PHP バージョン (カンマ区切り) | `8.2,8.3` |
| `--wp <version>` | チェック対象 WordPress バージョン | `latest` |
| `--type <type>` | `theme` / `plugin` / `auto` | `auto` |
| `--with <path>` | 同時マウントする追加テーマ/プラグイン (繰り返し可) | — |
| `--url <path>` | 実動作チェックで追加取得する URL (繰り返し可) | — |
| `--skip-static` | 静的解析をスキップ | — |
| `--skip-runtime` | 実動作チェックをスキップ | — |
| `--output <file>` | Markdown レポート出力先 | `./wp-checkup-report.md` |
| `--json <file>` | JSON レポート出力先 | (出力しない) |
| `--timeout <sec>` | Playground 起動待ちタイムアウト | `300` |

## 出力

- コンソールにサマリ (OK / 注意 / NG)
- Markdown レポート (`--output`) — 案件報告書にそのまま貼れる形式
- JSON (`--json`) — 他ツール連携用
- 終了コード: エラー検出時 `1` / 問題なし `0` (CI 組み込み可)

実動作チェックの各 URL 既定値: `/`(トップ), `/?p=1`(投稿), `/?page_id=2`(固定ページ), `/?s=test`(検索), `/?p=999999`(404)。

## 実装メモ (ハマりどころ)

- **PHPCompatibility は dev-develop 版が必須**: 安定版 9.3.5 (2019 年) は PHP 8.x の削除・非推奨情報を持たない。`composer.json` で `dev-develop as 9.99.99` を指定している。
- **自前ルールセット** [rulesets/PHPCompatWPCheckup.xml](rulesets/PHPCompatWPCheckup.xml): PHPCompatibilityWP 2.1.x の ruleset は PHPCS 4 の配列プロパティ記法に未対応のため、同内容を PHPCS 4 記法で再定義したもの。
- **Playground の `--php` は `--blueprint` 併用時に無視される** (バナー表示だけ変わり実体は latest で起動する)。バージョン指定は blueprint の `preferredVersions` で行う。ツールは起動後にプローブ (`ver.php`) で実際の PHP バージョンを検証し、不一致ならエラーにする。
- Playground 起動直後はプロキシが 502/503 を返すことがあるため、これらは「準備中」として待機する。
- **Blueprint の `activateTheme`/`activatePlugin` ステップは使わない**: 対象コードが Deprecated 等を出力しただけで「有効化失敗」となり Playground プロセスごと落ちる。`runPHP` ステップで `switch_theme()` / `activate_plugin()` を直接呼ぶ。
- **起動完了判定は stdout の `Ready!` を待つ**: Blueprint 実行中でも HTTP 応答が返るため、HTTP だけで判定するとステップ完了前にクロールを始めてしまう。
- **WP_DEBUG_DISPLAY はオフで巡回する**: 表示オンだと出力が先行して `headers already sent` になり管理画面ログインが失敗する。エラー詳細は collector が捕捉するので表示は不要。Fatal はステータス 500 + クリティカルエラー画面で検出する。
- collector の REST 応答は前方にエラー表示が混ざることがあるため、本文から JSON 配列を探して取り出す。

## 制限事項

- Playground は SQLite ベースの使い捨て環境。実データ・実プラグイン構成の再現ではなく、あくまでスモークチェック (実環境での確認は collector プラグインをステージングに入れる)。
- PHP の拡張モジュール依存 (imagick 等) があるコードは Playground 上で動かない場合がある。
- JS エラーやレイアウト崩れは検出しない (PHP レベルのエラーのみ)。
