/**
 * 图片代理（/img）+ 图片探测（/api/imgprobe）
 *
 * 从 index.js 拆出来的第三块（2026-12-08）。这是全站唯一「按别人的 URL 去取东西」的地方，
 * 也就是唯一可能被当成公开代理利用的地方，所以白名单、端口、类型判断、防盗链重试都集中在这里，
 * 并给能脱离网络判断的纯函数配了单测（src/../test/imgproxy.test.mjs）。
 *
 * 约束没变：图片不落地，只在边缘缓存里待着；缓存键带 CACHE_FORMAT，不随解析规则刷新。
 */

import { SOURCES } from './sources.js';
import { UA } from './ua.js';
import { CACHE_FORMAT } from './cache.js';
import { SEC_HEADERS, fetchT, json } from './http.js';
import { healSig, stripSig, sigExpiryMs } from './imgsig.js';

// 图片地址统一走本地代理；带版本号是为了绕开浏览器里已缓存（immutable 一年）的旧错误图
export const IMG_VER = '2';
export const imgPath = (u) => '/img?u=' + encodeURIComponent(u) + '&v=' + IMG_VER;

const IMAGE_TIMEOUT = 15000; // 图片（图床偶尔很慢，给宽一点）

/** 只有「源站声明的图床」+ 环境变量里额外放行的主机能过。
 *  子域匹配按「.host 结尾」判，`evilwmanhua.com` 与 `wmanhua.com.evil.com` 都过不了。
 * @param {URL} target @param {{ ALLOWED_IMG_HOSTS?: string }} env @returns {boolean}
 */
export function hostAllowed(target, env) {
  const list = (env.ALLOWED_IMG_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const s of Object.values(SOURCES)) list.push(...s.imgHosts);
  const host = target.hostname.toLowerCase();
  return list.some((h) => host === h || host.endsWith('.' + h));
}

/** 图片 CDN 属于哪个源，就用那个源的 Referer（防盗链是逐站校验的）。
 *  返回空字符串表示「故意不带 Referer」，给以后可能出现的「带 Referer 反而给占位图」的图床留口子；
 *  ALLOWED_IMG_HOSTS 里那些不属于任何源的额外主机会落到这条兜底上。 */
export function refererFor(target, env) {
  const host = target.hostname.toLowerCase();
  for (const s of Object.values(SOURCES)) {
    if (s.imgHosts.some((h) => host === h || host.endsWith('.' + h))) return s.referer ?? '';
  }
  return env.IMG_REFERER || '';
}

/** 图片缓存键版本：只跟缓存格式走，不随解析规则刷新（否则改一次规则全部图重下） */
const IMG_CACHE_VER = `i${CACHE_FORMAT}`;

/** 图片请求头：Referer 按源的策略给，空字符串表示故意不带（见 refererFor）。
 *  withRef=false 用于「带外站 Referer 反而被拒」的图床：去掉 Referer 重试一次。 */
export function imgHeaders(target, env, withRef = true) {
  const headers = {
    'user-agent': UA,
    accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9',
  };
  const ref = withRef ? refererFor(target, env) : '';
  if (ref) headers.referer = ref;
  return headers;
}

const IMG_TYPE_OK =
  /^image\/(?:jpeg|pjpeg|png|webp|gif|avif|apng|bmp|x-icon|vnd\.microsoft\.icon)\b/i;

/** 这个 content-type 能不能当图发给浏览器。
 *  只认位图：SVG 能带脚本，一旦以同源 image/svg+xml 返回就成了 XSS 口子，必须排除。
 *  没有 content-type 的放行（有些图床就不给），application/octet-stream 也放行（webp 常见）。
 * @param {string} ctype @returns {boolean}
 */
export const imgTypeOk = (ctype) =>
  !ctype || IMG_TYPE_OK.test(ctype) || /^application\/octet-stream$/i.test(ctype);

/** 是不是防盗链占位图：图床 301 到 /link/link.webp 时返回的是「请到本网站阅读」广告图。
 * @param {string} [u] 最终落地的地址 @returns {boolean}
 */
export const hotlinkPlaceholder = (u) => {
  if (!u) return false;
  try {
    return /\/link\/link\.webp$/i.test(new URL(u).pathname);
  } catch {
    return false;
  }
};

/* 图片探测：只问上游「现在什么情况」，不下载整图。
 * 边缘缓存命中就直接说命中——命中还黑，那是前端的事了，跟图床无关。 */
export async function probeImage(url, env) {
  const raw = healSig(url.searchParams.get('u') || '');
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
    out.hotlink = hotlinkPlaceholder(out.final);
  } catch (e) {
    out.ms = Date.now() - t0;
    out.error = e.timeout ? '超时（8 秒内上游没回响应头）' : String((e && e.message) || e);
  }
  return json(out);
}

export async function proxyImage(url, request, env, ctx) {
  const raw0 = url.searchParams.get('u');
  if (!raw0) return json({ error: 'missing_u' }, 400);
  /* 先把过期的 st/e 剥掉再发：图床对过期签名回 410，而同一张图去掉签名反而 200
   * （见 imgsig.js）。放在最前面还有一个好处——缓存键落在裸地址上，后续同图直接命中，
   * 不会每 30 分钟又去撞一次 410。签名仍在有效期时原样保留，不动源站的防盗链意图。 */
  const raw = healSig(raw0);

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

  /** 判断这次取回来的东西能不能当图用：能用给 {res,ctype}，不能用给 {bad} */
  const judge = (res) => {
    if (!res.ok) {
      return { bad: { error: 'upstream_failed', status: res.status, url: target.toString() } };
    }
    // 防盗链占位图不能当漫画页发给前端，宁可报错让阅读器显示「这页没取到」
    if (hotlinkPlaceholder(res.url)) {
      return { bad: { error: 'hotlink_placeholder', hint: '图床对外站只返回占位图', url: target.toString() } };
    }
    // 图床偶尔会把错误页（HTML）当图片返回；本站是独立域名，直接拒掉，别让它以同源内容落进浏览器
    const ctype = res.headers.get('content-type') || '';
    if (!imgTypeOk(ctype)) {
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
  /* 再兜一层：签名看着还有效（e 在未来）但图床照样判 410/401/403——源站换过密钥，
   * 或者我们的时钟比图床慢。这时剥掉签名再取一次，能救一页是一页。
   * raw === raw0 说明前面那步没剥（真剥过就没必要再来一遍）。 */
  const sigRejected = (b) =>
    !!b && b.error === 'upstream_failed' &&
    (b.status === 410 || b.status === 401 || b.status === 403) &&
    raw === raw0 && sigExpiryMs(raw0) > 0;
  if (got.bad && sigRejected(got.bad)) {
    const bare = stripSig(raw0);
    try {
      got = judge(await fetchT(bare, { headers: imgHeaders(new URL(bare), env) }, IMAGE_TIMEOUT));
    } catch {
      /* 剥了还不行，就按第一次的失败原因回前端 */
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
