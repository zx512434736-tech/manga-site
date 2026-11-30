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
 * 不落盘、不写数据库、不存图：这是一个「透传 + 缓存」的 Worker。
 * 图片只在 Cloudflare 边缘缓存里短暂停留，不进入任何持久存储。
 *
 * 安全：
 *   1. 全站需要 SITE_TOKEN（cookie 或 ?t=），否则 403。
 *   2. 图片代理只允许各源声明的图床域名，避免变成公开代理。
 *   3. 解密密钥存在 secret 里，不写进代码。
 */

import PAGE from './page.html';
import SW from './sw.txt';
import { RULES, escapeRe, unesc, pick, parseSearchByRule } from './rules.js';
// UA 放在共享模块里：rules.js 的 searchInit 也要用（详见 ua.js 顶部注释）
import { UA } from './ua.js';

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
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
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

const UNLOCK = `<!DOCTYPE html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>需要令牌</title>
<style>
html,body{height:100%;margin:0;background:#070a14;color:#f2f6ff;
  font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}
.box{max-width:360px;margin:0 auto;padding:22vh 24px 0;text-align:center}
h1{font-size:17px;font-weight:600;margin:0 0 6px}
p{color:#93a0b8;font-size:13px;margin:0 0 22px}
form{display:flex;gap:8px}
input{flex:1;min-width:0;background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.12);
  border-radius:12px;padding:10px 12px;color:inherit;font:inherit;outline:none}
input:focus{border-color:rgba(94,234,212,.55);box-shadow:0 0 0 3px rgba(94,234,212,.12)}
button{background:linear-gradient(135deg,#5eead4,#a78bfa);border:0;border-radius:12px;padding:10px 18px;
  color:#04131a;font:inherit;font-weight:700;cursor:pointer}
</style></head><body><div class="box">
<h1>需要访问令牌</h1>
<p>这是自用站点，输入令牌后浏览器会记住一年。</p>
<form method="get" action="/">
  <input type="password" name="t" placeholder="SITE_TOKEN" autofocus autocomplete="off">
  <button type="submit">进入</button>
</form></div></body></html>`;

/* ---------- 源配置 ----------
 * kind 决定用哪套解析器；readable 表示「章节图片能拿到，可以在本站读」
 * imgHosts 是这个源的图床域名（后缀匹配，子域名自动放行）
 */
const SOURCES = {
  msd: {
    key: 'msd',
    label: '漫士多',
    kind: 'msd',
    origin: 'https://manshiduo.org',
    referer: 'https://manshiduo.org/',
    imgHosts: ['baipiaoguai.org'],
    readable: true,
    searchable: true,
  },
  // 异次元：搜索接口按 IP 封了 Cloudflare 出口（换 UA / 改 POST 都没用，实测只回 32 字节「搜索繁忙」），
  // 但目录、章节、图片从 CF 出口都正常。所以搜索改走自建 relay（relay/relay.py，跑在自有服务器上），
  // relay 不可用时自动回落到直连。
  ycymh: {
    key: 'ycymh',
    label: '异次元',
    kind: 'ycymh',
    origin: 'https://www.ycymh.com',
    referer: 'https://www.ycymh.com/',
    imgHosts: ['baipiaoguai.org'],
    readable: true,
    searchable: true,
    relay: true,
  },

  // 图库（tuku）、MangaBZ、漫画狗（dgm）都已下线，解析规则也一并删掉了：
  // 留着只会让 check 工具去验证已经不通的源，给人「一切正常」的错觉。
  // 想恢复的话：在 SOURCES 补元数据、rules.js 补一份规则、page.html 的 SOURCES 镜像补一行。
  // 漫画1234：日更 150~350 部，章节页是 JS 跳转，要再取一次阅读页才有图片
  wmh1234: {
    key: 'wmh1234',
    label: '漫画1234',
    kind: 'wmh1234',
    origin: 'https://m.wmh1234.com',
    referer: 'https://m.wmh1234.com/',
    imgHosts: ['wmh1234.wszwhg.net'],
    readable: true,
    searchable: true,
  },
  // 漫画狗（dgm）已移除：站方对绝大多数章节图直接返回 500，能读的只有极少数老作品，
  // 留着只会让人点进去满屏「这张没取到」。想恢复就在 SOURCES 和 page.html 各补一行。
};

const DEFAULT_SRC = 'msd';

/* ---------- 站点解析规则 ----------
 * 加一个新源 = SOURCES 里填元数据 + 这里填一份规则，**不用再写解析函数**。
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
    new TextEncoder().encode(`f${CACHE_FORMAT}\n${parts.join('\n')}`)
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

/** 页面专用 CSP：整站没有外链资源，全部收在本源内。
 *  style/script 需要 unsafe-inline（页面是单文件内联写法，暂无构建步骤）；
 *  frame-ancestors/base-uri/form-action 收紧，防止被别站嵌框或改 base。 */
const PAGE_CSP =
  "default-src 'self'; " +
  "img-src 'self' data:; " +
  "style-src 'self' 'unsafe-inline'; " +
  "script-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; " +
  "manifest-src 'self'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'none'; " +
  "form-action 'self'";

/* 上游请求超时：源站/图床卡住时，别把整个请求拖到 Workers 的 30 秒上限 */
const SOURCE_TIMEOUT = 12000; // 目录 / 章节 / 更新榜
const SEARCH_TIMEOUT = 8000; // 聚合搜索：慢源不能拖累其它源的结果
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
 * 目录和章节是两个最热的接口，内容以分钟计变化，没必要每次都回源。
 * 缓存键统一带 cacheTag()：解析规则一改，键就变，旧缓存自动失效（不用手动清）。
 * 只缓存成功响应；错误码每次都现查，免得一次抖动把 10 分钟的「下架」钉住。
 */
const COMIC_TTL = 600; // 目录 10 分钟
const CHAPTER_TTL = 1800; // 章节图片清单 30 分钟

/** 读缓存。命中时把 no-store 写回去：让浏览器别跟着缓存这份 JSON，
 *  否则用户按刷新拿到的还是旧目录，且服务端缓存失效了浏览器也不肯放手。 */
async function cacheGet(ck) {
  const hit = await caches.default.match(ck);
  if (!hit) return null;
  const res = new Response(hit.body, hit);
  res.headers.set('x-cache', 'HIT');
  res.headers.set('cache-control', 'no-store');
  return res;
}

/** 写缓存。放 waitUntil 里跑，不拖慢这次响应；失败（超限等）就当没缓存，静默忽略。 */
function cachePut(ck, res, ttl, ctx) {
  if (!res.ok || !ctx || !ctx.waitUntil) return;
  const body = res.clone().body;
  if (!body) return;
  ctx.waitUntil(
    caches
      .default
      .put(
        ck,
        new Response(body, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': `public, max-age=${ttl}`,
          },
        })
      )
      .catch(() => {})
  );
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

function hexToBytes(hex) {
  const clean = hex.replace(/[^0-9a-f]/gi, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

/* ---------- 章号解析（两个源共用） ---------- */

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cnToNum(raw) {
  if (/^\d+$/.test(raw)) return Number(raw);
  let total = 0;
  let unit = 0;
  for (const ch of raw) {
    if (ch in CN_DIGIT) unit = CN_DIGIT[ch];
    else if (ch === '十') {
      total += (unit || 1) * 10;
      unit = 0;
    } else if (ch === '百') {
      total += (unit || 1) * 100;
      unit = 0;
    } else if (ch === '千') {
      total += (unit || 1) * 1000;
      unit = 0;
    }
  }
  total += unit;
  return total > 0 ? total : null;
}

/** 从章节标题里取章号：第X章/话、番外N、"573 标题"、序章、完结 */
function chapNo(title) {
  const t = String(title);
  // 「卷」是图库单行本的写法（第1卷…第12卷），也算章号，否则那批章节会被丢掉
  // 支持小数（第71.5话），否则这种章节会变成「没有话号」
  let m = /第\s*(\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千两]{1,6})\s*[章话話回期节節卷]/.exec(t);
  if (m) {
    const v = /^\d/.test(m[1]) ? Number(m[1]) : cnToNum(m[1]);
    if (v != null) return v;
  }
  m = /^番外\s*(\d+|[零〇一二三四五六七八九十]{1,4})/.exec(t);
  if (m) {
    const n = cnToNum(m[1]);
    return n == null ? 9000 : 9000 + n;
  }
  m = /^(\d{1,5})\s*[\s.、,，:：\-—]/.exec(t);
  if (m) return Number(m[1]);
  if (/^(序|楔子)/.test(t)) return 0;
  if (/(完结|終章|终章|大结局)/.test(t)) return 99999;
  return null;
}

/** 同一章号可能有多条（源站重复上传/串源），保留多个候选，读的时候再挑。
 *  numberer 用来替换章号解析：异次元的「卷三 177」这种写法得先换算成全局话号。
 *  判重：标题去掉标点后相同、或一条只是「第N话」另一条带标题，就算同一话；
 *  标题完全不同的两条都保留，免得源站把两话错标成同一话时被吞掉。
 *  没有话号的条目（预告、后记…）按它在原列表里的位置插回去，不丢内容。 */
function cleanChapters(entries, maxAlt = 3, numberer = chapNo) {
  const norm = (s) => {
    let t = String(s || '');
    // 源站标题里会夹 &#92; / &amp; 这类实体，先还原，否则同一条目看起来完全不同
    t = t.replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    t = t.replace(/&#(\d+);?/g, (_, d) => String.fromCharCode(Number(d)));
    return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  };
  const stripNo = (t) =>
    t.replace(/^第[\d零〇一二三四五六七八九十百千两.]+[章话話回期节節卷]/, '').replace(/^[\d.]+/, '');
  // 同一话号下：标题完全一致、或去掉「第N话」后副标题互相包含（「第一季完结」vs「将会遇见的人们（第一季完结）」），
  // 就算重复上传；副标题完全不同的（源站把两话错标成同一话）保留两条，别吞内容。
  const sameChapter = (a, b) => {
    if (a === b) return true;
    const x = stripNo(a);
    const y = stripNo(b);
    if (!x || !y) return true;
    return x.length > 1 && y.length > 1 && (x.includes(y) || y.includes(x));
  };
  const byNo = new Map();
  const nulls = [];
  let lastNo = null;
  let seq = 0;
  for (const e of entries) {
    const no = numberer(e.name);
    if (no == null) {
      nulls.push({ name: e.name, key: norm(e.name), id: e.id, anchor: lastNo, order: seq++ });
      continue;
    }
    lastNo = no;
    const groups = byNo.get(no) || [];
    const key = norm(e.name);
    let g = groups.find((x) => sameChapter(norm(x.name), key));
    if (!g) {
      g = { no, name: e.name, ids: [e.id], order: seq++ };
      groups.push(g);
      byNo.set(no, groups);
    } else if (!g.ids.includes(e.id) && g.ids.length < maxAlt) {
      g.ids.push(e.id);
    }
  }

  // 无话号条目：同标题同位置的重复项合并成一条
  const nullGroups = [];
  for (const e of nulls) {
    const g = nullGroups.find((x) => x.key === e.key && x.anchor === e.anchor);
    if (g) {
      if (!g.ids.includes(e.id) && g.ids.length < maxAlt) g.ids.push(e.id);
    } else {
      nullGroups.push({ name: e.name, key: e.key, ids: [e.id], anchor: e.anchor, order: e.order });
    }
  }

  const numbered = [...byNo.values()].flat().sort((a, b) => a.no - b.no || a.order - b.order);
  const tail = new Map(); // anchor -> 插在那一话后面的无号条目
  for (const g of nullGroups) {
    if (g.anchor == null) continue;
    const list = tail.get(g.anchor) || [];
    list.push(g);
    tail.set(g.anchor, list);
  }
  const mk = (g, no) => ({ id: g.ids[0], alt: g.ids.slice(1), name: g.name, no });
  // 出现在任何有号章节之前的无号条目（基本都是最老的预告）排最前
  const out = nullGroups.filter((g) => g.anchor == null).map((g) => mk(g, null));
  for (let i = 0; i < numbered.length; i++) {
    const g = numbered[i];
    out.push(mk(g, g.no));
    const next = numbered[i + 1];
    if (!next || next.no !== g.no) {
      for (const ng of tail.get(g.no) || []) out.push(mk(ng, null));
    }
  }
  return out;
}

/* ---------- 鉴权 ----------
 * cookie 不再直接存令牌，而是「过期时间.HMAC 签名」的会话串：
 *   - 令牌只在 ?t= 首次解锁时出现一次，随后立刻 302 掉，地址栏/历史里不留
 *   - 换掉 SITE_TOKEN 等于让所有设备的会话立刻失效
 *   - cookie 里没有明文密码，单台设备泄露也只是这一条会话
 */
const SESSION_TTL = 180 * 24 * 3600; // 秒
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

/** 校验顺序：签名会话 → 老版本「cookie 存明文令牌」（自动升级）→ 首次 ?t= */
async function authState(request, url, env) {
  const cookie = readCookie(request, 'mk');
  if (cookie && (await sessionOk(env, cookie))) return { ok: true, upgrade: false };
  if (env.SITE_TOKEN && (await tokenEq(cookie, env.SITE_TOKEN))) return { ok: true, upgrade: true };
  const q = url.searchParams.get('t');
  if (env.SITE_TOKEN && q && (await tokenEq(q, env.SITE_TOKEN))) return { ok: true, upgrade: true };
  return { ok: false, upgrade: false };
}

const sessionCookie = (value) =>
  `mk=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`;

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

/** 搜索请求参数：普通站是 GET（undefined）；异次元必须 POST + 移动端 UA */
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

/** 章号解析器：默认走通用章号；'ycymhVol' 要先按局部锚点把「卷三 177」换算成全局话号 */
function makeNumberer(kind, names) {
  if (kind === 'ycymhVol') {
    const ctx = ycAnchors(names);
    return (n) => (YC_JUNK.test(n) ? null : ycGlobalNo(n, ctx));
  }
  return chapNo;
}

/**
 * 规则驱动的目录页解析。
 * @param {string} text 页面 HTML
 * @param {object} rule RULES[src]
 * @param {object} opts 传给 chapters 钩子的上下文（一般是 { comicId }）
 */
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

const parseSearch = (src, text) => parseSearchByRule(text, getRule(src));

/** 找到标记文字之前最近的一个章节链接（用来取上一章/下一章）
 *  漫士多：/chapter/<id>.html；异次元：/chapter/<漫画id>/<id>.html */
function linkBefore(text, marker) {
  const i = text.indexOf(marker);
  if (i < 0) return null;
  const seg = text.slice(0, i);
  const all = [...seg.matchAll(/href="\/chapter\/(?:[A-Za-z0-9]+\/)?([A-Za-z0-9]+)\.html"/g)];
  return all.length ? all[all.length - 1][1] : null;
}

/** 规则驱动的章节页解析：标题、加密参数、上一章/下一章 */
function parseChapterByRule(text, rule) {
  const c = rule.chapter || {};

  const title = unesc(pick(text, c.title));

  // 页面里的 JS 字符串带 \/ 和 \u002b 转义，JSON.parse 正好能处理这两种
  let params = null;
  const raw = c.params ? text.match(c.params) : null;
  if (raw) {
    try {
      params = JSON.parse('"' + raw[1].replace(/"/g, '\\"') + '"');
    } catch {
      params = null; // 参数被源站改坏了，交给上层报 no_params，而不是 500
    }
  }

  // 有的站没有 <span id="title">，标题只能从 <title> 里截：
  // 卷四 17 见众生_传武漫画在线阅读 - 异次元漫画
  let fallback = '';
  if (!title && c.titleFromDoc) {
    const docTitle = (text.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '';
    fallback = unesc(docTitle.split('_')[0].split(/\s+-\s+/)[0] || '').trim();
  }

  return {
    title: title || fallback,
    params,
    prev: c.prev ? linkBefore(text, c.prev) : null,
    next: c.next ? linkBefore(text, c.next) : null,
  };
}

const parseChapter = (src, text) => parseChapterByRule(text, getRule(src));

/* ---------- 解析：异次元（zhuimh 模板，与漫士多同一族） ---------- */

/** 「卷三 177 标题」「第三卷 95 标题」「卷三 第174回」→ { v: 3, n: 177 } */
const YC_VOL = /(?:第\s*([零〇一二三四五六七八九十两]+)\s*卷|卷\s*([零〇一二三四五六七八九十两]+))\s*(?:第\s*)?(\d{1,4})/;

function ycVolOf(name) {
  const m = YC_VOL.exec(name);
  if (!m) return null;
  const v = cnToNum(m[1] || m[2]);
  const n = Number(m[3]);
  return v && n ? { v, n } : null;
}

/**
 * 收集每卷的「锚点」和卷内最大话号。
 * 站点同一话会在标题里同时写两种编号，例如「第411话 第三卷 95 君王们的下落」→ 锚点 (M=95, N=411)。
 * 注意偏移不是固定的：源站每碰到一次公告/跳号就漂 +1（316→317→318→319），
 * 所以用「不超过这一话的最近锚点」算局部偏移，而不是拿全局众数。
 */
function ycAnchors(names) {
  const maxM = new Map();
  const anchors = new Map();
  for (const name of names) {
    const v = ycVolOf(name);
    if (!v) continue;
    maxM.set(v.v, Math.max(maxM.get(v.v) || 0, v.n));
    const g = /^第\s*(\d{1,5})\s*[话話章回]/.exec(name);
    if (!g) continue;
    const list = anchors.get(v.v) || [];
    list.push([v.n, Number(g[1])]);
    anchors.set(v.v, list);
  }
  for (const [k, list] of anchors) {
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    anchors.set(k, list.filter((x, i) => i === 0 || x[0] !== list[i - 1][0] || x[1] !== list[i - 1][1]));
  }
  return { maxM, anchors };
}

/** 卷内局部偏移：同号有多条脏数据时取 N 最大的那条（保持单调） */
function ycLocalOffset(ctx, v, m) {
  const list = ctx.anchors.get(v);
  if (!list || !list.length) return null;
  let pick = list[0];
  for (const [M, N] of list) if (M <= m) pick = [M, N];
  return pick[1] - pick[0];
}

/** 某一卷的偏移；卷里没有锚点就从相邻卷顺延（后一卷紧接前一卷最大话号） */
function ycOffset(ctx, v, m) {
  const list = ctx.anchors.get(v);
  if (list && list.length) {
    return m == null ? list[0][1] - list[0][0] : ycLocalOffset(ctx, v, m);
  }
  const vols = [...ctx.maxM.keys()].sort((a, b) => a - b);
  const below = vols.filter((x) => x < v && ctx.anchors.get(x)).pop();
  if (below != null) return ycLocalOffset(ctx, below, ctx.maxM.get(below)) + ctx.maxM.get(below);
  const above = vols.find((x) => x > v && ctx.anchors.get(x));
  if (above != null) return ycOffset(ctx, above, null) - ctx.maxM.get(v);
  return null;
}

/** 章号优先级：第N话 > 卷X M（换算）> "N 标题" > 第X条 */
function ycGlobalNo(name, ctx) {
  let m = /^第\s*(\d{1,5}|[零〇一二三四五六七八九十百两]{1,5})\s*[话話章回]/.exec(name);
  if (m) return cnToNum(m[1]);
  const v = ycVolOf(name);
  if (v) {
    const off = ycOffset(ctx, v.v, v.n);
    if (off != null) return off + v.n;
  }
  m = /^(\d{1,5})\s*[\s.、,，:：\-—]/.exec(name);
  if (m) return Number(m[1]);
  m = /^第\s*([零〇一二三四五六七八九十百两]+)\s*条/.exec(name);
  if (m) return cnToNum(m[1]);
  return null;
}

/** 站点公告/请假条，占着章节位但不是正文 */
const YC_JUNK = /公告|通知|请假|停更|休刊|感言|致歉|说明|抽奖|活动|延更|上架|延迟|更新计划|不更/;

// 目录页解析已并入通用执行器：ycymh 的差异全部写在 RULES.ycymh 里
// （章节正则需要漫画 id → chapters 写成函数；卷号要换算 → numberer: 'ycymhVol'）。

/**
 * 读一话。同一章号在源站常有多份重复上传（有的副本是死链、或页面没有 params），
 * 所以按「主 id → alt 候选」逐个试，第一个能解出图片的就用。
 */
async function ycymhChapter(src, comicId, chapterId, alts, env) {
  const started = Date.now();
  for (const cid of [chapterId, ...(alts || [])].slice(0, 3)) {
    // 最多试三份副本：每份 8 秒、整体 20 秒封顶，别让阅读页转半分钟
    if (Date.now() - started > 20000) break;
    let res;
    try {
      res = await fetchSource(src, chapterPath(src, cid, comicId), { timeout: 8000 });
    } catch {
      continue;
    }
    if (!res.ok) continue;
    const meta = parseChapter(src, await res.text());
    if (!meta.params) continue;
    try {
      const payload = await decryptParams(meta.params, env.AES_KEY_HEX);
      const images = (payload.images || []).filter((u) => /^https?:\/\//i.test(u));
      if (images.length) return { id: cid, title: meta.title, images, usedAlt: cid !== chapterId };
    } catch {
      /* 这一份坏了，试下一份 */
    }
  }
  return null;
}

/* ---------- 解密图片清单（漫士多 / 异次元共用） ---------- */

async function decryptParams(b64, keyHex) {
  const bin = atob(b64.replace(/-/g, '+').replace(/_/g, '/'));
  const raw = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);

  // 载荷结构：前 16 字节 = IV，之后 = 密文
  const iv = raw.subarray(0, 16);
  const ct = raw.subarray(16);

  const key = await crypto.subtle.importKey('raw', hexToBytes(keyHex), { name: 'AES-CBC' }, false, [
    'decrypt',
  ]);
  // AES-CBC + PKCS7：WebCrypto 会自动去掉填充，不需要自己处理
  const plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, ct);
  return JSON.parse(new TextDecoder().decode(plain));
}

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

/** 图片 CDN 属于哪个源，就用那个源的 Referer（防盗链是逐站校验的）
 *  baipiaoguai.org 是漫士多和异次元共用的图床，两家域名的 Referer 都放行（实测都是 200），
 *  所以这里取到第一个匹配的源（漫士多）不会互相打架。
 *  返回空字符串表示「故意不带 Referer」，给以后可能出现的「带 Referer 反而给占位图」的图床留口子。 */
function refererFor(target, env) {
  const host = target.hostname.toLowerCase();
  for (const s of Object.values(SOURCES)) {
    if (s.imgHosts.some((h) => host === h || host.endsWith('.' + h))) return s.referer ?? '';
  }
  return env.IMG_REFERER || 'https://manshiduo.org/';
}

/** 图片缓存键版本：只跟缓存格式走，不随解析规则刷新（否则改一次规则全部图重下） */
const IMG_CACHE_VER = `i${CACHE_FORMAT}`;

/** 图片请求头：Referer 按源的策略给，空字符串表示故意不带（见 refererFor） */
function imgHeaders(target, env) {
  const headers = {
    'user-agent': UA,
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
  const ref = refererFor(target, env);
  if (ref) headers.referer = ref;
  return headers;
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

  // 图床校验 Referer（裸请求 403），请求头由 imgHeaders 按源给
  let upstream;
  try {
    upstream = await fetchT(target.toString(), { headers: imgHeaders(target, env) }, IMAGE_TIMEOUT);
  } catch (e) {
    return json(
      { error: e && e.timeout ? 'upstream_timeout' : 'upstream_failed', hint: '图床没有响应', url: target.toString() },
      502
    );
  }

  if (!upstream.ok) {
    return json({ error: 'upstream_failed', status: upstream.status, url: target.toString() }, 502);
  }

  // 防盗链占位图：图床 301 到 /link/link.webp 时返回的是「请到本网站阅读」广告图，
  // 不能当漫画页发给前端，宁可报错让阅读器显示「这页没取到」
  if (upstream.url && /\/link\/link\.webp$/i.test(new URL(upstream.url).pathname)) {
    return json({ error: 'hotlink_placeholder', hint: '图床对外站只返回占位图', url: target.toString() }, 502);
  }

  // 图床偶尔会把错误页（HTML）当图片返回；本站是独立域名，直接拒掉，别让它以同源内容落进浏览器。
  // 只认位图后缀的类型：SVG 能带脚本，一旦以同源 image/svg+xml 返回就成了 XSS 口子，必须排除。
  // 部分 CDN 对 webp 只给 application/octet-stream，这种要放行。
  const IMG_TYPE_OK =
    /^image\/(?:jpeg|pjpeg|png|webp|gif|avif|apng|bmp|x-icon|vnd\.microsoft\.icon)\b/i;
  const ctype = upstream.headers.get('content-type') || '';
  const typeOk =
    !ctype || IMG_TYPE_OK.test(ctype) || /^application\/octet-stream$/i.test(ctype);
  if (!typeOk) {
    return json(
      { error: 'not_image', hint: '图床返回的不是位图（SVG/HTML 一律拒收）', type: ctype, url: target.toString() },
      502
    );
  }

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

/** 搜索请求：标了 relay 的源先走自建中转（绕开 CF 出口被源站封禁），
 *  中转不可用时回落到直连（直连会失败，但至少是「源站拦了」的明确提示）。
 *  注意：Worker 不能直接 fetch IP 字面量（会回 error 1003），所以 RELAY_URL
 *  必须是主机名——当前用 sslip.io 把 IP 包成主机名；有自有域名时换成 A 记录即可。 */
async function searchFetch(src, q, env) {
  const relay = env && env.RELAY_URL ? String(env.RELAY_URL).trim() : '';
  if (src.relay && relay) {
    const u =
      relay.replace(/\/+$/, '') +
      '/search?token=' + encodeURIComponent(String((env && env.RELAY_TOKEN) || '').trim()) +
      '&src=' + encodeURIComponent(src.key) +
      '&key=' + encodeURIComponent(q);
try {
      const r = await fetchT(u, { headers: { accept: 'text/html' } }, SEARCH_TIMEOUT);
      if (r.ok) return r;
    } catch (e) {
      // 中转连不上 / 超时：走下面的直连兜底
    }
  }
  return fetchSourceSafe(src, searchPath(src, q), {
    ...(searchRequest(src, q) || {}),
    timeout: SEARCH_TIMEOUT,
  });
}

async function searchOne(src, q, ctx, env) {
  const key = new Request(
    `https://manga-cache.internal/search?${await cacheTag()}&src=${src.key}&q=${encodeURIComponent(q)}`
  );
  const hit = await caches.default.match(key);
  if (hit) {
    const body = await hit.json();
    return body.items || [];
  }

  const res = await searchFetch(src, q, env);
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
    out = { error: String((e && e.message) || e) };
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
const SYNC_MAX_BOOKS = 300;
const SYNC_MAX_HIST = 2000;
const SYNC_MAX_GONE = 500;
const SYNC_KEY_RE = /^[A-Za-z0-9_:-]{3,60}$/;

async function syncStoreKey(env) {
  if (!env.SITE_TOKEN) return null;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('sync|' + env.SITE_TOKEN));
  const hash = [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `sync:v1:${hash}`;
}

/** 只收认识的字段、限制长度和条数：KV 里的东西不能由客户端随便塞 */
function cleanSyncDoc(body) {
  const doc = { at: Date.now(), shelf: [], hist: {}, gone: {} };

  for (const b of (Array.isArray(body && body.shelf) ? body.shelf : []).slice(0, SYNC_MAX_BOOKS)) {
    if (!b || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{2,40}$/.test(b.id)) continue;
    const src = String(b.src || DEFAULT_SRC).toLowerCase();
    if (!SOURCES[src]) continue;
    doc.shelf.push({
      id: b.id,
      src,
      title: String(b.title || '').slice(0, 200),
      author: String(b.author || '').slice(0, 120),
      cover: String(b.cover || '').slice(0, 600),
      total: Number(b.total) || 0,
      maxNo: Number(b.maxNo) || 0,
      series: String(b.series || '').slice(0, 120),
      readable: b.readable !== false,
      addedAt: Number(b.addedAt) || 0,
    });
  }

  const histIn = (body && body.hist) || {};
  for (const k of Object.keys(histIn).slice(0, SYNC_MAX_HIST)) {
    const h = histIn[k];
    if (!h || typeof h !== 'object' || !SYNC_KEY_RE.test(k)) continue;
    doc.hist[k] = {
      chapterId: String(h.chapterId || '').slice(0, 40),
      chapterName: String(h.chapterName || '').slice(0, 160),
      no: Number(h.no) || 0,
      comicTitle: String(h.comicTitle || '').slice(0, 200),
      comicId: String(h.comicId || '').slice(0, 40),
      src: String(h.src || '').slice(0, 20),
      index: Number(h.index) || 0,
      total: Number(h.total) || 0,
      ratio: Math.min(1, Math.max(0, Number(h.ratio) || 0)),
      ts: Number(h.ts) || 0,
    };
  }

  // 删除墓碑：没有它的话，「PC 上删掉的书」会被手机的旧书架原样复活
  const goneIn = (body && body.gone) || {};
  for (const k of Object.keys(goneIn).slice(0, SYNC_MAX_GONE)) {
    if (SYNC_KEY_RE.test(k)) doc.gone[k] = Number(goneIn[k]) || 0;
  }

  return doc;
}

/** 合并两份同步文档：书架按「源:ID」并集（同一条取 addedAt 新的、字段互补）、
 *  阅读进度按 ts 取新、墓碑按 ts 取大。
 *  客户端也有一份同样规则的 mergeRemote；这里再执行一遍，是因为「推」是并发写：
 *  手机上那份还停在 9 点的书架，如果在 PC 加完书之后才推上来，直接覆盖就会把新书顶掉。 */
function mergeSyncDocs(a, b) {
  const gone = {};
  for (const doc of [a, b]) {
    for (const [k, ts] of Object.entries((doc && doc.gone) || {})) {
      gone[k] = Math.max(gone[k] || 0, Number(ts) || 0);
    }
  }

  const byKey = new Map();
  for (const doc of [a, b]) {
    for (const bk of (doc && doc.shelf) || []) {
      const k = (bk.src || DEFAULT_SRC) + ':' + bk.id;
      const cur = byKey.get(k);
      if (!cur) { byKey.set(k, bk); continue; }
      const newer = (bk.addedAt || 0) >= (cur.addedAt || 0) ? bk : cur;
      const older = newer === bk ? cur : bk;
      byKey.set(k, { ...older, ...newer });
    }
  }
  // 墓碑晚于这本书的添加时间 → 确实在某台设备上删过，别复活
  for (const [k, ts] of Object.entries(gone)) {
    const cur = byKey.get(k);
    if (cur && ts > (cur.addedAt || 0)) byKey.delete(k);
  }

  const hist = {};
  for (const doc of [a, b]) {
    for (const [k, h] of Object.entries((doc && doc.hist) || {})) {
      const cur = hist[k];
      if (!cur || (h.ts || 0) > (cur.ts || 0)) hist[k] = h;
    }
  }

  // 超过上限时按时间倒序，保证 cleanSyncDoc 截断的是「最老的」而不是「刚加进来的」
  const shelf = [...byKey.values()];
  if (shelf.length > SYNC_MAX_BOOKS) shelf.sort((x, y) => (y.addedAt || 0) - (x.addedAt || 0));
  const keys = Object.keys(hist);
  if (keys.length > SYNC_MAX_HIST) {
    const sorted = keys.sort((x, y) => ((hist[y] || {}).ts || 0) - ((hist[x] || {}).ts || 0));
    const trimmed = {};
    for (const k of sorted) trimmed[k] = hist[k];
    return { shelf, hist: trimmed, gone };
  }

  return { shelf, hist, gone };
}

/** 落库前比较：内容没变就不写 KV。免费额度只有 1000 写/天，
 *  每 5 分钟一次的空推送不该消耗配额。书架顺序、hist/gone 的键序都先归一。 */
function syncDocEqual(a, b) {
  const canon = (d) => {
    const keyOf = (bk) => (bk.src || DEFAULT_SRC) + ':' + bk.id;
    const shelf = ((d && d.shelf) || []).slice().sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : keyOf(x) > keyOf(y) ? 1 : 0));
    const hist = Object.keys((d && d.hist) || {}).sort().map((k) => [k, d.hist[k]]);
    const gone = Object.keys((d && d.gone) || {}).sort().map((k) => [k, d.gone[k]]);
    return JSON.stringify({ shelf, hist, gone });
  };
  return canon(a) === canon(b);
}

/* ---------- 全站最近更新榜 ----------
 * 取各源自己的「最近更新」列表页，不需要书架、也不看用户收藏。
 * 每个源一次列表页抓取 → 边缘缓存 10 分钟（列表页变化以分钟计，10 分钟够新）。
 */
const RECENT_TTL = 600;
const RECENT_FAIL_TTL = 120; // 失败/空列表只短缓存，避免每次访问都卡 10 秒，也给源站恢复留机会
const RECENT_LIMIT = 20; // 各源更新页第一页的条数（漫士多/漫画1234 是 20，异次元 30）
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
      // 源站的「没有封面」用的是自己站内的一张 empty.png（不在图床白名单里，代理会 403），
      // 当成空封面交给前端画占位块
      cover: /\/empty\.png/i.test(it.cover) ? '' : it.cover,
      // MangaBZ 的「最新话」文字里拼了作品名（「海賊王 第1151話」），去掉避免和卡片标题重复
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

    /* ---------- 页面 ---------- */
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const auth = await authState(request, url, env);
      if (!auth.ok) {
        if (await authThrottled(request)) {
          return html('<!doctype html><meta charset="utf-8"><p>尝试太频繁了，等 10 分钟再试。</p>', 429, {
            'retry-after': String(AUTH_FAIL_TTL),
          });
        }
        return html(UNLOCK, 401);
      }
      // 首次 ?t= 解锁、或老版本明文令牌 cookie：换成签名会话并跳回干净地址
      if (auth.upgrade) {
        return new Response(null, {
          status: 302,
          headers: { location: '/', 'set-cookie': sessionCookie(await makeSession(env)) },
        });
      }
      return html(PAGE, 200, { 'cache-control': 'no-store' });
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
              const items = await searchOne(s, q, ctx, env);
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

        const items = groups.flatMap((g) => g.items);
        return json({
          ok: true,
          q,
          count: items.length,
          groups: groups.map((g) => ({
            src: g.src,
            label: g.label,
            count: g.count,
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
        // 否则全部模式下会变成「漫士多 20 条 → 漫画1234 20 条」的分段列表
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
            { error: 'bad_list', hint: '用法：/api/updates?list=msd:1234,wmh1234:5678（最多 30 部）' },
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
        if (!forceFresh) {
          const cached = await cacheGet(ck);
          if (cached) return cached;
        }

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

        const data = parseComic(src, await res.text(), id);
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
        const out = json({ ok: true, ...common, origin: src.origin, series: null, ...data });
        out.headers.set('x-cache', 'MISS');
        cachePut(ck, out, COMIC_TTL, ctx);
        return out;
      }

      /* ---------- 阅读 ---------- */
      if (url.pathname === '/api/chapter') {
        const id = (url.searchParams.get('id') || '').trim();
        if (!/^[A-Za-z0-9_-]{4,20}$/.test(id)) return json({ error: 'bad_id' }, 400);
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
          const cached = await cacheGet(ck);
          if (cached) return cached;
        }

        if (src.kind === 'ycymh') {
          // 章节地址是 /chapter/<漫画id>/<章节id>.html，必须带 comic
          if (!/^\d{4,10}$/.test(comicId)) {
            return json({ error: 'missing_comic', hint: '异次元的章节地址需要带上 &comic=<漫画ID>' }, 400);
          }
          if (!env.AES_KEY_HEX) return json({ error: 'missing_key' }, 500);
          const alts = rawAlt
            .split(',')
            .map((s) => s.trim())
            .filter((s) => /^\d{4,12}$/.test(s));

          const got = await ycymhChapter(src, comicId, id, alts, env);
          if (!got) {
            return json(
              { error: 'no_images', hint: '这一话的图片清单是空的（源站数据问题或副本都坏了）' },
              404
            );
          }
          const images = got.images.map(imgPath);
          const out = json({
            ok: true,
            src: src.key,
            chapterId: got.id,
            title: got.title,
            // 源站的「上一章/下一章」是乱的（卷四 17 的下一章指回卷三 174），
            // 交给前端按目录顺序推更靠谱
            prev: null,
            next: null,
            count: images.length,
            images,
            usedAlt: got.usedAlt,
          });
          out.headers.set('x-cache', 'MISS');
          cachePut(ck, out, CHAPTER_TTL, ctx);
          return out;
        }

        // 漫画1234 的章节地址是 /comic/<漫画id>/<章节id>.html，需要前端把 comic 带过来
        const res = await fetchSourceSafe(src, chapterPath(src, id, comicId));
        if (res.status === 404) {
          // 站点活着，只是这一话没了；同样不写健康度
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
          return json(fail, 502);
        }
        await markHealth(src, 'chapter', 'ok', '');

        const text = await res.text();
        const rule = getRule(src);
        const hook = rule.chapter && rule.chapter.images;

        /* 自定义取图：图库（章节页直链）、漫画1234（再跳一次阅读页）、
         * MangaBZ（逐页调 chapterimage.ashx 解 packer）都不走 AES 参数那套。 */
        if (typeof hook === 'function') {
          const get = (u, ref) =>
            fetchT(
              u,
              {
                headers: {
                  'user-agent': UA,
                  referer: ref || src.referer,
                  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
                  'accept-language': 'zh-CN,zh;q=0.9',
                },
                redirect: 'follow',
              },
              SOURCE_TIMEOUT
            ).then((r) => r.text());

          let got = null;
          try {
            got = await hook({ src, id, comicId, text, env, get });
          } catch {
            got = null; // 下游源站挂了/改版了，统一走下面的 no_images 文案
          }
          const images = Array.isArray(got) ? got : (got && got.images) || [];
          const title =
            (got && got.title) || unesc(pick(text, (rule.chapter || {}).title)) || '';
          if (!images.length) {
            await markHealth(src, 'chapter', 'source_changed', '章节页取图失败');
            return json(
              {
                error: 'no_images',
                src: src.key,
                label: src.label,
                hint: `${src.label}这一话的图片清单没取到（源站改版或图片接口暂时不可用），换一话或等会儿再试。`,
              },
              404
            );
          }
          // 这三个站的「上一章/下一章」要么没有、要么是试看版，交给前端按目录顺序推
          const out = json({
            ok: true,
            src: src.key,
            chapterId: id,
            title,
            prev: null,
            next: null,
            count: images.length,
            images: images.map(imgPath),
          });
          out.headers.set('x-cache', 'MISS');
          cachePut(ck, out, CHAPTER_TTL, ctx);
          return out;
        }

        const meta = parseChapter(src, text);
        if (!meta.params) {
          await markHealth(src, 'chapter', 'source_changed', '章节页没有加密参数');
          return json(
            {
              error: 'source_changed',
              src: src.key,
              label: src.label,
              hint: '章节页能打开，但取不到图片清单的加密参数——源站改结构了，或者改了加密方式。',
            },
            502
          );
        }
        if (!env.AES_KEY_HEX) return json({ error: 'missing_key' }, 500);

        let payload;
        try {
          payload = await decryptParams(meta.params, env.AES_KEY_HEX);
        } catch (e) {
          return json(
            { error: 'decrypt_failed', detail: String(e.message || e), hint: '密钥或算法被源站改了' },
            502
          );
        }

        const images = (payload.images || []).map(imgPath);
        const out = json({
          ok: true,
          src: src.key,
          chapterId: id,
          title: meta.title,
          prev: meta.prev,
          next: meta.next,
          count: images.length,
          images,
        });
        out.headers.set('x-cache', 'MISS');
        cachePut(ck, out, CHAPTER_TTL, ctx);
        return out;
      }

      if (url.pathname === '/img') {
        return await proxyImage(url, request, env, ctx);
      }

      return json(
        {
          routes: [
            '/',
            '/api/search?q=',
            '/api/search?q=&src=msd',
            '/api/comic?id=&src=',
            '/api/updates?list=msd:1234,wmh1234:5678',
            '/api/recent',
            '/api/recent?src=msd',
            '/api/sources',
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