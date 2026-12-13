/**
 * app —— 全站共享的 worker 侧逻辑（与「谁在什么路径下调它」无关）
 *
 * 2026-12-13 从 index.js 原样搬出：拆分前 dispatch 一个函数 745 行、20 个端点，
 * 改 /api/chapter 或 /img 时要在同一个 if 链里翻。这里只搬「不关心路由」的部分：
 * 源解析、回源与故障分类、健康度、缓存键、章节清单、聚合抓取。
 *
 * 这份文件不 import 任何 routes/*，方向是单向的：index.js → routes/* → app.js。
 * 反过来（app 去 import 路由）会成环，也会让「共享逻辑」重新长出路由知识。
 */
import { RULES, unesc, pick, parseSearchByRule } from './rules.js';
import { UA } from './ua.js';
import { cleanChapters, makeNumberer, PARSER_SIG } from './chapters.js';
import { SOURCES } from './sources.js';
import { makeSyncTools } from './sync.js';
import { CACHE_FORMAT } from './cache.js';
import { unpackChapter, CH_STORE_TTL } from './chstore.js';
import { SOURCE_TIMEOUT, fetchT, json } from './http.js';
import { imgPath, imgHeaders } from './imgproxy.js';
import { healSig } from './imgsig.js';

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
 * CACHE_FORMAT 本身放在 cache.js：图片代理（imgproxy.js）的缓存键也要用它。
 */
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

/** 取 src 参数：没写返回 null（由调用方决定怎么处理），写了但不认识也返回 null。
 *  以前打错一个字（?src=msdd）会静默返回漫士多的数据，看着像"搜到了"，很难发现。
 *  注意别再退回 SOURCES[DEFAULT_SRC]：DEFAULT_SRC 是同步文档用的占位符 'unknown'，
 *  它不在 SOURCES 里，退回去拿到的是 undefined —— 那样"没写 src"和"写错 src"
 *  就分不出来了，未知路径会被一起判成 bad_src。 */
function pickSource(url) {
  const k = (url.searchParams.get('src') || '').trim().toLowerCase();
  return k ? SOURCES[k] || null : null;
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

/** 只支持带 src 的接口忘了给 src：跟 bad_src 分开报，否则提示会是
 *  「没有这个源，可用：…」，而其实一个源都没选，容易被误解成打错了字。 */
const SRC_REQUIRED = ['/api/comic', '/api/chapter'];
function missingSrc(url) {
  return json(
    {
      error: 'missing_src',
      path: url.pathname,
      hint: `这个接口必须带 src=，可用：${Object.keys(SOURCES).join(' / ')}`,
    },
    400
  );
}

/** 路由清单：既当未知路径的 404，也是「漏给参数时不知道该拼什么」的现成参考 */
function routesIndex() {
  return json(
    {
      error: 'not_found',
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
        '/api/srcprobe?u=https://站点/book/123/',
        '/img?u=',
      ],
    },
    404
  );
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

/** 章节响应统一从这里出：图片地址在出站时才换成 /img 代理路径，KV 里存的始终是源站原图。
 *  出站前过一次 healSig：图床的 st/e 签名只到「当天 0 点 UTC」为止，而 KV 存 30 天、
 *  边缘缓存 30 分钟，签名早就过期了——过期签名会让图床回 410，去掉反而 200。 */
function chapterPayload(src, id, got, cacheState, extra) {
  const out = json({
    ok: true,
    src: src.key,
    chapterId: id,
    title: got.title || '',
    prev: null,
    next: null,
    count: got.images.length,
    images: got.images.map((u) => imgPath(healSig(u))),
    ...(extra || {}),
  });
  out.headers.set('x-cache', cacheState);
  // 别让浏览器按缓存这份 JSON：清单可能来自 KV，前端按需自己决定要不要 fresh
  out.headers.set('cache-control', 'no-store');
  return out;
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

const parseComic = (src, text, id) => {
  const rule = getRule(src);
  // 目录要二次接口的源由规则自己声明：有 paths.chaptersApi 就走 API，否则同步正则
  if (rule && rule.paths && rule.paths.chaptersApi) return parseComicViaApi(src, rule, text, id);
  return parseComicByRule(text, rule, { comicId: id });
};

/**
 * 目录需要二次接口的源（规则里声明了 paths.chaptersApi + comic.parseApi）。
 *
 * 以前这里写死 `kind === 'wmanhua'`，等于「加一个这类源就得回来改 index.js」。
 * 现在由规则自己声明，加源只动 sources.js + rules.js。
 *
 * 接口失败就整条失败，**不降级成详情页里那几条**——否则用户会以为这本书只有
 * 几条目录，比报错更糟。标题/作者/封面仍然从详情页取。
 */
async function parseComicViaApi(src, rule, text, id) {
  const method = rule.comic.apiMethod || 'POST';
  const res = await fetchSourceSafe(src, rule.paths.chaptersApi(id), { method });
  if (!res.ok) {
    const err = new Error(`章节接口 HTTP ${res.status}`);
    err.fail = sourceFailure(src, res.status);
    throw err;
  }
  const got = rule.comic.parseApi(await res.text());
  // 详情页只用来取标题/作者/封面，chapters 传 null 免得白解析页面里那几条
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

/* ---------- 搜索 ---------- */

// 聚合搜索：各源并发、各自超时，慢源不影响别的源返回。
// 曾经是 8s，但漫画1234 在晚高峰会抖到 8~20s（首页甚至整分钟不回），
// 8s 会把本来能成的请求砍掉，搜索直接一片红。放到 12s 与目录页一致，
// 仍远低于 Workers 30s 的墙钟上限。
const SEARCH_TIMEOUT = 12000;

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
  /* 缓存键带 v2：2026-12-10 修掉 comicSummary 漏 await 的 bug 之前，
   * 接口类源（wmanhua）的摘要一律被写成了「已下架」并缓存 15 分钟。
   * 换键版本让那批脏结果立刻作废，不用等自然过期。 */
  const ck = new Request(
    `https://manga-cache.internal/upd?v2&${await cacheTag()}&src=${src.key}&id=${id}`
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
      // 必须 await：目录要二次接口的源（API 类）parseComic 返回的是 Promise，
      // 漏掉 await 会读到 undefined → total 0 → 被当成「作品已下架」。
      const data = await parseComic(src, text, id);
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
    /* 失败只留 2 分钟；「已下架」也只留 5 分钟。
     * 源站维护期经常整站回 404 一阵子，按 15 分钟缓存会让书架角标挂着「已下架」很久，
     * 看起来像书架里的书被删了 —— 这个错觉比多问一次源站贵得多。 */
    const ttl = out.error ? 120 : out.dead ? 300 : UPD_TTL;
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

/* 出口：只导出路由与 index 真正要用的名字，别的都留在文件内部 */
export {
  DEFAULT_SRC,
  cleanSyncDoc,
  mergeSyncDocs,
  syncDocEqual,
  cacheTag,
  getRule,
  pathsOf,
  pickSource,
  badSrc,
  missingSrc,
  SRC_REQUIRED,
  routesIndex,
  COMIC_TTL,
  CHAPTER_TTL,
  kvGetChapter,
  kvPutChapter,
  chapterPayload,
  fetchSourceSafe,
  comicPath,
  chapterPath,
  sourceFailure,
  HEALTH_OPS,
  OP_LABEL,
  SEVERITY,
  markHealth,
  readHealth,
  parseComic,
  searchOne,
  comicSummary,
  UPD_CONCURRENCY,
  SYNC_MAX_BYTES,
  syncStoreKey,
  recentOne,
  FEED_KEY,
  buildFeed,
  deepProbe,
};
