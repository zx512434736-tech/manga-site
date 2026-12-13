/**
 * manga —— 自用漫画阅读站后端（Worker 入口）
 *
 * 这个文件现在只剩三件事：**鉴权关卡、路由顺序、记账外壳**。
 * 端点实现按域拆在 routes/ 下，共享逻辑在 app.js，方向是单向的：
 *
 *   index.js  →  routes/*.js  →  app.js  →  叶子模块（rules/http/cache/...）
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

/* 拆分（2026-12-13）时定下的四条不变量，动这个文件前先看一眼：
 *
 *  1. 记账必须留在 fetch 外层（下面的 tallySourceOutcomes）。它读的是「响应里的事实」
 *     （x-cache + body 的 error），埋进任何一个路由分支都会只剩「我方以为发生了什么」，
 *     而且分支有十几处，漏一处账本就有洞。
 *  2. 页面里的 __PSIG__ 占位符全站只有一处（routes/pages.js），换 PARSER_SIG 也只在那一处。
 *     构建脚本会断言它恰好出现一次，别在别处再拼一份。
 *  3. cacheTag() 只有一个实现（app.js）。解析规则一改，边缘缓存整片失效靠的就是它；
 *     任何路由自己拼缓存键都必须带上它，否则新旧解析结果会串。
 *  4. x-cache 的语义不变：MISS 回源 / KV 清单命中 / KV-STALE 用旧清单顶上。
 *     前端、账本、诊断面板都按这三种值判断，新增分支时不要造第四种。
 */
import { bumpSource, outcomesOf, TALLIED_PATHS } from './srclog.js';
import { makeSession, sessionCookie, authState, authThrottled } from './auth.js';
import { json } from './http.js';
import { buildFeed } from './app.js';
import { handleStatic } from './routes/static.js';
import { handlePages } from './routes/pages.js';
import { handleOps } from './routes/ops.js';
import { handleDiscover } from './routes/discover.js';
import { handleSync } from './routes/sync.js';
import { handleMedia } from './routes/media.js';
import { handleReading } from './routes/reading.js';

/* ---------- 路由 ---------- */

/** 真正的路由。包在 dispatch 外面那一层（见文件尾的 fetch）只做一件事：记账。 */
async function dispatch(request, env, ctx) {
  const url = new URL(request.url);

  /* 静态资源 → 页面 → 解锁 → ping：这一组在鉴权关卡之前，
   * 顺序不能调（解锁页自己要用图标和 manifest，ping 也不该要令牌）。 */
  const early = handleStatic(url) || (await handlePages({ request, url, env }));
  if (early) return early;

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
    /* 顺序即优先级，每个 handler 不命中就返回 null。
     * 新增端点：加进对应域的文件，再在这里登记——它一定会排在鉴权关卡之后。 */
    const d = { request, url, env, ctx };
    return (
      (await handleOps(d)) ||
      (await handleDiscover(d)) ||
      (await handleSync(d)) ||
      (await handleMedia(d)) ||
      (await handleReading(d))
    );
  } catch (e) {
    // 连接层失败（fetchSourceSafe 抛出来的）已经不是「服务器内部错误」了，如实报给前端
    if (e && e.fail) return json(e.fail, 502);
    return json({ error: 'internal', detail: String((e && e.message) || e) }, 500);
  }
}

/* ---------- 源站账本（见 srclog.js） ---------- */

const TALLY = new Set(TALLIED_PATHS);

/** 记一笔源站账。
 *
 *  为什么包在路由外面，而不是在每个处理分支里记：分支有十几处，漏一处账本就有洞，
 *  而且分支里只有「我方认为发生了什么」，这里读到的是「响应里写的事实」——
 *  回源还是缓存命中（x-cache）、哪个源报了哪种错（body 里的 src/error），一次性都在。
 *
 *  用 clone 读 body，不阻塞响应；解析失败就当这笔没记，绝不把记账做成新的故障点。 */
function tallySourceOutcomes(request, res, env, ctx) {
  if (!env || !env.FEED || !ctx || !ctx.waitUntil || !res) return; // 本地 wrangler dev 没绑 KV 也能跑
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (!TALLY.has(url.pathname)) return;
  const xc = res.headers.get('x-cache') || '';
  let tap;
  try {
    tap = res.clone();
  } catch {
    return;
  }
  ctx.waitUntil(
    (async () => {
      let body = null;
      try {
        body = await tap.json();
      } catch {
        body = null;
      }
      for (const o of outcomesOf(url.pathname, url.searchParams, xc, res.status, body)) {
        await bumpSource(env, o.src, o.op, o.state);
      }
    })().catch(() => {})
  );
}

export default {
  async fetch(request, env, ctx) {
    const res = await dispatch(request, env, ctx);
    tallySourceOutcomes(request, res, env, ctx);
    return res;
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
