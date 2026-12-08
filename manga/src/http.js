/**
 * HTTP 层：响应构造 + 上游请求小工具
 *
 * 从 index.js 拆出来的第一块（2026-12-08）。这一层被每个接口用到，但自身不认业务：
 * 只负责「JSON/HTML 怎么回得安全」「上游卡住时怎么超时」「并发闸门」。
 * 拆开之后 index.js 才读得动，也才能单独验证 CSP 与安全头。
 */

import { SOURCES } from './sources.js';

/** 全站通用的安全响应头：不猜内容类型、不把地址（含令牌/图床地址）带给外站 */
export const SEC_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/** 「图片直连」实验（阅读器里 ?direct=1 或设置面板切换）会让 <img src> 直接指到图床域名，
 *  CSP 必须放行，否则图片全被拦成空白——在浏览器里看起来就像「图床挂了」。
 *  白名单从 SOURCES.imgHosts 生成，不手写第二份：加源时漏同步这里，直连会静默失效。
 *  裸域和 *.子域各写一条：CSP 的通配符不覆盖裸域本身。 */
const IMG_CSP_HOSTS = [
  ...new Set(
    Object.values(SOURCES).flatMap((s) =>
      (s.imgHosts || []).flatMap((h) => ['https://' + h, 'https://*.' + h])
    )
  ),
].join(' ');

/** 页面专用 CSP：整站没有外链资源，全部收在本源内。
 *  style/script 需要 unsafe-inline（页面是单文件内联写法，暂无构建步骤）；
 *  img-src 额外放 blob:——书架分享图是 canvas.toBlob 出来的，预览必须用 blob URL，
 *  不然会被拦成空白图（blob: 只能由本站脚本创建，不引入外部来源）。
 *  另外放行各源图床（IMG_CSP_HOSTS），供「图片直连」实验用；默认线路仍走本站 /img。
 *  frame-ancestors/base-uri/form-action 收紧，防止被别站嵌框或改 base。 */
export const PAGE_CSP =
  "default-src 'self'; " +
  "img-src 'self' data: blob:" + (IMG_CSP_HOSTS ? ' ' + IMG_CSP_HOSTS : '') + "; " +
  "style-src 'self' 'unsafe-inline'; " +
  // Cloudflare 的 Web Analytics 由边缘自动注入一段 beacon 脚本，不放行就每次都在
  // 控制台留一条红色 CSP 报错——读者看到只会以为站坏了，属于纯噪音。
  "script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com; " +
  "connect-src 'self' https://cloudflareinsights.com; " +
  "manifest-src 'self'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'none'; " +
  "form-action 'self'";

/* 上游请求超时：源站/图床卡住时，别把整个请求拖到 Workers 的 30 秒上限 */
export const SOURCE_TIMEOUT = 12000; // 目录 / 章节 / 更新榜

/** 带超时的 fetch。超时会抛 err.timeout = true，上层据此区分「超时」和「连不上」
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {number} [ms]
 * @returns {Promise<Response>}
 */
export async function fetchT(url, init = {}, ms = SOURCE_TIMEOUT) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    if (ctrl.signal.aborted) {
      const err = new Error(`请求超时（${Math.round(ms / 1000)} 秒）`);
      err.timeout = true;
      err.detail = String((e && e.message) || e);
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 并发闸门：一次最多跑 n 个，其余排队。
 *  更新检查一轮要问 30 部，全放出去会同时拉起 30 个请求 + 30 份大页面文本（内存和正则 CPU 都是尖峰），
 *  源站看着也像被扫描。串行又太慢，所以取一个折中窗口。
 * @template T, R
 * @param {T[]} list
 * @param {number} n
 * @param {(item: T, i: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(list, n, fn) {
  const out = new Array(list.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(n, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** @param {unknown} data @param {number} [status] @returns {Response} */
export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      // SW 用它判断缓存新不新：Date 头是运行时补的，缺了会误判成永远过期
      'x-sw-time': String(Date.now()),
      ...SEC_HEADERS,
    },
  });
}

/** @param {string} body @param {number} [status] @param {Record<string, string>} [extra] @returns {Response} */
export function html(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': PAGE_CSP,
      ...SEC_HEADERS,
      ...extra,
    },
  });
}
