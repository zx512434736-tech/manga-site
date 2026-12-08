/**
 * 服务端响应缓存（目录 / 章节）+ 过期后的后台刷新
 *
 * 缓存键统一带 cacheTag()：解析规则一改，键就变，旧缓存自动失效（不用手动清）。
 * 只缓存成功响应；错误码每次都现查，免得一次抖动把「下架」钉住。
 *
 * 为什么单独成文件：SWR 的判定（新鲜/过期/保留多久）是纯粹的时间逻辑，
 * 但以前埋在请求处理里，只能靠线上观察。拆出来后可以用假的 Cache Storage 单测。
 */

/** 过期后还留多久：这段时间里「先给旧的、后台再刷」，过了才真正回源等结果 */
export const STALE_TTL = 6 * 3600;

/** 缓存格式版本：改动缓存里的数据形状时 +1，旧条目自然失活。
 *  放在这里而不是 index.js，是因为图片代理的缓存键也要用它（src/imgproxy.js）；
 *  图片是内容寻址的，只跟这个版本走，不随解析规则刷新，免得改一次规则全量重下。 */
export const CACHE_FORMAT = 3;

/**
 * 读缓存。
 * @returns {null | { res: Response, stale: boolean }}
 *   stale 只对「写入了 x-cached-at 的条目」有意义；老条目没有这个头 → 当成新鲜，
 *   等它按自己的 max-age 自然过期。
 */
export async function cacheGet(ck, ttl) {
  const hit = await caches.default.match(ck);
  if (!hit) return null;
  const at = Number(hit.headers.get('x-cached-at')) || 0;
  const stale = at > 0 && Date.now() - at > ttl * 1000;
  const res = new Response(hit.body, hit);
  res.headers.set('x-cache', stale ? 'STALE' : 'HIT');
  // 让浏览器别跟着缓存这份 JSON，否则按刷新拿到的还是旧目录
  res.headers.set('cache-control', 'no-store');
  return { res, stale };
}

/**
 * 写缓存。放 waitUntil 里跑，不拖慢这次响应；失败（超限等）就当没缓存，静默忽略。
 * staleWindow > 0 时，条目在 ttl 之后还会保留一段时间供 SWR 使用。
 */
export function cachePut(ck, res, ttl, ctx, staleWindow = 0) {
  if (!res.ok || !ctx || !ctx.waitUntil) return;
  const body = res.clone().body;
  if (!body) return;
  ctx.waitUntil(
    caches.default
      .put(
        ck,
        new Response(body, {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-cached-at': String(Date.now()),
            'cache-control': `public, max-age=${ttl + staleWindow}`,
          },
        })
      )
      .catch(() => {})
  );
}

/** 同一个键同时只刷一次：预取下一章时可能连着来好几个过期请求 */
const refreshing = new Set();

/**
 * 过期但还能用：把「回源 + 解析」丢到后台跑，这次先把旧数据给出去。
 * load 由调用方提供，保证刷新和正常请求走同一段代码，不会出现两套结果。
 */
export function refreshLater(ck, load, ttl, ctx) {
  if (!ctx || !ctx.waitUntil) return;
  const key = ck.url;
  if (refreshing.has(key)) return;
  refreshing.add(key);
  ctx.waitUntil(
    load()
      .then((r) => {
        if (r && r.ok) cachePut(ck, r, ttl, ctx, STALE_TTL);
      })
      .catch(() => {})
      .finally(() => refreshing.delete(key))
  );
}