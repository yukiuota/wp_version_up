<?php
/**
 * Plugin Name: WP Checkup Collector
 * Description: PHP エラー (Fatal/Warning/Deprecated/Notice) を収集し、管理画面 (ツール → WP Checkup) で一覧表示します。wp-checkup CLI の実動作チェックでも構造化エラー収集に使われます。
 * Version: 0.1.0
 * Requires PHP: 7.2
 *
 * 通常のプラグインとしても、mu-plugin としても動作します。
 * REST 公開: 既定では manage_options 権限が必要。wp-config.php で
 * define('WP_CHECKUP_ALLOW_ANON', true) を定義すると匿名で取得可能
 * (wp-checkup CLI が Playground 内で使用。本番サイトでは定義しないこと)。
 */

namespace WPCheckup;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class Collector {

	const OPTION      = 'wp_checkup_errors';
	const MAX_ENTRIES = 500;
	const MAX_URLS    = 5;

	/** @var array<string, array> リクエスト内バッファ (hash => entry) */
	private static $buffer = array();

	/** @var callable|null */
	private static $prev_handler = null;

	public static function boot() {
		self::$prev_handler = set_error_handler( array( __CLASS__, 'on_error' ) );
		register_shutdown_function( array( __CLASS__, 'on_shutdown' ) );

		add_action( 'admin_menu', array( __CLASS__, 'register_admin_page' ) );
		add_action( 'admin_post_wp_checkup_clear', array( __CLASS__, 'handle_clear' ) );
		add_action( 'rest_api_init', array( __CLASS__, 'register_rest_routes' ) );
	}

	/**
	 * エラーハンドラ。記録した上で false を返し、PHP 標準の処理
	 * (WP_DEBUG_DISPLAY による表示等) は継続させる。
	 */
	public static function on_error( $errno, $errstr, $errfile = '', $errline = 0 ) {
		// 自分自身が原因のエラーは記録しない (無限ループ防止)
		if ( strpos( $errfile, 'wp-checkup-collector' ) === false ) {
			self::record( $errno, $errstr, $errfile, $errline );
		}
		if ( self::$prev_handler ) {
			return (bool) call_user_func( self::$prev_handler, $errno, $errstr, $errfile, $errline );
		}
		return false;
	}

	/**
	 * Fatal error / Parse error はエラーハンドラを通らないため shutdown で拾う。
	 */
	public static function on_shutdown() {
		$e = error_get_last();
		if ( $e && in_array( $e['type'], array( E_ERROR, E_PARSE, E_COMPILE_ERROR, E_CORE_ERROR, E_RECOVERABLE_ERROR ), true ) ) {
			self::record( $e['type'], $e['message'], $e['file'], $e['line'] );
		}
		self::flush();
	}

	private static function record( $errno, $message, $file, $line ) {
		$severity = self::severity( $errno );
		$hash     = md5( $severity . '|' . $message . '|' . $file . '|' . $line );
		$url = isset( $_SERVER['REQUEST_URI'] ) ? sanitize_text_field( wp_unslash( $_SERVER['REQUEST_URI'] ) ) : '-';
		if ( function_exists( 'remove_query_arg' ) ) {
			// 自動巡回時のキャッシュバスターは記録から除外する
			$url = remove_query_arg( 'wpcheckup', $url );
		}

		if ( isset( self::$buffer[ $hash ] ) ) {
			self::$buffer[ $hash ]['count']++;
			return;
		}
		self::$buffer[ $hash ] = array(
			'severity' => $severity,
			'type'     => self::type_label( $errno ),
			'message'  => (string) $message,
			'file'     => (string) $file,
			'line'     => (int) $line,
			'count'    => 1,
			'urls'     => array( $url ),
			'php'      => PHP_VERSION,
			'origin'   => self::origin( $file ),
			'time'     => time(),
		);
	}

	/** バッファを options に統合保存する (エラーがあったリクエストのみ書き込み) */
	private static function flush() {
		if ( empty( self::$buffer ) || ! function_exists( 'get_option' ) ) {
			return;
		}
		$stored = get_option( self::OPTION, array() );
		if ( ! is_array( $stored ) ) {
			$stored = array();
		}
		foreach ( self::$buffer as $hash => $entry ) {
			if ( isset( $stored[ $hash ] ) ) {
				$stored[ $hash ]['count'] += $entry['count'];
				$stored[ $hash ]['time']   = $entry['time'];
				$urls                      = array_unique( array_merge( $stored[ $hash ]['urls'], $entry['urls'] ) );
				$stored[ $hash ]['urls']   = array_slice( $urls, 0, self::MAX_URLS );
			} else {
				$stored[ $hash ] = $entry;
			}
		}
		// 上限超過時は古いものから捨てる
		if ( count( $stored ) > self::MAX_ENTRIES ) {
			uasort(
				$stored,
				function ( $a, $b ) {
					return $b['time'] <=> $a['time'];
				}
			);
			$stored = array_slice( $stored, 0, self::MAX_ENTRIES, true );
		}
		update_option( self::OPTION, $stored, false );
		self::$buffer = array();
	}

	private static function severity( $errno ) {
		switch ( $errno ) {
			case E_ERROR:
			case E_PARSE:
			case E_COMPILE_ERROR:
			case E_CORE_ERROR:
			case E_RECOVERABLE_ERROR:
			case E_USER_ERROR:
				return 'error';
			case E_WARNING:
			case E_CORE_WARNING:
			case E_COMPILE_WARNING:
			case E_USER_WARNING:
				return 'warning';
			case E_DEPRECATED:
			case E_USER_DEPRECATED:
				return 'deprecated';
			default:
				return 'notice';
		}
	}

	private static function type_label( $errno ) {
		$map = array(
			E_ERROR             => 'Fatal error',
			E_PARSE             => 'Parse error',
			E_COMPILE_ERROR     => 'Compile error',
			E_CORE_ERROR        => 'Core error',
			E_RECOVERABLE_ERROR => 'Recoverable error',
			E_USER_ERROR        => 'User error',
			E_WARNING           => 'Warning',
			E_CORE_WARNING      => 'Core warning',
			E_COMPILE_WARNING   => 'Compile warning',
			E_USER_WARNING      => 'User warning',
			E_DEPRECATED        => 'Deprecated',
			E_USER_DEPRECATED   => 'Deprecated (WP)',
			E_NOTICE            => 'Notice',
			E_USER_NOTICE       => 'Notice (user)',
		);
		return isset( $map[ $errno ] ) ? $map[ $errno ] : 'Unknown(' . $errno . ')';
	}

	/** エラー発生ファイルがテーマ/プラグイン/コアのどれ由来かを分類 */
	private static function origin( $file ) {
		if ( strpos( $file, '/themes/' ) !== false ) {
			return 'theme';
		}
		if ( strpos( $file, '/mu-plugins/' ) !== false ) {
			return 'mu-plugin';
		}
		if ( strpos( $file, '/plugins/' ) !== false ) {
			return 'plugin';
		}
		return 'core';
	}

	// ---------------------------------------------------------------- 管理画面

	public static function register_admin_page() {
		add_management_page(
			'WP Checkup',
			'WP Checkup',
			'manage_options',
			'wp-checkup',
			array( __CLASS__, 'render_admin_page' )
		);
	}

	public static function render_admin_page() {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}
		$errors = get_option( self::OPTION, array() );
		if ( ! is_array( $errors ) ) {
			$errors = array();
		}

		$filter = isset( $_GET['severity'] ) ? sanitize_key( $_GET['severity'] ) : '';
		$origin = isset( $_GET['origin'] ) ? sanitize_key( $_GET['origin'] ) : '';
		$rows   = array_filter(
			$errors,
			function ( $e ) use ( $filter, $origin ) {
				if ( $filter && $e['severity'] !== $filter ) {
					return false;
				}
				if ( $origin && $e['origin'] !== $origin ) {
					return false;
				}
				return true;
			}
		);
		// 重要度 → 新しい順
		$rank = array( 'error' => 0, 'warning' => 1, 'deprecated' => 2, 'notice' => 3 );
		uasort(
			$rows,
			function ( $a, $b ) use ( $rank ) {
				$d = $rank[ $a['severity'] ] <=> $rank[ $b['severity'] ];
				return 0 !== $d ? $d : $b['time'] <=> $a['time'];
			}
		);

		$counts = array( 'error' => 0, 'warning' => 0, 'deprecated' => 0, 'notice' => 0 );
		foreach ( $errors as $e ) {
			$counts[ $e['severity'] ]++;
		}
		$base_url = admin_url( 'tools.php?page=wp-checkup' );
		?>
		<div class="wrap">
			<h1>WP Checkup — 収集した PHP エラー</h1>
			<p>
				PHP <?php echo esc_html( PHP_VERSION ); ?> /
				WordPress <?php echo esc_html( get_bloginfo( 'version' ) ); ?> |
				<span style="color:#d63638;">Error: <?php echo (int) $counts['error']; ?></span> /
				<span style="color:#996800;">Warning: <?php echo (int) $counts['warning']; ?></span> /
				Deprecated: <?php echo (int) $counts['deprecated']; ?> /
				Notice: <?php echo (int) $counts['notice']; ?>
			</p>
			<p>
				絞り込み:
				<a href="<?php echo esc_url( $base_url ); ?>">すべて</a> |
				<a href="<?php echo esc_url( $base_url . '&severity=error' ); ?>">Error</a> |
				<a href="<?php echo esc_url( $base_url . '&severity=warning' ); ?>">Warning</a> |
				<a href="<?php echo esc_url( $base_url . '&severity=deprecated' ); ?>">Deprecated</a> |
				発生元:
				<a href="<?php echo esc_url( $base_url . '&origin=theme' ); ?>">テーマ</a> |
				<a href="<?php echo esc_url( $base_url . '&origin=plugin' ); ?>">プラグイン</a> |
				<a href="<?php echo esc_url( $base_url . '&origin=core' ); ?>">コア</a>
			</p>
			<div style="display:flex;gap:1em;align-items:center;margin-bottom:1em;">
				<button type="button" class="button button-primary" id="wp-checkup-crawl">サイト全体を自動巡回してチェック</button>
				<span id="wp-checkup-crawl-progress"></span>
				<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>" style="margin:0;">
					<?php wp_nonce_field( 'wp_checkup_clear' ); ?>
					<input type="hidden" name="action" value="wp_checkup_clear">
					<button type="submit" class="button">記録をクリア</button>
				</form>
			</div>
			<p class="description">
				自動巡回は、投稿・固定ページ・アーカイブなどサイト内の URL を訪問者としてアクセスし、
				発生した PHP エラーを収集します (ページを手動で見て回る必要はありません)。
			</p>
			<script>
			var WPCheckup = <?php echo wp_json_encode( array( 'restUrl' => esc_url_raw( rest_url( 'wp-checkup/v1/' ) ), 'nonce' => wp_create_nonce( 'wp_rest' ) ) ); ?>;
			(function () {
				var btn = document.getElementById('wp-checkup-crawl');
				var progress = document.getElementById('wp-checkup-crawl-progress');
				if (!btn) return;
				btn.addEventListener('click', function () {
					btn.disabled = true;
					progress.textContent = 'URL 一覧を取得中...';
					fetch(WPCheckup.restUrl + 'crawl-urls', { headers: { 'X-WP-Nonce': WPCheckup.nonce } })
						.then(function (res) {
							if (!res.ok) throw new Error('HTTP ' + res.status);
							return res.json();
						})
						.then(function (urls) {
							var queue = urls.slice();
							var done = 0;
							function worker() {
								if (queue.length === 0) return Promise.resolve();
								var u = queue.shift();
								var sep = u.indexOf('?') === -1 ? '?' : '&';
								// credentials を送らず匿名の訪問者としてアクセスする
								return fetch(u + sep + 'wpcheckup=' + Date.now(), { credentials: 'omit' })
									.catch(function () { /* ページ自体のエラーはサーバー側で記録される */ })
									.then(function () {
										done++;
										progress.textContent = '巡回中... ' + done + ' / ' + urls.length;
										return worker();
									});
							}
							// 2 並列で巡回
							return Promise.all([worker(), worker()]).then(function () {
								progress.textContent = urls.length + ' ページの巡回が完了しました。結果を再読み込みします...';
								setTimeout(function () { location.reload(); }, 800);
							});
						})
						.catch(function (e) {
							progress.textContent = '巡回に失敗しました: ' + e.message;
							btn.disabled = false;
						});
				});
			})();
			</script>
			<?php if ( empty( $rows ) ) : ?>
				<p>記録されたエラーはありません。</p>
			<?php else : ?>
				<table class="widefat striped">
					<thead>
						<tr>
							<th>種別</th>
							<th>メッセージ</th>
							<th>場所</th>
							<th>発生元</th>
							<th>回数</th>
							<th>URL</th>
							<th>最終発生</th>
						</tr>
					</thead>
					<tbody>
						<?php foreach ( $rows as $e ) : ?>
							<tr>
								<td>
									<?php if ( 'error' === $e['severity'] ) : ?>
										<strong style="color:#d63638;"><?php echo esc_html( $e['type'] ); ?></strong>
									<?php elseif ( 'warning' === $e['severity'] ) : ?>
										<strong style="color:#996800;"><?php echo esc_html( $e['type'] ); ?></strong>
									<?php else : ?>
										<?php echo esc_html( $e['type'] ); ?>
									<?php endif; ?>
								</td>
								<td><?php echo esc_html( $e['message'] ); ?></td>
								<td><code><?php echo esc_html( self::short_path( $e['file'] ) . ':' . $e['line'] ); ?></code></td>
								<td><?php echo esc_html( $e['origin'] ); ?></td>
								<td><?php echo (int) $e['count']; ?></td>
								<td><?php echo esc_html( implode( ', ', array_slice( $e['urls'], 0, 3 ) ) ); ?></td>
								<td><?php echo esc_html( wp_date( 'Y-m-d H:i:s', $e['time'] ) ); ?></td>
							</tr>
						<?php endforeach; ?>
					</tbody>
				</table>
			<?php endif; ?>
		</div>
		<?php
	}

	public static function handle_clear() {
		if ( ! current_user_can( 'manage_options' ) ) {
			wp_die( 'permission denied' );
		}
		check_admin_referer( 'wp_checkup_clear' );
		delete_option( self::OPTION );
		wp_safe_redirect( admin_url( 'tools.php?page=wp-checkup' ) );
		exit;
	}

	private static function short_path( $file ) {
		$wp_content = defined( 'WP_CONTENT_DIR' ) ? dirname( WP_CONTENT_DIR ) : '';
		if ( $wp_content && 0 === strpos( $file, $wp_content ) ) {
			return ltrim( substr( $file, strlen( $wp_content ) ), '/' );
		}
		return $file;
	}

	// ---------------------------------------------------------------- REST API

	public static function register_rest_routes() {
		register_rest_route(
			'wp-checkup/v1',
			'/crawl-urls',
			array(
				'methods'             => 'GET',
				'callback'            => array( __CLASS__, 'rest_crawl_urls' ),
				'permission_callback' => array( __CLASS__, 'rest_permission' ),
			)
		);
		register_rest_route(
			'wp-checkup/v1',
			'/errors',
			array(
				array(
					'methods'             => 'GET',
					'callback'            => array( __CLASS__, 'rest_get_errors' ),
					'permission_callback' => array( __CLASS__, 'rest_permission' ),
				),
				array(
					'methods'             => 'DELETE',
					'callback'            => array( __CLASS__, 'rest_clear_errors' ),
					'permission_callback' => array( __CLASS__, 'rest_permission' ),
				),
			)
		);
	}

	public static function rest_permission() {
		if ( defined( 'WP_CHECKUP_ALLOW_ANON' ) && WP_CHECKUP_ALLOW_ANON ) {
			return true;
		}
		return current_user_can( 'manage_options' );
	}

	/**
	 * 自動巡回用: サイト内の主要 URL 一覧を DB から列挙して返す。
	 * 投稿・固定ページ・公開カスタム投稿タイプ・タクソノミーアーカイブ・
	 * 検索・404 を含む (上限 400 件)。
	 */
	public static function rest_crawl_urls() {
		$urls = array( home_url( '/' ) );

		$blog_page = (int) get_option( 'page_for_posts' );
		if ( $blog_page ) {
			$urls[] = get_permalink( $blog_page );
		}

		// 公開されている全投稿タイプの記事 (上限 300)
		$types = get_post_types( array( 'public' => true ), 'names' );
		unset( $types['attachment'] );
		$posts = get_posts(
			array(
				'post_type'   => array_values( $types ),
				'post_status' => 'publish',
				'numberposts' => 300,
			)
		);
		foreach ( $posts as $p ) {
			$link = get_permalink( $p );
			if ( $link ) {
				$urls[] = $link;
			}
		}

		// 公開タクソノミーのアーカイブ (上限 100)
		$taxes = get_taxonomies( array( 'public' => true ), 'names' );
		if ( ! empty( $taxes ) ) {
			$terms = get_terms(
				array(
					'taxonomy'   => array_values( $taxes ),
					'number'     => 100,
					'hide_empty' => true,
				)
			);
			if ( ! is_wp_error( $terms ) ) {
				foreach ( $terms as $t ) {
					$link = get_term_link( $t );
					if ( ! is_wp_error( $link ) ) {
						$urls[] = $link;
					}
				}
			}
		}

		// 検索結果と 404 ページ
		$urls[] = home_url( '/?s=wp-checkup' );
		$urls[] = home_url( '/?p=999999999' );

		$urls = array_slice( array_values( array_unique( $urls ) ), 0, 400 );
		return rest_ensure_response( $urls );
	}

	public static function rest_get_errors() {
		$errors = get_option( self::OPTION, array() );
		return rest_ensure_response( is_array( $errors ) ? array_values( $errors ) : array() );
	}

	public static function rest_clear_errors() {
		delete_option( self::OPTION );
		return rest_ensure_response( array( 'cleared' => true ) );
	}
}

Collector::boot();
