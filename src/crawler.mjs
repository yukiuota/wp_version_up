/**
 * サイト全体を自動巡回するクローラー。
 * 巡回対象は「シード URL + wp-sitemap.xml の全 URL + ページ内リンクの再帰探索」。
 * Playground の実動作チェックと、実サイト向け crawl コマンドの両方で使う。
 */

// PHP がブラウザ向けに出力するエラーと、WP のクリティカルエラー画面を検出する
export const ERROR_PATTERNS = [
  { re: /<b>(Fatal error|Parse error|Recoverable fatal error)<\/b>:\s*([^<]*)/g, severity: 'error' },
  { re: /<b>(Warning|Deprecated|Notice)<\/b>:\s*([^<]*)/g, severity: 'warning' },
  { re: /^(?:PHP )?(Fatal error|Parse error):\s*(.+)$/gm, severity: 'error' },
  { re: /^(?:PHP )?(Warning|Deprecated|Notice):\s*(.+)$/gm, severity: 'warning' },
  { re: /(このサイトで重大なエラーが発生しました|There has been a critical error on this website)()/g, severity: 'error' },
  { re: /(WordPress database error)\s*([^<]*)/g, severity: 'error' },
];

/**
 * サイトを巡回して各ページのスキャン結果を返す。
 * @param {object} opts
 * @param {string} opts.base 例 "http://127.0.0.1:9400" (末尾スラッシュなし)
 * @param {string[]} opts.seeds 必ず巡回するパスのリスト
 * @param {number} opts.maxPages 巡回ページ数の上限
 * @param {number} opts.delayMs リクエスト間隔 (実サイトへの負荷配慮)
 * @param {object} opts.headers 追加ヘッダー (認証など)
 * @param {() => boolean} opts.shouldStop true を返すと巡回を打ち切る
 * @param {(page: object) => void} opts.onPage ページ取得ごとのコールバック
 * @returns {Promise<{pages: object[], discovered: number, sitemapCount: number}>}
 */
export async function crawlSite({
  base,
  seeds = ['/'],
  maxPages = 100,
  delayMs = 0,
  headers = {},
  shouldStop = () => false,
  onPage = () => {},
}) {
  const queue = [];
  const seen = new Set();
  const enqueue = (path) => {
    if (!seen.has(path)) {
      seen.add(path);
      queue.push(path);
    }
  };
  for (const s of seeds) enqueue(s);

  // サイトマップから全 URL を取得して巡回対象に追加
  const sitemapPaths = await fetchSitemapPaths(base, headers, maxPages * 2);
  for (const p of sitemapPaths) enqueue(p);

  const pages = [];
  while (queue.length > 0 && pages.length < maxPages && !shouldStop()) {
    const path = queue.shift();
    const { page, body } = await fetchAndScan(`${base}${path}`, path, headers);
    pages.push(page);
    onPage(page);
    // ページ内リンクを再帰的に探索対象へ追加 (キュー上限は maxPages の 3 倍まで)
    if (body && seen.size < maxPages * 3) {
      for (const found of extractLinks(body, base)) enqueue(found);
    }
    if (delayMs > 0) await sleep(delayMs);
  }
  return { pages, discovered: seen.size, sitemapCount: sitemapPaths.length };
}

/** wp-sitemap.xml (WP 5.5+) / sitemap.xml からパス一覧を取得する */
export async function fetchSitemapPaths(base, headers = {}, limit = 500) {
  for (const entry of ['/wp-sitemap.xml', '/sitemap.xml', '/sitemap_index.xml', '/?sitemap=index']) {
    const xml = await fetchText(`${base}${entry}`, headers);
    if (!xml || !/<(sitemapindex|urlset)/i.test(xml)) continue;

    const locs = [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
    let urls = [];
    if (/<sitemapindex/i.test(xml)) {
      // サイトマップインデックス: 子サイトマップを順に取得
      for (const child of locs) {
        const childPath = toSameOriginPath(child, base);
        if (childPath === null) continue;
        const childXml = await fetchText(`${base}${childPath}`, headers);
        if (!childXml) continue;
        urls.push(...[...childXml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]));
        if (urls.length >= limit) break;
      }
    } else {
      urls = locs;
    }
    const paths = [];
    for (const u of urls) {
      const p = toSameOriginPath(u, base);
      if (p !== null && !isExcludedPath(p)) paths.push(p);
      if (paths.length >= limit) break;
    }
    if (paths.length > 0) return paths;
  }
  return [];
}

/** HTML から同一サイト内のリンク (パス) を抽出する */
export function extractLinks(body, base) {
  const found = [];
  for (const m of body.matchAll(/href="([^"#]+)"/g)) {
    let href = m[1].replace(/&amp;/g, '&');
    const path = toSameOriginPath(href, base);
    if (path === null || isExcludedPath(path)) continue;
    found.push(path);
  }
  return found;
}

/** 同一オリジンの URL をパスに変換する。別オリジン等は null */
function toSameOriginPath(href, base) {
  if (href.startsWith(base)) href = href.slice(base.length) || '/';
  if (/^https?:\/\//.test(href) || href.startsWith('//')) return null;
  if (!href.startsWith('/')) return null;
  return href;
}

function isExcludedPath(path) {
  if (/^\/(wp-admin|wp-login|wp-json|wp-includes|wp-content|xmlrpc|cgi-bin)/.test(path)) return true;
  if (/\.(css|js|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot|pdf|zip|mp4|mp3|xml)(\?|$)/i.test(path)) return true;
  if (/feed=|\/feed\/?$|\/embed\/?$|replytocom=|\?attachment_id=/.test(path)) return true;
  if (/(wp-checkup-probe|rest_route=)/.test(path)) return true;
  return false;
}

async function fetchText(url, headers = {}) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
    if (res.status !== 200) return null;
    return await res.text();
  } catch {
    return null;
  }
}

/** 1 ページ取得して PHP エラーの痕跡をスキャンする */
export async function fetchAndScan(fullUrl, path, headers = {}) {
  const page = { url: path, status: null, issues: [] };
  let body = '';
  // 一時的な接続断・502 に備えてリトライする
  const MAX_ATTEMPTS = 3;
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(fullUrl, { headers, signal: AbortSignal.timeout(60000) });
      if ((res.status === 502 || res.status === 503) && attempt < MAX_ATTEMPTS) {
        lastError = new Error(`HTTP ${res.status}`);
        await sleep(2000);
        continue;
      }
      page.status = res.status;
      body = await res.text();
      lastError = null;
      break;
    } catch (e) {
      lastError = e;
      if (attempt < MAX_ATTEMPTS) await sleep(2000);
    }
  }
  if (lastError) {
    page.issues.push({
      severity: 'error',
      kind: 'http',
      url: path,
      message: `取得失敗 (${MAX_ATTEMPTS} 回試行): ${lastError.message}`,
    });
    return { page, body: '' };
  }

  if (page.status >= 500) {
    page.issues.push({ severity: 'error', kind: 'http', url: path, message: `HTTP ${page.status}` });
    // 原因調査用に応答本文の先頭を残す
    page.bodySnippet = body.slice(0, 600);
  }

  const seen = new Set();
  for (const { re, severity } of ERROR_PATTERNS) {
    re.lastIndex = 0;
    for (const m of body.matchAll(re)) {
      const message = `${m[1]}${m[2] ? ': ' + m[2].trim() : ''}`.slice(0, 500);
      const key = `${severity}:${message}`;
      if (seen.has(key)) continue;
      seen.add(key);
      page.issues.push({ severity, kind: 'php', url: path, message });
    }
  }
  return { page, body };
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
