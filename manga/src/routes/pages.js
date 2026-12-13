/** 页面壳与解锁 —— 都在鉴权关卡之前（页面自己负责报 401 / 302）。 */
import PAGE from '../page.html';
import { PARSER_SIG } from '../chapters.js';
import { json, html } from '../http.js';
import { makeSession, sessionCookie, authState, authThrottled, tokenEq, AUTH_FAIL_TTL } from '../auth.js';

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

/** /unlock、/、/api/ping：命中返回 Response，否则 null */
export async function handlePages({ request, url, env }) {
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
  return null;
}
