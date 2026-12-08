/**
 * manga —— 自用漫画阅读站后端
 *
 * 职责边界（每个 handler 只干一件事）：
 *   /api/comic    解析漫画详情页 → 标题 / 作者 / 章节列表（按章号清洗去重）
 *   /api/chapter  解析章节页 → 图片地址数组
 *   /api/search   搜索；不传 src 时同时搜所有源（聚合）
 *   /api/updates  书架更新检查：批量回「最大话号 + 话数」（结果边缘缓存 15 分钟）
 *   /api/recent   全站最近更新榜：读 Cron 每 10 分钟写好的 KV 快照（各源兜底沿用旧数据）
 *   /img          代理图片（补 Referer 绕防盗链 + 边缘缓存）
 *   /api/ping     健康检查
 *
 * 不存图：这是一个「透传 + 缓存」的 Worker。图片只在 Cloudflare 边缘缓存里短暂停留，
 * 不进入任何持久存储。唯一落 KV 的是「章节图片清单」（URL 数组，30 天），用于源站抖动/
 * 下线时还能翻已经取过的章节——清单里没有图片本身，图片仍从源站 CDN 取。
 *
 * 安全：
 *   1. 全站需要 SITE_TOKEN（cookie 或 ?t=），否则 403。
 *   2. 图片代理只允许各源声明的图床域名，避免变成公开代理。
 *   3. 解密密钥存在 secret 里，不写进代码。
 */

import PAGE from './page.html';
import SW from './sw.txt';
// iOS 加到主屏用的是 PNG（不认 SVG），这张是从 ICON 那张 SVG 渲染出来的 180×180
import ICON180 from './icon-180.png';
import { RULES, escapeRe, unesc, pick, parseSearchByRule, parseWmanhuaChapters } from './rules.js';
// UA 放在共享模块里：规则文件（rules.js）里的钩子也可能要用（详见 ua.js 顶部注释）
import { UA } from './ua.js';
import { cleanChapters, makeNumberer, PARSER_SIG } from './chapters.js';
import { clusterByTitle, relevance, RELEVANT_FLOOR, FILTER_TRIGGER } from './titles.js';
import { SOURCES } from './sources.js';
import { makeSyncTools } from './sync.js';
import { cacheGet, cachePut, refreshLater, STALE_TTL } from './cache.js';
import { chStoreKey, packChapter, unpackChapter, CH_STORE_TTL } from './chstore.js';

/* ---------- 静态资源 ---------- */

const MANIFEST = {
  name: '漫栈',
  short_name: '漫栈',
  description: '自用漫画书架，聚合多个源，追更与阅读进度都在本地',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#070a14',
  theme_color: '#070a14',
  icons: [
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: '/icon-180.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
  ],
};

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="#5eead4"/><stop offset="1" stop-color="#a78bfa"/>
</linearGradient></defs>
<rect width="512" height="512" rx="110" fill="#0a0f1e"/>
<rect x="104" y="152" width="72" height="228" rx="20" fill="none" stroke="#5eead4" stroke-width="22"/>
<rect x="208" y="128" width="72" height="252" rx="20" fill="none" stroke="#a78bfa" stroke-width="22"/>
<rect x="312" y="168" width="96" height="212" rx="24" fill="url(#g)"/>
</svg>`;

const unlockPage = (err = '') => `<!DOCTYPE html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>需要令牌</title>
<style>
html,body{height:100%;margin:0;background:#070a14;color:#f2f6ff;
  font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.box{max-width:360px;margin:0 auto;padding:22vh 24px 0;text-align:center}
h1{font-size:17px;font-weight:600;margin:0 0 6px}
p{color:#93a0b8;font-size:13px;margin:0 0 22px}
p.err{color:#ff9a9a;margin:14px 0 0}
form{display:flex;gap:8px}
input{flex:1;min-width:0;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.12);
  border-radius:12px;padding:10px 12px;color:inherit;font:inherit;outline:none}
input:focus{border-color:rgba(94,234,212,.55);box-shadow:0 0 0 3px rgba(94,234,212,.12)}
button{background:linear-gradient(135deg,#5eead4,#a78bfa);border:0;border-radius:12px;padding:10px 18px;
  color:#04131a;font:inherit;font-weight:700;cursor:pointer}
</style></head><body><div class="box">
<h1>需要访问令牌</h1>
<p>这是自用站点，输入令牌后浏览器会记住一年。</p>
<form method="post" action="/unlock">
  <input type="password" name="t" placeholder="SITE_TOKEN" autofocus autocomplete="off">
  <button type="submit">进入</button>
</form>
${err ? `<p class="err">${err}</p>` : ''}
</div></body></html>`;

/* ---------- 源配置 ----------
 * 清单在 src/sources.js（前端也 import 同一个文件，全站只有这一份）。
 * 这里不再手写第二份：曾经前后端各写一遍，漏改前端时后端能搜到、点进去却报
 * 「没认出这是哪个受支持源的地址」。tools/check-sources.mjs 会拦住回退。
 */

// 多设备同步：历史文档里没写源的旧条目已经无法判定来源（以前默认是漫士多，已下线）。
// 这里用一个「一定不认识」的占位符，让 cleanSyncDoc 把它们丢掉——
// 宁可少同步一条，也不能错记成别的源（各源 ID 体系不同，记错了点进去就是另一本书）。
const DEFAULT_SRC = 'unknown';

// 同步文档的清洗/合并规则放在 sync.js，这里把「认识的源」注入进去
const { cleanSyncDoc, mergeSyncDocs, syncDocEqual } = makeSyncTools({
  isKnownSrc: (s) => !!SOURCES[s],
  defaultSrc: DEFAULT_SRC,
});

/* ---------- 站点解析规则 ----------
 * 加一个新源 = src/sources.js 里填元数据 + 这里填一份规则，**不用再写解析函数**。
 * 只有站点结构特别怪的时候，才通过 numberer（章号换算）、chapters(函数)、
 * searchInit（非 GET 的搜索）这几个钩子补充。
 *
 * 字段说明：
 *   paths.comic(id)            目录页地址
 *   paths.chapter(id, comicId) 章节页地址（第二个参数给需要带漫画 id 的站）
 *   paths.search(q)            搜索地址
 *   paths.searchInit(q)        非 GET 搜索的请求参数；不写就是普通 GET
 *   comic.title/author/cover   从目录页取字段的正则：有捕获组取第 1 组，没有就取整段
 *   comic.authorCut            作者字段里要切掉的尾巴（如「 图：xxx」）
 *   comic.chapters             章节链接正则，捕获组 1 = 章节 id，2 = 章节名
 *                              （需要漫画 id 参与时可以写 (ctx) => RegExp）
 *   comic.pageOrder            'desc' 页面是新→旧（默认）／'asc' 旧→新
 *   comic.merge                按章号合并重复条目（源站重复上传时必须开）
 *   comic.numberer             'chapNo' 通用章号（默认）／'ycymhVol' 卷号换算成全局话号
 *   comic.latest               'last-chapter' 用最后一话名当「最近更新」
 *   chapter.title/params       章节页取标题、取加密参数的正则
 *   chapter.titleFromDoc       取不到标题时退回 <title> 的第一段
 *   chapter.prev/next          「上一章/下一章」这两个字，用来找它前面最近的章节链接
 *   search.item                搜索页按什么切卡片（正则）
 *   search.require             卡片必须命中的特征，不中直接丢（区分结果和侧栏）
 *   search.id/cover/title/author/latest  卡片内取值正则
 *   search.coverMust           封面地址必须命中的特征，用来过滤占位图
 *   paths.recent               该源的「最近更新」列表页地址
 *   recent.*                   同 search.* 的卡片解析规则；另可写 time 取「X分钟前更新」
 */

/* ---------- 缓存版本 ----------
 * 解析规则一改，缓存里的旧结果可能就解析不出来了。以前靠手改 v1/v2/v3，容易漏；
 * 这里把 RULES 的形态（正则、函数源码）算成短哈希拼进缓存键，规则一变自动失效。
 * 图片是内容寻址的，只跟 CACHE_FORMAT 走，不随规则刷新，免得每次改规则全量回源。
 */
const CACHE_FORMAT = 3;
let cacheTagPromise = null;

function rulesShape(node, path, out) {
  if (node instanceof RegExp) out.push(`${path}=/${node.source}/${node.flags}`);
  else if (typeof node === 'function') out.push(`${path}=${String(node)}`);
  else if (Array.isArray(node)) node.forEach((x, i) => rulesShape(x, `${path}[${i}]`, out));
  else if (node && typeof node === 'object') {
    for (const k of Object.keys(node).sort()) rulesShape(node[k], `${path}.${k}`, out);
  } else out.push(`${path}=${String(node)}`);
}

async function computeCacheTag() {
  const parts = [];
  rulesShape(RULES, 'rules', parts);
  const buf = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`f${CACHE_FORMAT}\n${PARSER_SIG}\n${parts.join('\n')}`)
  );
  const hash = [...new Uint8Array(buf)].slice(0, 4).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `f${CACHE_FORMAT}-${hash}`;
}

function cacheTag() {
  if (!cacheTagPromise) cacheTagPromise = computeCacheTag();
  return cacheTagPromise;
}

const getRule = (src) => RULES[src.kind] || RULES[src.key] || RULES[DEFAULT_SRC];
const pathsOf = (src) => getRule(src).paths || RULES[DEFAULT_SRC].paths;

/** 取 src 参数：没写就用默认源；写了但不认识返回 null。
 *  以前打错一个字（?src=msdd）会静默返回漫士多的数据，看着像"搜到了"，很难发现。 */
function pickSource(url) {
  const k = (url.searchParams.get('src') || '').trim().toLowerCase();
  if (!k) return SOURCES[DEFAULT_SRC];
  return SOURCES[k] || null;
}

/** 参数里写了 src 但不存在时的统一回应 */
function badSrc(url) {
  return json(
    {
      error: 'bad_src',
      src: (url.searchParams.get('src') || '').slice(0, 20),
      hint: `没有这个源，可用：${Object.keys(SOURCES).join(' / ')}`,
    },
    400
  );
}

/* ---------- 小工具 ---------- */

/** 全站通用的安全响应头：不猜内容类型、不把地址（含令牌/图床地址）带给外站 */
const SEC_HEADERS = {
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
const PAGE_CSP =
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
const SOURCE_TIMEOUT = 12000; // 目录 / 章节 / 更新榜
// 聚合搜索：各源并发、各自超时，慢源不影响别的源返回。
// 曾经是 8s，但漫画1234 在晚高峰会抖到 8~20s（首页甚至整分钟不回），
// 8s 会把本来能成的请求砍掉，搜索直接一片红。放到 12s 与目录页一致，
// 仍远低于 Workers 30s 的墙钟上限。
const SEARCH_TIMEOUT = 12000;
const IMAGE_TIMEOUT = 15000; // 图片（图床偶尔很慢，给宽一点）

/** 带超时的 fetch。超时会抛 err.timeout = true，上层据此区分「超时」和「连不上」 */
async function fetchT(url, init = {}, ms = SOURCE_TIMEOUT) {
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

/* ---------- 服务端响应缓存（目录 / 章节） ----------
 * 读写和「过期后先给旧的、后台刷新」的判定都在 cache.js；这里只放各接口的 TTL。
 */
const COMIC_TTL = 600; // 目录 10 分钟（过期后 6 小时内先给旧的、后台刷新）
const CHAPTER_TTL = 1800; // 章节图片清单 30 分钟（不做 SWR：条目仍然 30 分钟就过期）

/* ---------- 章节清单的持久层（KV，30 天） ----------
 * 边缘缓存只有 30 分钟，源站一抖就什么都读不到；KV 这层让「已经取过的章节」在源站挂掉时
 * 还能翻。读写形状校验都在 chstore.js，这里只负责通道（用 FEED 那个 namespace）。
 */
async function kvGetChapter(env, key) {
  if (!env || !env.FEED) return null;
  try {
    return unpackChapter(await env.FEED.get(key, 'json'));
  } catch {
    return null; // KV 读失败等同于没存过，回源即可
  }
}

function kvPutChapter(env, ctx, key, payload) {
  if (!env || !env.FEED || !ctx || !ctx.waitUntil || !payload) return;
  ctx.waitUntil(
    env.FEED.put(key, JSON.stringify(payload), { expirationTtl: CH_STORE_TTL }).catch(() => {})
  );
}

/** 章节响应统一从这里出：图片地址在出站时才换成 /img 代理路径，KV 里存的始终是源站原图。 */
function chapterPayload(src, id, got, cacheState, extra) {
  const out = json({
    ok: true,
    src: src.key,
    chapterId: id,
    title: got.title || '',
    prev: null,
    next: null,
    count: got.images.length,
    images: got.images.map(imgPath),
    ...(extra || {}),
  });
  out.headers.set('x-cache', cacheState);
  // 别让浏览器按缓存这份 JSON：清单可能来自 KV，前端按需自己决定要不要 fresh
  out.headers.set('cache-control', 'no-store');
  return out;
}

/** 并发闸门：一次最多跑 n 个，其余排队。
 *  更新检查一轮要问 30 部，全放出去会同时拉起 30 个请求 + 30 份大页面文本（内存和正则 CPU 都是尖峰），
 *  源站看着也像被扫描。串行又太慢，所以取一个折中窗口。 */
async function mapLimit(list, n, fn) {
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

function json(data, status = 200) {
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

function html(body, status = 200, extra = {}) {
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

/* ---------- 鉴权 ----------
 * cookie 不再直接存令牌，而是「过期时间.HMAC 签名」的会话串：
 *   - 令牌只在 ?t= 首次解锁时出现一次，随后立刻 302 掉，地址栏/历史里不留
 *   - 换掉 SITE_TOKEN 等于让所有设备的会话立刻失效
 *   - cookie 里没有明文密码，单台设备泄露也只是这一条会话
 */
const SESSION_TTL = 180 * 24 * 3600; // 秒
// __Host- 前缀：浏览器强制要求 Secure + Path=/ 且不带 Domain，别的子域写不进同名 cookie。
// 老版本用的是 mk=（没有前缀），authState 会把它换发成新的，登录状态不会丢。
const COOKIE = '__Host-mk';
const AUTH_FAIL_LIMIT = 40; // 同一 IP 每 10 分钟允许的失败次数
const AUTH_FAIL_TTL = 600;

let sessionKeyCache = null; // { token, promise }

function sessionKey(env) {
  const token = env.SITE_TOKEN || '';
  if (!sessionKeyCache || sessionKeyCache.token !== token) {
    const promise = crypto.subtle
      .digest('SHA-256', new TextEncoder().encode('manga-session:' + token))
      .then((raw) => crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']));
    sessionKeyCache = { token, promise };
  }
  return sessionKeyCache.promise;
}

const b64u = (buf) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function makeSession(env) {
  const exp = Date.now() + SESSION_TTL * 1000;
  const sig = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode(String(exp)));
  return `${exp}.${b64u(sig)}`;
}

async function sessionOk(env, value) {
  const [exp, sig] = String(value || '').split('.');
  if (!/^\d{10,}$/.test(exp) || !sig) return false;
  if (Number(exp) < Date.now()) return false;
  try {
    return await crypto.subtle.verify('HMAC', await sessionKey(env), unb64u(sig), new TextEncoder().encode(exp));
  } catch {
    return false;
  }
}

/** 令牌先各自哈希再逐字节比，避免按字符提前返回泄露前缀 */
async function tokenEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(/;\s*/)) {
    if (part.startsWith(name + '=')) return part.slice(name.length + 1);
  }
  return '';
}

/** 校验顺序：签名会话 → 老版本 cookie（自动换发）→ 首次 ?t= */
async function authState(request, url, env) {
  const cookie = readCookie(request, COOKIE);
  if (cookie && (await sessionOk(env, cookie))) return { ok: true, upgrade: false };
  // 老的 mk=（签名会话或更早的明文令牌）：还认，但这次响应里换发 __Host- 版本
  const legacy = readCookie(request, 'mk');
  if (legacy && (await sessionOk(env, legacy))) return { ok: true, upgrade: true };
  if (env.SITE_TOKEN && (await tokenEq(cookie || legacy, env.SITE_TOKEN))) return { ok: true, upgrade: true };
  const q = url.searchParams.get('t');
  if (env.SITE_TOKEN && q && (await tokenEq(q, env.SITE_TOKEN))) return { ok: true, upgrade: true };
  return { ok: false, upgrade: false };
}

const sessionCookie = (value) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`;

/** 只对「鉴权失败」计数：正常浏览完全不受影响；同 IP 10 分钟失败太多次直接 429 */
async function authThrottled(request) {
  const ip = request.headers.get('cf-connecting-ip') || '';
  if (!ip) return false;
  const k = new Request(`https://manga-cache.internal/afail?v1&ip=${encodeURIComponent(ip)}`);
  const hit = await caches.default.match(k);
  let n = 0;
  if (hit) {
    try {
      n = (await hit.json()).n || 0;
    } catch {
      n = 0;
    }
  }
  if (n >= AUTH_FAIL_LIMIT) return true;
  await caches.default.put(
    k,
    new Response(JSON.stringify({ n: n + 1 }), {
      headers: { 'content-type': 'application/json', 'cache-control': `max-age=${AUTH_FAIL_TTL}` },
    })
  );
  return false;
}

/* ---------- 源站请求 ---------- */

async function fetchSource(src, path, init) {
  // init 里可以带 timeout（毫秒）覆盖默认值，其余字段原样透传给 fetch
  const { timeout, ...rest } = init || {};
  return fetchT(
    src.origin + path,
    {
      ...rest,
      headers: {
        'user-agent': UA,
        referer: src.referer,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...((init && init.headers) || {}),
      },
      redirect: 'follow',
    },
    timeout || SOURCE_TIMEOUT
  );
}

/** 同样的兼容处理：连接层失败（DNS/超时/被拒）也变成结构化错误，
 *  上层一看就知道「是源站连不上 / 太久没响应」，而不是笼统的 internal 500 */
async function fetchSourceSafe(src, path, init) {
  try {
    return await fetchSource(src, path, init);
  } catch (e) {
    const detail = String((e && (e.detail || e.message)) || e);
    const timeout = !!(e && e.timeout);
    const err = new Error(`${src.label}${timeout ? '响应超时' : '连不上'}`);
    err.fail = {
      ok: false,
      src: src.key,
      label: src.label,
      error: timeout ? 'source_timeout' : 'source_unreachable',
      hint: timeout
        ? `${src.label}超过 ${Math.round(SOURCE_TIMEOUT / 1000)} 秒没有响应，过一会儿再试，或换个源。`
        : `${src.label}连不上（连接层失败）。可能是源站宕机，也可能是本站出口被拒，过一会儿再试。`,
      detail,
    };
    throw err;
  }
}

const comicPath = (src, id) => pathsOf(src).comic(id);
const chapterPath = (src, id, comicId) => pathsOf(src).chapter(id, comicId);
const searchPath = (src, q) => pathsOf(src).search(q);

/** 搜索请求参数：普通站是 GET（返回 undefined）；写了 searchInit 的源走它给的方法和参数 */
function searchRequest(src, q) {
  const p = pathsOf(src);
  return p.searchInit ? p.searchInit(q) : undefined;
}

/* ---------- 源站故障分类 ----------
 * 源站出问题时，别让前端只看到「HTTP 502」。把状态码翻译成四种人话，
 * 因为处理方式完全不同：被拦了要换源，宕机了只要等，改版了要改规则。
 */
function sourceFailure(src, status) {
  const base = { ok: false, src: src.key, label: src.label, upstream: status };
  if (status === 403 || status === 451) {
    return {
      ...base,
      error: 'source_blocked',
      hint: `${src.label}拦住了本站的请求（HTTP ${status}）。这类站常按机房 IP 做限制，跟你没关系；过一阵或换个源再试。`,
    };
  }
  if (status === 429) {
    return {
      ...base,
      error: 'source_throttled',
      hint: `${src.label}正在限流（HTTP 429），过几分钟再看。`,
    };
  }
  if (status >= 500) {
    return {
      ...base,
      error: 'source_down',
      hint: `${src.label}自己出问题了（HTTP ${status}），不是本站的毛病，晚点再试。`,
    };
  }
  return { ...base, error: 'source_failed', hint: `${src.label}返回了 HTTP ${status}。` };
}

/* ---------- 源健康度 ----------
 * 每次真实请求的结果记一笔（Cache API，5 分钟自动过期），/api/sources 汇总给前端。
 * 目的只有一个：让你一眼看出「哪个源现在不能用、为什么」，而不是对着空白页猜。
 * 注意这只是「最近一次请求的结果」，不是主动探测——没人用就不会有记录（state: unknown）。
 */
const HEALTH_TTL = 300;

/** 能力维度：同一站点经常是「搜索被限流但目录和图片都正常」，
 *  所以健康度必须分项记，不能一锅端，否则提示会吓人。 */
const HEALTH_OPS = ['comic', 'chapter', 'search', 'recent'];
const OP_LABEL = { comic: '目录', chapter: '阅读', search: '搜索', recent: '更新榜' };
const SEVERITY = {
  source_blocked: 5,
  source_down: 4,
  source_unreachable: 4,
  source_throttled: 3,
  source_changed: 2,
  source_failed: 2, // 403/429/5xx 以外的状态码：源站的真实故障，别当成 unknown 吞掉
  ok: 0,
  unknown: -1,
};

const healthKey = (src, op) =>
  new Request(`https://manga-cache.internal/health?v2&src=${src.key}&op=${op}`);

async function markHealth(src, op, state, detail) {
  try {
    const key = healthKey(src, op);
    // 只在「确实从源站拿到内容」或「确实失败」时写一条。
    // 404（作品下架）由调用方跳过，不在这里记：它不是故障，也不是「源站能用」的证据。
    // 以前这里有一层「ok 不覆盖故障」的粘性逻辑，结果是成功永远洗不掉失败，
    // 只能等 300 秒 TTL 自然过期 —— 源站恢复了还在报错。
    await caches.default.put(
      key,
      new Response(JSON.stringify({ state, detail: detail || '', ts: Date.now() }), {
        headers: { 'content-type': 'application/json', 'cache-control': `max-age=${HEALTH_TTL}` },
      })
    );
  } catch {
    /* 记录失败不影响主流程 */
  }
}

async function readHealth(src) {
  const out = {};
  for (const op of HEALTH_OPS) {
    try {
      const hit = await caches.default.match(healthKey(src, op));
      out[op] = hit ? await hit.json() : null;
    } catch {
      out[op] = null;
    }
  }
  return out;
}

/* ---------- 解析执行器（规则驱动，所有源共用这一套） ---------- */

/** 克隆成带 g 的正则，避免复用同一个 RegExp 对象时 lastIndex 互相干扰 */
function globalRe(re) {
  if (!re) return null;
  return re.global ? new RegExp(re.source, re.flags) : new RegExp(re.source, re.flags + 'g');
}

function parseComicByRule(text, rule, opts = {}) {
  const r = rule.comic || {};

  const entries = [];
  const seen = new Set();
  const linkRe = typeof r.chapters === 'function' ? r.chapters(opts) : r.chapters;
  const re = globalRe(linkRe);
  if (re) {
    for (const m of text.matchAll(re)) {
      const id = m[1];
      const name = unesc(String(m[2] || '').trim());
      if (!id || seen.has(id)) continue;
      seen.add(id);
      entries.push({ id, name });
    }
  }

  // 页面上可能是「新→旧」，阅读器要「旧→新」，翻到最后一话才能接上更新
  const ordered = r.pageOrder === 'asc' ? entries : entries.slice().reverse();

  const numberer = makeNumberer(r.numberer, entries.map((e) => e.name));
  const chapters = r.merge
    ? cleanChapters(ordered, 3, numberer)
    : ordered.map((c) => ({ id: c.id, alt: [], name: c.name, no: numberer(c.name) }));

  let author = unesc(pick(text, r.author));
  if (r.authorCut) author = author.split(r.authorCut)[0].trim();

  const latest =
    r.latest === 'last-chapter'
      ? chapters.length
        ? chapters[chapters.length - 1].name
        : ''
      : unesc(pick(text, r.latest));

  return {
    title: unesc(pick(text, r.title)),
    author,
    // 有些站（漫画1234）的封面地址里带 &amp;，代理取图前必须还原成 &
    cover: unesc(pick(text, r.cover)),
    latest,
    total: chapters.length,
    rawCount: entries.length,
    chapters,
  };
}

const parseComic = (src, text, id) => parseComicByRule(text, getRule(src), { comicId: id });

/**
 * W漫画的目录：详情页只嵌了最新 12 话，全量要再 POST 一次 /comic/<id>（返回 JSON）。
 * 接口失败就整条失败，**不降级成那 12 条**——否则用户会以为这本书只有 12 话，
 * 比报错更糟。标题/作者/封面仍然从详情页取。
 */
async function parseWmanhuaComic(src, text, id) {
  const rule = getRule(src);
  const res = await fetchSourceSafe(src, rule.paths.chaptersApi(id), { method: 'POST' });
  if (!res.ok) {
    const err = new Error(`章节接口 HTTP ${res.status}`);
    err.fail = sourceFailure(src, res.status);
    throw err;
  }
  const got = parseWmanhuaChapters(await res.text());
  // 详情页只用来取标题/作者/封面，chapters 传 null 免得白解析那 12 条
  const meta = parseComicByRule(text, { ...rule, comic: { ...rule.comic, chapters: null } }, { comicId: id });
  const chapters = got.chapters;
  return {
    ...meta,
    chapters,
    total: chapters.length,
    rawCount: got.count,
    // 接口是旧→新，最后一话就是最新话
    latest: chapters.length ? chapters[chapters.length - 1].name : meta.latest,
  };
}

const parseSearch = (src, text) => parseSearchByRule(text, getRule(src));

/* ---------- 图片代理 ---------- */

// 图片地址统一走本地代理；带版本号是为了绕开浏览器里已缓存（immutable 一年）的旧错误图
const IMG_VER = '2';
const imgPath = (u) => '/img?u=' + encodeURIComponent(u) + '&v=' + IMG_VER;

function hostAllowed(target, env) {
  const list = (env.ALLOWED_IMG_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const s of Object.values(SOURCES)) list.push(...s.imgHosts);
  const host = target.hostname.toLowerCase();
  return list.some((h) => host === h || host.endsWith('.' + h));
}

/** 图片 CDN 属于哪个源，就用那个源的 Referer（防盗链是逐站校验的）。
 *  返回空字符串表示「故意不带 Referer」，给以后可能出现的「带 Referer 反而给占位图」的图床留口子；
 *  ALLOWED_IMG_HOSTS 里那些不属于任何源的额外主机会落到这条兜底上。 */
function refererFor(target, env) {
  const host = target.hostname.toLowerCase();
  for (const s of Object.values(SOURCES)) {
    if (s.imgHosts.some((h) => host === h || host.endsWith('.' + h))) return s.referer ?? '';
  }
  return env.IMG_REFERER || '';
}

/** 图片缓存键版本：只跟缓存格式走，不随解析规则刷新（否则改一次规则全部图重下） */
const IMG_CACHE_VER = `i${CACHE_FORMAT}`;

/** 页面里的 __PSIG__ 换成当前解析指纹：前端据此判断「浏览器里那批目录缓存是不是上一版解析的」。
 *  页面每次都向服务端确认，所以它总能把最新指纹带到客户端，
 *  不用等 Service Worker 自己更新（实测浏览器要两次刷新才换新 SW）。
 *  确认的代价用 ETag 压到最小：没变回 304（几百字节），变了才传整页。 */
const PAGE_WITH_SIG = PAGE.split('__PSIG__').join(PARSER_SIG);

/* 页面壳可以缓存，但必须每次协商（no-cache）。
 * 以前是 no-store：每次导航都要重下整页（brotli 后约 29KB），移动数据下白花流量。
 * 页面里没有任何用户数据（数据全走 /api），所以「缓存 + 协商」是安全的；
 * 而「每次导航都由服务端确认指纹」这个前提没变 —— 这也是不能改成
 * Service Worker 先给缓存壳的原因：那会让上一版指纹多活一次，
 * 该失效的目录缓存不会失效（就是当初「少了一整季」那个 bug 的形状）。 */
const PAGE_CACHE = 'private, no-cache';
let pageTagPromise = null;
/** 页面内容的短哈希，用作 ETag。一个 isolate 内只算一次 */
function pageTag() {
  if (!pageTagPromise) {
    pageTagPromise = crypto.subtle
      .digest('SHA-256', new TextEncoder().encode(PAGE_WITH_SIG))
      .then((buf) => '"' + [...new Uint8Array(buf)].slice(0, 10)
        .map((b) => b.toString(16).padStart(2, '0')).join('') + '"');
  }
  return pageTagPromise;
}

/** 图片请求头：Referer 按源的策略给，空字符串表示故意不带（见 refererFor）。
 *  withRef=false 用于「带外站 Referer 反而被拒」的图床：去掉 Referer 重试一次。 */
function imgHeaders(target, env, withRef = true) {
  const headers = {
    'user-agent': UA,
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
  const ref = withRef ? refererFor(target, env) : '';
  if (ref) headers.referer = ref;
  return headers;
}

/* 图片探测：只问上游「现在什么情况」，不下载整图。
 * 边缘缓存命中就直接说命中——命中还黑，那是前端的事了，跟图床无关。 */
async function probeImage(url, env) {
  const raw = url.searchParams.get('u');
  if (!raw) return json({ error: 'missing_u' }, 400);
  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: 'bad_url' }, 400);
  }
  if (!/^https?:$/.test(target.protocol) || !hostAllowed(target, env)) {
    return json({ error: 'host_not_allowed', host: target.hostname }, 403);
  }

  const keyUrl = new URL(target.toString());
  keyUrl.searchParams.set('_cv', IMG_CACHE_VER);
  const hit = await caches.default.match(new Request(keyUrl.toString()));
  const edge = hit
    ? { cached: true, bytes: Number(hit.headers.get('content-length')) || null }
    : { cached: false };

  const t0 = Date.now();
  const out = { target: target.toString(), edge, via: 'HEAD', status: 0, type: '', ms: 0 };
  try {
    let res = await fetchT(target.toString(), { method: 'HEAD', headers: imgHeaders(target, env) }, 8000);
    // 有些图床不认 HEAD（405/501），退一步只取第一个字节，靠 Range 拿响应头
    if (res.status === 405 || res.status === 501) {
      out.via = 'range';
      res = await fetchT(
        target.toString(),
        { headers: { ...imgHeaders(target, env), range: 'bytes=0-0' } },
        8000
      );
    }
    out.status = res.status;
    out.type = res.headers.get('content-type') || '';
    out.ms = Date.now() - t0;
    out.final = res.url && res.url !== target.toString() ? res.url : undefined;
    out.hotlink = out.final ? /\/link\/link\.webp$/i.test(new URL(out.final).pathname) : false;
  } catch (e) {
    out.ms = Date.now() - t0;
    out.error = e.timeout ? '超时（8 秒内上游没回响应头）' : String((e && e.message) || e);
  }
  return json(out);
}

async function proxyImage(url, request, env, ctx) {
  const raw = url.searchParams.get('u');
  if (!raw) return json({ error: 'missing_u' }, 400);

  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: 'bad_url' }, 400);
  }
  // 两个源的图床都有 http 的老图；浏览器看到的是本站的 https 地址，不会混用内容
  if (!/^https?:$/.test(target.protocol) || !hostAllowed(target, env)) {
    return json({ error: 'host_not_allowed', host: target.hostname }, 403);
  }
  // 只允许默认端口（80/443）：别让人拿这台 Worker 去戳别人主机上的其它服务
  if (target.port && target.port !== '80' && target.port !== '443') {
    return json({ error: 'bad_port', host: target.hostname, port: target.port }, 400);
  }

  // 缓存键用「规范化后的图片地址」，避免别人用不同 query 打穿缓存
  const keyUrl = new URL(target.toString());
  keyUrl.searchParams.set('_cv', IMG_CACHE_VER);
  const cacheKey = new Request(keyUrl.toString(), { method: 'GET' });
  const cache = caches.default;

  const hit = await cache.match(cacheKey);
  if (hit) {
    const r = new Response(hit.body, hit);
    r.headers.set('x-cache', 'HIT');
    return r;
  }

  const IMG_TYPE_OK =
    /^image\/(?:jpeg|pjpeg|png|webp|gif|avif|apng|bmp|x-icon|vnd\.microsoft\.icon)\b/i;

  /** 判断这次取回来的东西能不能当图用：能用给 {res,ctype}，不能用给 {bad} */
  const judge = (res) => {
    if (!res.ok) {
      return { bad: { error: 'upstream_failed', status: res.status, url: target.toString() } };
    }
    // 防盗链占位图：图床 301 到 /link/link.webp 时返回的是「请到本网站阅读」广告图，
    // 不能当漫画页发给前端，宁可报错让阅读器显示「这页没取到」
    if (res.url && /\/link\/link\.webp$/i.test(new URL(res.url).pathname)) {
      return { bad: { error: 'hotlink_placeholder', hint: '图床对外站只返回占位图', url: target.toString() } };
    }
    // 图床偶尔会把错误页（HTML）当图片返回；本站是独立域名，直接拒掉，别让它以同源内容落进浏览器。
    // 只认位图后缀的类型：SVG 能带脚本，一旦以同源 image/svg+xml 返回就成了 XSS 口子，必须排除。
    // 部分 CDN 对 webp 只给 application/octet-stream，这种要放行。
    const ctype = res.headers.get('content-type') || '';
    const typeOk = !ctype || IMG_TYPE_OK.test(ctype) || /^application\/octet-stream$/i.test(ctype);
    if (!typeOk) {
      return {
        bad: {
          error: 'not_image',
          hint: '图床返回的不是位图（SVG/HTML 一律拒收）',
          type: ctype,
          url: target.toString(),
        },
      };
    }
    return { res, ctype };
  };

  // 图床校验 Referer（裸请求 403），请求头由 imgHeaders 按源给
  const sentRef = refererFor(target, env);
  let got;
  try {
    got = judge(await fetchT(target.toString(), { headers: imgHeaders(target, env) }, IMAGE_TIMEOUT));
  } catch (e) {
    return json(
      { error: e && e.timeout ? 'upstream_timeout' : 'upstream_failed', hint: '图床没有响应', url: target.toString() },
      502
    );
  }

  /* 也有的图床反过来：带外站 Referer 就给 403/占位图，空 Referer 才给真图（包子系的 CDN 就是这脾气）。
   * 只在「明显和 Referer 相关」的失败上重试一次；超时和 5xx 不重试——那两类重试也白搭，只是多等一轮。 */
  const refRelated = (b) =>
    b &&
    (b.error === 'hotlink_placeholder' ||
      b.error === 'not_image' ||
      (b.error === 'upstream_failed' && (b.status === 401 || b.status === 403)));
  if (got.bad && sentRef && refRelated(got.bad)) {
    try {
      got = judge(await fetchT(target.toString(), { headers: imgHeaders(target, env, false) }, IMAGE_TIMEOUT));
    } catch {
      /* 第二次还不行，就按第一次的失败原因回前端 */
    }
  }
  if (got.bad) return json(got.bad, 502);

  const upstream = got.res;
  const ctype = got.ctype;

  // 图片名是内容哈希，永不变 → 可以长缓存
  const res = new Response(upstream.body, {
    status: 200,
    headers: {
      'content-type': ctype || 'application/octet-stream',
      'cache-control': 'public, max-age=31536000, immutable',
      ...SEC_HEADERS,
      'x-cache': 'MISS',
    },
  });

  if (ctx && ctx.waitUntil) ctx.waitUntil(cache.put(cacheKey, res.clone()));
  return res;
}

/* ---------- 搜索 ---------- */

/** 搜索请求：普通源是 GET；规则里写了 searchInit 的用它的方法和参数（如 POST + 移动端 UA） */
async function searchFetch(src, q) {
  return fetchSourceSafe(src, searchPath(src, q), {
    ...(searchRequest(src, q) || {}),
    timeout: SEARCH_TIMEOUT,
  });
}

async function searchOne(src, q, ctx) {
  const key = new Request(
    `https://manga-cache.internal/search?${await cacheTag()}&src=${src.key}&q=${encodeURIComponent(q)}`
  );
  const hit = await caches.default.match(key);
  if (hit) {
    const body = await hit.json();
    return body.items || [];
  }

  const res = await searchFetch(src, q);
  if (!res.ok) {
    const fail = sourceFailure(src, res.status);
    await markHealth(src, 'search', fail.error, 'HTTP ' + res.status);
    const err = new Error(fail.hint);
    err.fail = fail;
    throw err;
  }
  await markHealth(src, 'search', 'ok', '');
  const text = await res.text();
  const items = parseSearch(src, text);
  const tagged = items.slice(0, 30).map((it) => ({ ...it, src: src.key, label: src.label }));

  if (ctx && ctx.waitUntil) {
    ctx.waitUntil(
      caches.default.put(
        key,
        new Response(JSON.stringify({ items: tagged }), {
          headers: { 'content-type': 'application/json', 'cache-control': 'max-age=600' },
        })
      )
    );
  }
  return tagged;
}

/* ---------- 书架更新检查 ----------
 * 书架是纯 localStorage，前端不知道源站有没有更新，只能问 Worker。
 * 这个接口只回「最大话号 + 话数 + 最新话标题」，不回整份目录（几十部书就是几十 KB）。
 * 每部书 = 源站一次详情页抓取 → 必须节流：结果进边缘缓存 15 分钟（出错只缓存 2 分钟），
 * 前端另有 30 分钟节流，两层加起来不会把源站当靶子。
 */
const UPD_TTL = 900;
const UPD_CONCURRENCY = 10; // 单次批量内同时在跑的上游请求数（一次最多 30 部）

/** 单部漫画的更新摘要；失败也返回结构，让前端只跳过这一部 */
async function comicSummary(src, id, ctx) {
  const ck = new Request(
    `https://manga-cache.internal/upd?${await cacheTag()}&src=${src.key}&id=${id}`
  );
  const hit = await caches.default.match(ck);
  if (hit) return await hit.json();

  let out;
  try {
    const res = await fetchSourceSafe(src, comicPath(src, id));
    if (res.status === 404) {
      out = { dead: true };
    } else if (!res.ok) {
      const fail = sourceFailure(src, res.status);
      await markHealth(src, 'comic', fail.error, 'HTTP ' + res.status);
      out = { error: fail.error, status: res.status, hint: fail.hint };
    } else {
      const text = await res.text();
      await markHealth(src, 'comic', 'ok', '');
      const data = parseComic(src, text, id);
      const chs = data.chapters || [];
      // 用「话号」而不是章节数组长度：源站重复上传会让长度 ±1 抖动。
      // 以目录最后一话（=最新话）为准，而不是全表最大值：有的站会把番外/试看版
      // 用更大的编号插在目录中间，取全表最大值会让角标永远不更新。
      let maxNo = 0;
      for (const c of chs) if (typeof c.no === 'number' && c.no > maxNo) maxNo = c.no;
      const lastNo = chs.length ? chs[chs.length - 1].no : null;
      if (typeof lastNo === 'number' && lastNo > 0) maxNo = lastNo;
      const total = data.total || chs.length;
      out = total
        ? { total, maxNo, latest: data.latest || (chs.length ? chs[chs.length - 1].name : '') }
        : { dead: true, total: 0 };
    }
  } catch (e) {
    // 连接层失败带 fail（源站连不上/超时），直接沿用它的分类，别塞成一串英文
    out = e && e.fail
      ? { error: e.fail.error, hint: e.fail.hint }
      : { error: String((e && e.message) || e) };
  }

  if (ctx && ctx.waitUntil) {
    const ttl = out.error ? 120 : UPD_TTL;
    ctx.waitUntil(
      caches.default.put(
        ck,
        new Response(JSON.stringify(out), {
          headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttl}` },
        })
      )
    );
  }
  return out;
}

/* ---------- 书架 / 进度同步 ----------
 * 单用户站点：KV 分区键由 SITE_TOKEN 派生，用户不用再记一个「同步码」。
 * 存的是书架元数据 + 阅读进度（几 KB），不含任何图片。
 * 注意：换 SITE_TOKEN 等于换了一个空分区（旧数据还在 KV 里，只是不再被读到）。
 */
const SYNC_MAX_BYTES = 256 * 1024;

/** KV 分区键由 SITE_TOKEN 派生；清洗/合并规则在 sync.js */
async function syncStoreKey(env) {
  if (!env.SITE_TOKEN) return null;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('sync|' + env.SITE_TOKEN));
  const hash = [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sync:v1:${hash}`;
}

/* ---------- 全站最近更新榜 ----------
 * 取各源自己的「最近更新」列表页，不需要书架、也不看用户收藏。
 * 每个源一次列表页抓取 → 边缘缓存 10 分钟（列表页变化以分钟计，10 分钟够新）。
 */
const RECENT_TTL = 600;
const RECENT_FAIL_TTL = 120; // 失败/空列表只短缓存，避免每次访问都卡 10 秒，也给源站恢复留机会
const RECENT_LIMIT = 20; // 各源更新页取多少条（漫画1234 的 /custom/update 一页 20 条）
const RECENT_TIMEOUT = 10000;

/** 更新榜列表页动辄几十万字，某个源卡住时别把整页拖到 20 秒 */
async function recentFetch(src, path) {
  return fetchSourceSafe(src, path, { timeout: RECENT_TIMEOUT });
}

/** 单个源的更新榜：返回 { items, error?, hint? }，失败不抛错（不影响其它源）
 *  useCache=false 供 Cron 预抓用：定时任务里不碰 Cache API，也不刷健康度 */
async function recentOne(src, ctx, useCache = true) {
  const r = getRule(src).recent;
  const path = pathsOf(src).recent;
  if (!r || !path) return { items: [] };

  const ck = new Request(`https://manga-cache.internal/recent?${await cacheTag()}&src=${src.key}`);
  if (useCache) {
    const hit = await caches.default.match(ck);
    if (hit) return await hit.json();
  }

  const put = (payload, ttl) => {
    if (!useCache || !ctx || !ctx.waitUntil) return;
    ctx.waitUntil(
      caches.default.put(
        ck,
        new Response(JSON.stringify(payload), {
          headers: { 'content-type': 'application/json', 'cache-control': `max-age=${ttl}` },
        })
      )
    );
  };

  let res;
  try {
    res = await recentFetch(src, path);
  } catch (e) {
    const f = (e && e.fail) || { error: 'source_unreachable', hint: `${src.label}连不上，过一会儿再试。` };
    if (useCache) await markHealth(src, 'recent', f.error, '更新榜抓取失败');
    const payload = { items: [], error: f.error, hint: f.hint };
    put(payload, RECENT_FAIL_TTL);
    return payload;
  }
  if (!res.ok) {
    const fail = sourceFailure(src, res.status);
    if (useCache) await markHealth(src, 'recent', fail.error, 'HTTP ' + res.status);
    const payload = { items: [], error: fail.error, hint: fail.hint };
    put(payload, RECENT_FAIL_TTL);
    return payload;
  }
  if (useCache) await markHealth(src, 'recent', 'ok', '');

  const page = await res.text();
  const items = parseSearchByRule(page, { search: r })
    .slice(0, RECENT_LIMIT)
    .map((it) => ({
      ...it,
      // 有的源「没有封面」时给的是自己站内的 empty.png（不在图床白名单里，代理会 403），
      // 当成空封面交给前端画占位块
      cover: /\/empty\.png/i.test(it.cover) ? '' : it.cover,
      // 有的源把作品名拼在「最新话」里（「海賊王 第1151話」），去掉避免和卡片标题重复
      latest:
        it.latest && it.title && it.latest.startsWith(it.title)
          ? it.latest.slice(it.title.length).trim()
          : it.latest,
      src: src.key,
      label: src.label,
    }));

  const payload = items.length
    ? { items }
    : { items: [], error: 'recent_empty', hint: `${src.label}的更新榜暂时是空的（可能被拦或页面改版）。` };
  put(payload, items.length ? RECENT_TTL : RECENT_FAIL_TTL);
  return payload;
}

/* ---------- 更新榜快照（KV + Cron） ----------
 * 更新榜没必要让读者等源站：Cron 每 10 分钟抓一遍写进 KV，接口只读 KV，毫秒级返回。
 * 某个源这次抓失败就沿用上一份快照并标 stale，不至于整块消失。
 */
const FEED_KEY = 'feed:recent:v1';

async function buildFeed(env) {
  const srcs = Object.values(SOURCES).filter((s) => !s.noFeed && getRule(s).recent && pathsOf(s).recent);
  const prev = env.FEED ? await env.FEED.get(FEED_KEY, 'json') : null;
  const prevGroups = (prev && prev.groups) || [];

  const groups = await Promise.all(
    srcs.map(async (s) => {
      let r;
      try {
        r = await recentOne(s, null, false);
      } catch (e) {
        r = { items: [], error: 'recent_failed', hint: String((e && e.message) || e) };
      }
      let items = r.items || [];
      let { error, hint } = r;
      let stale = false;
      if (!items.length && error) {
        const old = prevGroups.find((g) => g.src === s.key && g.items && g.items.length);
        if (old) {
          items = old.items;
          stale = true;
          hint = `${hint || ''}（沿用 ${Math.round((Date.now() - (prev.at || Date.now())) / 60000)} 分钟前的结果）`.trim();
        }
      }
      return { src: s.key, label: s.label, count: items.length, items, error, hint, stale };
    })
  );

  const snapshot = { at: Date.now(), groups };
  if (env.FEED) await env.FEED.put(FEED_KEY, JSON.stringify(snapshot));
  return snapshot;
}

/* ---------- 深度体检（/api/health?deep=1） ----------
 * 平常的 /api/health 只看 Worker 自己记的健康度；这个是从 CF 边缘实地打一遍：
 * 各源更新榜能不能打开、快照里那张封面能不能取到。
 * 「封面全挂」这类问题，看一眼就能分清是解析、是图床、还是源站本身。
 */
async function probeUrl(url, headers, ms = 8000) {
  const t = Date.now();
  try {
    const r = await fetchT(url, { headers, redirect: 'follow' }, ms);
    return {
      url,
      status: r.status,
      ctype: r.headers.get('content-type') || '',
      ms: Date.now() - t,
    };
  } catch (e) {
    return { url, status: 0, error: e && e.timeout ? 'timeout' : String((e && e.message) || e), ms: Date.now() - t };
  }
}

async function deepProbe(env) {
  const snap = env.FEED ? await env.FEED.get(FEED_KEY, 'json').catch(() => null) : null;
  const jobs = [];

  // 1) 源站页面：看得见页面才谈得上解析
  for (const s of Object.values(SOURCES)) {
    const p = pathsOf(s).recent;
    if (!p) continue;
    jobs.push(
      probeUrl(s.origin + p, { 'user-agent': UA, accept: 'text/html', referer: s.referer }, 5000).then((r) => ({
        check: `${s.label} 更新榜`,
        ...r,
      }))
    );
  }

  /* 2) 快照里出现过的每个封面主机各取一条（最多 3 个）：
   *    不同源的封面落在不同图床主机上，只探一张会漏掉别家 */
  const byHost = new Map();
  for (const g of (snap && snap.groups) || []) {
    for (const it of g.items || []) {
      if (!it.cover) continue;
      let u;
      try {
        u = new URL(it.cover);
      } catch {
        continue;
      }
      if (!byHost.has(u.hostname)) byHost.set(u.hostname, { src: g.src, u });
    }
  }

  for (const [host, { src, u }] of [...byHost.entries()].slice(0, 3)) {
    jobs.push(probeUrl(u.toString(), imgHeaders(u, env), 5000).then((r) => ({ check: `${src} 封面@${host}`, ...r })));
  }

  return Promise.all(jobs);
}

/* ---------- 路由 ---------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    /* ---------- 静态资源（不需要令牌） ---------- */
    if (url.pathname === '/manifest.webmanifest') {
      return new Response(JSON.stringify(MANIFEST), {
        headers: {
          'content-type': 'application/manifest+json',
          'cache-control': 'public, max-age=86400',
        },
      });
    }
    if (url.pathname === '/icon.svg') {
      return new Response(ICON, {
        headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=604800' },
      });
    }
    if (url.pathname === '/icon-180.png') {
      return new Response(ICON180, {
        headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' },
      });
    }
    // 整站是私有的，别让搜索引擎爬
    if (url.pathname === '/robots.txt') {
      return new Response('User-agent: *\nDisallow: /\n', {
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400' },
      });
    }
    // 页面壳缓存脚本：不拦接口和图片，只让断网时还能打开书架
    if (url.pathname === '/sw.js') {
      return new Response(SW, {
        headers: {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          'service-worker-allowed': '/',
        },
      });
    }

    // G站的图片清单解码器：只给浏览器用（Worker 里跑会撞 CPU 限制），当静态模块发出去
    if (url.pathname === '/gdamh-decoder.js') {
      return new Response('/* 该源已移除 */', {
        status: 410,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }

    /* ---------- 解锁 ---------- */
    // 令牌走 POST：不再出现在地址栏、浏览器历史、Referer 里。
    // 老的 GET ?t= 仍然兼容（authState 里那条），失效链接不至于打不开。
    if (url.pathname === '/unlock') {
      if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
      if (!env.SITE_TOKEN) return html(unlockPage('站点还没配置 SITE_TOKEN。'), 500);
      let token = '';
      try {
        const form = await request.formData();
        token = String(form.get('t') || '');
      } catch {
        return html(unlockPage('表单没读懂，再试一次。'), 400);
      }
      if (!(await tokenEq(token, env.SITE_TOKEN))) {
        if (await authThrottled(request)) {
          return html(unlockPage('尝试太频繁了，等 10 分钟再试。'), 429, { 'retry-after': String(AUTH_FAIL_TTL) });
        }
        return html(unlockPage('令牌不对。'), 401);
      }
      return new Response(null, {
        status: 303, // 303 让浏览器把 POST 换成 GET 再跳
        headers: { location: '/', 'set-cookie': sessionCookie(await makeSession(env)) },
      });
    }

    /* ---------- 页面 ---------- */
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const auth = await authState(request, url, env);
      if (!auth.ok) {
        if (await authThrottled(request)) {
          return html('<!doctype html><meta charset="utf-8"><p>尝试太频繁了，等 10 分钟再试。</p>', 429, {
            'retry-after': String(AUTH_FAIL_TTL),
          });
        }
        return html(unlockPage(), 401);
      }
      // 首次 ?t= 解锁、或老版本明文令牌 cookie：换成签名会话并跳回干净地址
      if (auth.upgrade) {
        return new Response(null, {
          status: 302,
          headers: { location: '/', 'set-cookie': sessionCookie(await makeSession(env)) },
        });
      }
      const tag = await pageTag();
      // 内容没变（换行符、注释都不影响指纹）：回 304，浏览器直接用本地那份
      if (request.headers.get('if-none-match') === tag) {
        return new Response(null, { status: 304, headers: { etag: tag, 'cache-control': PAGE_CACHE } });
      }
      return html(PAGE_WITH_SIG, 200, { 'cache-control': PAGE_CACHE, etag: tag });
    }

    if (url.pathname === '/api/ping') {
      return json({ ok: true, ts: Date.now() });
    }

    const auth = await authState(request, url, env);
    if (!auth.ok) {
      if (await authThrottled(request)) {
        return json({ error: 'too_many_attempts', hint: '尝试太频繁，等 10 分钟再试。' }, 429);
      }
      return json(
        {
          error: 'forbidden',
          hint: '带上访问令牌：?t=你的SITE_TOKEN 。首次访问后会写入 cookie，之后不用再带。',
        },
        403
      );
    }
    if (auth.upgrade) {
      // 老 cookie / 带令牌的接口调用：种下会话后重定向到去掉 t 的同一地址
      const clean = new URL(url);
      clean.searchParams.delete('t');
      return new Response(null, {
        status: 302,
        headers: { location: clean.pathname + clean.search, 'set-cookie': sessionCookie(await makeSession(env)) },
      });
    }

    try {
      /* ---------- 体检：Cron 心跳 + 源健康度（给自己看，走鉴权） ---------- */
      if (url.pathname === '/api/health') {
        const now = Date.now();
        const feed = env.FEED ? await env.FEED.get(FEED_KEY, 'json').catch(() => null) : null;
        const feedAt = (feed && feed.at) || 0;
        const sources = {};
        let worst = 'ok';
        for (const s of Object.values(SOURCES)) {
          const h = await readHealth(s);
          const ops = {};
          for (const op of HEALTH_OPS) ops[op] = h[op] ? h[op].state : 'unknown';
          const state = HEALTH_OPS.reduce(
            (acc, op) => ((SEVERITY[ops[op]] ?? -1) > (SEVERITY[acc] ?? -1) ? ops[op] : acc),
            'unknown'
          );
          if ((SEVERITY[state] ?? -1) > (SEVERITY[worst] ?? -1)) worst = state;
          sources[s.key] = { state, ops };
        }
        // ?deep=1：从边缘实地探一轮（源站页面 + 一张封面 + 备用图床），排查「封面全挂」用
        // 探针自己炸了也要把体检报告吐出来，不能让整个接口挂掉
        const deep = url.searchParams.get('deep')
          ? await deepProbe(env).catch((e) => ({ error: String((e && e.message) || e) }))
          : undefined;
        return json({
          ok: true,
          ts: now,
          worst,
          // Cron 每 10 分钟跑一轮；30 分钟没更新基本就是它挂了或 KV 写不进去
          feed: {
            at: feedAt,
            ageSec: feedAt ? Math.round((now - feedAt) / 1000) : null,
            stale: !feedAt || now - feedAt > 30 * 60 * 1000,
          },
          sources,
          ...(deep ? { deep } : {}),
        });
      }

      /* ---------- 源健康度：前端用它决定要不要提示「某个源现在不能用」 ---------- */
      if (url.pathname === '/api/sources') {
        const list = await Promise.all(
          Object.values(SOURCES).map(async (s) => {
            const h = await readHealth(s);
            const ops = {};
            let state = 'unknown';
            let detail = '';
            let ts = 0;
            for (const op of HEALTH_OPS) {
              const rec = h[op];
              const st = rec ? rec.state : 'unknown';
              ops[op] = st; // 每项单独记：常见情况是「搜索被限流，但目录和阅读都正常」
              if (rec && rec.ts > ts) ts = rec.ts;
              if ((SEVERITY[st] ?? -1) > (SEVERITY[state] ?? -1)) {
                state = st;
                detail =
                  SEVERITY[st] > 0
                    ? OP_LABEL[op] + (rec && rec.detail ? '（' + rec.detail + '）' : '')
                    : '';
              }
            }
            return {
              key: s.key,
              label: s.label,
              readable: !!s.readable,
              searchable: !!s.searchable,
              ops, // { comic, chapter, search }
              state, // 最严重的一项：ok / source_* / unknown（最近没人用过）
              detail, // 例如「搜索（HTTP 429）」
              ts,
            };
          })
        );
        return json({ ok: true, ts: Date.now(), sources: list });
      }

      /* ---------- 聚合搜索：不带 src 就搜所有源 ---------- */
      if (url.pathname === '/api/search') {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 40);
        if (!q) return json({ error: 'missing_q' }, 400);

        const only = url.searchParams.get('src');
        const one = only ? pickSource(url) : null;
        if (only && !one) return badSrc(url);
        const pool = one ? [one] : Object.values(SOURCES).filter((s) => s.searchable);

        const groups = await Promise.all(
          pool.map(async (s) => {
            try {
              if (!s.searchable) {
                return { src: s.key, label: s.label, count: 0, items: [], error: 'not_searchable' };
              }
              const items = await searchOne(s, q, ctx);
              return { src: s.key, label: s.label, count: items.length, items };
            } catch (e) {
              const f = e && e.fail;
              return {
                src: s.key,
                label: s.label,
                count: 0,
                items: [],
                error: f ? f.error : 'search_failed',
                hint: f ? f.hint : String((e && e.message) || e),
              };
            }
          })
        );

        /* 各源结果拼起来之后：先按「标题像不像查询」排序，再按「同名」聚类。
         * 源站搜索普遍偏宽，搜「海贼王」会带出只因站内标签命中的无关条目，
         * 原来它们和其它结果混在一起，读者得自己筛。
         *
         * 过滤是有前提的：至少 FILTER_TRIGGER 条过 RELEVANT_FLOOR 才敢丢其余。
         * 用英文名/别名搜时（所有标题都 0 分），原样返回，不能变成「没搜到」——
         * 那会被理解成源站挂了，比多几条无关结果糟得多。 */
        const merged = groups.flatMap((g) => g.items);
        const scored = merged.map((it) => ({ it, s: relevance(q, it.title) }));
        const kept = scored.filter((x) => x.s >= RELEVANT_FLOOR);
        const use = kept.length >= FILTER_TRIGGER ? kept : scored;
        use.sort((a, b) => b.s - a.s);
        const items = clusterByTitle(use.map((x) => x.it));

        /* 过滤之后各源还剩几条：顶部「漫画1234 9 条」必须和下面的卡片数对得上，
         * 否则读者会以为结果被吞了。rawCount 留着给排查用。 */
        const shown = new Map();
        for (const it of items) shown.set(it.src, (shown.get(it.src) || 0) + 1);

        return json({
          ok: true,
          q,
          count: items.length,
          filtered: merged.length - items.length,
          groups: groups.map((g) => ({
            src: g.src,
            label: g.label,
            count: shown.get(g.src) || 0,
            rawCount: g.count,
            error: g.error,
            hint: g.hint,
          })),
          items,
        });
      }

      /* ---------- 全站最近更新榜：不带 src 就聚各源 ---------- */
      if (url.pathname === '/api/recent') {
        const only = url.searchParams.get('src');
        const one = only ? pickSource(url) : null;
        if (only && !one) return badSrc(url);
        const pool = (one ? [one] : Object.values(SOURCES)).filter(
          (s) => !s.noFeed && getRule(s).recent && pathsOf(s).recent
        );
        if (!pool.length) {
          return json({ error: 'no_recent_source', hint: '这个源没有「最近更新」榜' }, 400);
        }

        // 优先读 Cron 写好的 KV 快照：读者不用等源站，慢源也不会拖整页
        let snap = null;
        try {
          if (env.FEED) snap = await env.FEED.get(FEED_KEY, 'json');
        } catch {
          snap = null;
        }

        let groups;
        let at;
        if (snap && Array.isArray(snap.groups) && snap.groups.length) {
          at = snap.at || Date.now();
          groups = pool.map((s) => {
            const g = snap.groups.find((x) => x.src === s.key);
            return (
              g || {
                src: s.key,
                label: s.label,
                count: 0,
                items: [],
                error: 'recent_missing',
                hint: '这个源还没有快照，等下一次定时抓取。',
              }
            );
          });
        } else {
          // KV 还没被 Cron 填上（新部署后的第一个 10 分钟）：退回实时抓，别让页面空着
          at = Date.now();
          groups = await Promise.all(
            pool.map(async (s) => {
              try {
                const r = await recentOne(s, ctx);
                return {
                  src: s.key,
                  label: s.label,
                  count: r.items.length,
                  items: r.items,
                  error: r.error,
                  hint: r.hint,
                };
              } catch (e) {
                return {
                  src: s.key,
                  label: s.label,
                  count: 0,
                  items: [],
                  error: 'recent_failed',
                  hint: String((e && e.message) || e),
                };
              }
            })
          );
        }

        // 各源内部是「新→旧」，但源站没有统一时间：按源轮流取一条交叉排列，
        // 否则全部模式下会变成「漫画1234 20 条 → W漫画 12 条」的分段列表
        const items = [];
        const max = Math.max(0, ...groups.map((g) => g.items.length));
        for (let i = 0; i < max; i++) {
          for (const g of groups) if (g.items[i]) items.push(g.items[i]);
        }

        return json({
          ok: true,
          ts: at,
          age: Math.max(0, Date.now() - at),
          count: items.length,
          groups: groups.map((g) => ({
            src: g.src,
            label: g.label,
            count: g.count,
            error: g.error,
            hint: g.hint,
            stale: !!g.stale,
          })),
          items,
        });
      }

      /* ---------- 书架更新检查：list=src:id,src:id ---------- */
      if (url.pathname === '/api/updates') {
        const raw = url.searchParams.get('list') || '';
        const items = [];
        const seenKeys = new Set();
        for (const part of raw.split(',')) {
          const s = part.trim();
          const p = s.indexOf(':');
          if (p < 1) continue;
          const key = s.slice(0, p).toLowerCase();
          const id = s.slice(p + 1);
          if (!SOURCES[key] || !/^[A-Za-z0-9_-]{2,40}$/.test(id)) continue;
          const k = key + ':' + id;
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          items.push({ src: key, id, key: k });
        }
        if (!items.length) {
          return json(
            { error: 'bad_list', hint: '用法：/api/updates?list=wmh1234:1234,wmanhua:623（最多 30 部）' },
            400
          );
        }
        // 免费额度单请求 50 个子请求，30 部留够余量；多余的让前端下一批再问
        const picked = items.slice(0, 30);
        // 并发 10：30 部最多 3 波，峰值请求只有原来的 1/3。
        // 取 6 会更省，但冷启动时 30 部要排 5 波，反而比原来慢；10 是延迟和峰值的折中。
        const list = await mapLimit(picked, UPD_CONCURRENCY, async (it) => {
          const sum = await comicSummary(SOURCES[it.src], it.id, ctx);
          return { key: it.key, src: it.src, id: it.id, ...sum };
        });
        return json({ ok: true, ts: Date.now(), count: list.length, skipped: items.length - picked.length, list });
      }

      /* ---------- 书架 / 进度同步 ---------- */
      if (url.pathname === '/api/sync') {
        const key = await syncStoreKey(env);
        if (!key || !env.FEED) {
          return json({ error: 'sync_unavailable', hint: '同步需要 KV 绑定和 SITE_TOKEN' }, 500);
        }

        if (request.method === 'GET') {
          const doc = await env.FEED.get(key, 'json');
          if (!doc || typeof doc !== 'object') {
            return json({ ok: true, empty: true, at: 0, shelf: [], hist: {}, gone: {} });
          }
          return json({
            ok: true,
            empty: false,
            at: doc.at || 0,
            shelf: doc.shelf || [],
            hist: doc.hist || {},
            gone: doc.gone || {},
          });
        }

        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

        const raw = await request.text();
        if (new TextEncoder().encode(raw).length > SYNC_MAX_BYTES) {
          return json({ error: 'too_large', hint: '同步数据超过 256KB，先清理一下书架' }, 413);
        }
        let body = null;
        try {
          body = JSON.parse(raw);
        } catch {
          return json({ error: 'bad_json' }, 400);
        }

        // 先读旧文档：读不到就宁可不写，也不能拿一份可能过期的本地书架去覆盖云端
        let prev = null;
        try {
          prev = await env.FEED.get(key, 'json');
        } catch {
          return json({ error: 'sync_unavailable', hint: '这次没读到云端书架，为避免覆盖，本次没有写入。稍后再试。' }, 503);
        }

        // POST 是「合并提交」而不是整份覆盖：两台设备一前一后关页都不会丢书
        const incoming = cleanSyncDoc(body);
        const doc = cleanSyncDoc(mergeSyncDocs(prev, incoming));
        const changed = !prev || !syncDocEqual(prev, doc);
        if (changed) await env.FEED.put(key, JSON.stringify(doc));

        return json({
          ok: true,
          written: changed,
          at: (prev && prev.at) || doc.at,
          books: doc.shelf.length,
          hist: Object.keys(doc.hist).length,
          // 把合并后的结果带回去，客户端就地并进本地 —— 「推」顺带完成一次「拉」
          doc: { at: doc.at, shelf: doc.shelf, hist: doc.hist, gone: doc.gone },
        });
      }

      /* ---------- 图片代理 ----------
       * 必须排在下面的 pickSource 校验之前：/img 只带 u= 不带 src，
       * 而 DEFAULT_SRC 现在是 'unknown'（未知源占位），放后面会被 src 校验拦成 bad_src，
       * 全站封面直接变占位图。 */
      if (url.pathname === '/img') {
        return await proxyImage(url, request, env, ctx);
      }

      /* ---------- 图片探测（诊断用，只有阅读器面板会调） ----------
       * 前端只知道 <img> 报了 error，看不到状态码：失败到底是图床 403、防盗链占位、
       * 还是 Worker 这侧 15s 超时，以前只能猜。这个端点只问上游「这张图现在什么情况」，
       * 用 HEAD 拿响应头，不下载整图。 */
      if (url.pathname === '/api/imgprobe') {
        return await probeImage(url, env);
      }

      const src = pickSource(url);
      // 到这里 src 只会是 null（参数里写了个不存在的源）→ 明确报错，别退化成默认源
      if (!src) return badSrc(url);

      /* ---------- 目录 ---------- */
      if (url.pathname === '/api/comic') {
        const id = (url.searchParams.get('id') || '').trim();
        if (!/^[A-Za-z0-9_-]{2,40}$/.test(id)) return json({ error: 'bad_id' }, 400);

        const common = { comicId: id, src: src.key, label: src.label, readable: src.readable };

        // ?fresh=1 跳过后端缓存（排查/强制刷新用）；前端平时不带，走 10 分钟缓存
        const forceFresh = url.searchParams.get('fresh') === '1';
        const ck = new Request(
          `https://manga-cache.internal/comic?${await cacheTag()}&src=${src.key}&id=${encodeURIComponent(id)}`
        );
        /** 回源 + 解析：缓存未命中和后台刷新都走这一条，保证两边结果一致 */
        const load = async () => {
          const res = await fetchSourceSafe(src, comicPath(src, id));
          if (res.status === 404) {
            // 站点是活的，只是没有这一部；不写健康度（既不是故障，也不是「源站能用」的证据）
            return json(
              {
                error: 'dead_link',
                src: src.key,
                label: src.label,
                hint: '源站上没有这一部（搜索结果是死链，或已下架/换地址）',
              },
              404
            );
          }
          if (!res.ok) {
            const fail = sourceFailure(src, res.status);
            await markHealth(src, 'comic', fail.error, 'HTTP ' + res.status);
            return json(fail, 502);
          }
          await markHealth(src, 'comic', 'ok', '');

          const text = await res.text();
          let data;
          try {
            // W漫画的章节表不在详情页里，要再调一次接口（其它源都是同步正则）
            data = src.kind === 'wmanhua' ? await parseWmanhuaComic(src, text, id) : parseComic(src, text, id);
          } catch (e) {
            if (e && e.fail) {
              await markHealth(src, 'comic', e.fail.error, e.message);
              return json(e.fail, 502);
            }
            throw e;
          }
          if (!data.total) {
            await markHealth(src, 'comic', 'source_changed', '目录解析出 0 话');
            return json(
              {
                error: 'source_changed',
                src: src.key,
                label: src.label,
                hint: `${src.label}的页面能打开，但一话都没解析出来——多半是源站改版了，需要更新解析规则。`,
              },
              404
            );
          }
          const out = json({ ok: true, v: PARSER_SIG, ...common, origin: src.origin, series: null, ...data });
          out.headers.set('x-cache', 'MISS');
          return out;
        };

        if (!forceFresh) {
          const hit = await cacheGet(ck, COMIC_TTL);
          if (hit) {
            // 过期但条目还在：先把旧的给出去，后台回源刷新（下次打开就是新的）
            if (hit.stale) refreshLater(ck, load, COMIC_TTL, ctx);
            return hit.res;
          }
        }
        const out = await load();
        cachePut(ck, out, COMIC_TTL, ctx, STALE_TTL);
        return out;
      }

      /* ---------- 阅读 ---------- */
      if (url.pathname === '/api/chapter') {
        const id = (url.searchParams.get('id') || '').trim();
        if (!/^[A-Za-z0-9_-]{1,20}$/.test(id)) return json({ error: 'bad_id' }, 400);
        if (!src.readable) {
          return json(
            { error: 'not_readable', src: src.key, hint: `${src.label}的章节图片不在页面里，只能跳回源站阅读` },
            400
          );
        }

        // 漫画 id / 副本候选都参与缓存键：同一话的不同副本（alt）图片可能不一样，混了就会串图
        const comicId = (url.searchParams.get('comic') || '').trim();
        const rawAlt = (url.searchParams.get('alt') || '').trim();
        const forceFresh = url.searchParams.get('fresh') === '1';
        const ck = new Request(
          `https://manga-cache.internal/chapter?${await cacheTag()}&src=${src.key}&id=${id}` +
            `&comic=${encodeURIComponent(comicId)}&alt=${encodeURIComponent(rawAlt)}`
        );
        if (!forceFresh) {
          const hit = await cacheGet(ck, CHAPTER_TTL);
          if (hit) return hit.res; // 章节不做 SWR：30 分钟后回源一次，代价可控
        }

        /* L2：KV 里 30 天的清单。命中就不再打扰源站——同一话的图片序列是固定的，
         * 这也让「边缘缓存被逐出」之后的冷启动不必重走一遍源站。 */
        const kvKey = chStoreKey({ src: src.key, comicId, id, alt: rawAlt });
        const stored = await kvGetChapter(env, kvKey);
        if (stored && !forceFresh) {
          /* 命中 KV 顺手把结果写回边缘缓存。
           * 以前这里直接 return：边缘 30 分钟一过期，下一次打开又得读一次 KV（一次跨区往返），
           * 而这一话的清单根本不会变。回填之后同一次阅读会话里翻回来看，就是纯边缘命中。
           * 注意 KV 命中也可能来自「源站已挂、用本地清单」的场景，所以这里不带 stale 标记，
           * 前端拿到的仍是正常的一话；真要源站数据，请求里带 fresh=1 即可绕过。 */
          const out = chapterPayload(src, id, stored, 'KV');
          cachePut(ck, out, CHAPTER_TTL, ctx);
          return out;
        }

        // 漫画1234 的章节地址是 /comic/<漫画id>/<章节id>.html，需要前端把 comic 带过来
        // 10 秒而不是 12 秒：后面还要再跳一次阅读页，两边加起来必须留在 Workers 的 30 秒内
        const res = await fetchSourceSafe(src, chapterPath(src, id, comicId), { timeout: 10000 });
        if (res.status === 404) {
          /* 源站活着，只是这一话没了。但「没了」对读者不等于「看不了」：
           * 图还在 CDN 上，KV 里也有清单，先把旧清单给出去，比一个 404 有用。 */
          if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail: '源站已无这一话，用本地清单' });
          return json(
            {
              error: 'dead_link',
              src: src.key,
              label: src.label,
              hint: '源站上没有这一话（可能被删了或换了地址）。',
            },
            404
          );
        }
        if (!res.ok) {
          const fail = sourceFailure(src, res.status);
          await markHealth(src, 'chapter', fail.error, 'HTTP ' + res.status);
          if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail: '源站 HTTP ' + res.status });
          return json(fail, 502);
        }
        await markHealth(src, 'chapter', 'ok', '');

        const text = await res.text();
        const rule = getRule(src);
        const hook = rule.chapter && rule.chapter.images;

        /* 自定义取图：图库（章节页直链）、漫画1234（再跳一次阅读页）、
         * MangaBZ（逐页调 chapterimage.ashx 解 packer）都不走 AES 参数那套。 */
        if (typeof hook === 'function') {
          const get = (u, ref, extra, ms) =>
            fetchT(
              u,
              {
                headers: {
                  'user-agent': UA,
                  referer: ref || src.referer,
                  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                  'accept-language': 'zh-CN,zh;q=0.9',
                  ...(extra || {}),
                },
                redirect: 'follow',
              },
              ms || SOURCE_TIMEOUT
            ).then((r) => r.text());

          let got = null;
          let hookErr = null;
          try {
            /* 取图钩子最多给 16 秒：阅读页偶尔会「连上了但正文慢慢挤」，fetch 的
             * abort 只管到响应头，body 读取不受它约束（实测跑过 40 秒）。
             * 加上前面章节页的 10 秒，总时长压在 Workers 的 30 秒限制以内。 */
            got = await Promise.race([
              hook({ src, id, comicId, text, env, get }),
              new Promise((_, rej) =>
                setTimeout(
                  () => rej(Object.assign(new Error('取图超过 16 秒'), { timeout: true, detail: 'hook deadline' })),
                  16000
                )
              ),
            ]);
          } catch (e) {
            // 下游源站挂了/改版了，统一走下面的 no_images 文案，但把原因留下
            hookErr = e;
            got = null;
          }
          const images = Array.isArray(got) ? got : (got && got.images) || [];
          const title =
            (got && got.title) || unesc(pick(text, (rule.chapter || {}).title)) || '';
          if (!images.length) {
            const detail = hookErr
              ? String((hookErr && (hookErr.detail || hookErr.message)) || hookErr).slice(0, 120)
              : '钩子跑完了但没解析出图片';
            console.log('[chapter-no-images]', src.key, id, detail);
            // 超时要说「超时」：原来一律报「清单是空的」，看起来像源站没这一话，实际只是没等够
            if (hookErr && hookErr.timeout) {
              await markHealth(src, 'chapter', 'source_timeout', '阅读页超时');
              if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail: '阅读页超时，用本地清单' });
              return json(
                {
                  error: 'source_timeout',
                  src: src.key,
                  label: src.label,
                  hint: `${src.label}这一话的阅读页超过 15 秒没响应（源站在限流），过一会儿再试，或换个源。`,
                  detail,
                },
                504
              );
            }
            await markHealth(src, 'chapter', 'source_changed', '章节页取图失败');
            if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail });
            return json(
              {
                error: 'no_images',
                src: src.key,
                label: src.label,
                hint: `${src.label}这一话的图片清单没取到（源站改版或图片接口暂时不可用），换一话或等会儿再试。`,
                // 排查用：网页上看不到，wrangler tail 里能直接读到是哪一步失败的
                detail,
              },
              404
            );
          }
          // 这两个站的「上一章/下一章」要么没有、要么是试看版，交给前端按目录顺序推
          const out = chapterPayload(src, id, { title, images }, 'MISS');
          cachePut(ck, out, CHAPTER_TTL, ctx);
          // 清单同时进 KV：下次边缘缓存过期/被逐出时，这一话不用再问源站
          kvPutChapter(env, ctx, kvKey, packChapter({ src: src.key, title, images }));
          return out;
        }

        // 走到这里说明规则里没配 chapter.images：现在四个源都配了，
        // 真掉进来就是加源时漏了规则（比静默返回空更该报警）
        await markHealth(src, 'chapter', 'source_changed', '规则里没有取图钩子');
        return json(
          {
            error: 'source_changed',
            src: src.key,
            label: src.label,
            hint: `${src.label}的取图规则不完整（缺 chapter.images），需要更新解析。`,
          },
          502
        );
      }

      return json(
        {
          routes: [
            '/',
            '/robots.txt',
            '/api/search?q=',
            '/api/search?q=&src=wmh1234',
            '/api/comic?id=&src=',
            '/api/updates?list=wmh1234:1234,wmanhua:623',
            '/api/recent',
            '/api/recent?src=wmanhua',
            '/api/sources',
            '/api/health',
            '/api/sync （GET 拉 / POST 合并提交：书架 + 阅读进度）',
            '/api/chapter?id=&src=&comic=&alt=',
            '/img?u=',
          ],
        },
        404
      );
    } catch (e) {
      // 连接层失败（fetchSourceSafe 抛出来的）已经不是「服务器内部错误」了，如实报给前端
      if (e && e.fail) return json(e.fail, 502);
      return json({ error: 'internal', detail: String((e && e.message) || e) }, 500);
    }
  },

  /** 定时任务：每 10 分钟把各源更新榜抓进 KV，读者打开更新页时不再等源站 */
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      buildFeed(env).catch((e) => {
        console.error('feed cron failed:', String((e && e.message) || e));
      })
    );
  },
};