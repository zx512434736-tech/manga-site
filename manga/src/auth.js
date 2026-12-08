/**
 * 鉴权：会话签名 + 老 cookie 兼容 + 失败限流
 *
 * 从 index.js 拆出来的第二块（2026-12-08）。这块逻辑最不可能「一眼改对」，
 * 却也最难在线上观察（只能看 403/429），所以单独成文件并配单测：
 * 签名被篡改、过期、换 token 失效、老 mk= 换发、错误令牌——全部可以在 node 里跑。
 *
 * 运行时只依赖 WebCrypto（Workers 与 Node 18+ 都有）和 caches（限流用），没有别的耦合。
 */

/* cookie 不再直接存令牌，而是「过期时间.HMAC 签名」的会话串：
 *   - 令牌只在 ?t= 首次解锁时出现一次，随后立刻 302 掉，地址栏/历史里不留
 *   - 换掉 SITE_TOKEN 等于让所有设备的会话立刻失效
 *   - cookie 里没有明文密码，单台设备泄露也只是这一条会话
 */
export const SESSION_TTL = 180 * 24 * 3600; // 秒
// __Host- 前缀：浏览器强制要求 Secure + Path=/ 且不带 Domain，别的子域写不进同名 cookie。
// 老版本用的是 mk=（没有前缀），authState 会把它换发成新的，登录状态不会丢。
export const COOKIE = '__Host-mk';
export const AUTH_FAIL_LIMIT = 40; // 同一 IP 每 10 分钟允许的失败次数
export const AUTH_FAIL_TTL = 600;

let sessionKeyCache = null; // { token, promise }

/** 会话签名密钥：由 SITE_TOKEN 派生，换 token 即换密钥（所有会话同时失效） */
export function sessionKey(env) {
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

/** 造一条会话串。ttl 只在测试里传负数造假过期，正常运行取默认值。
 * @param {{ SITE_TOKEN?: string }} env
 * @param {number} [ttl] 有效秒数
 * @returns {Promise<string>}
 */
export async function makeSession(env, ttl = SESSION_TTL) {
  const exp = Date.now() + ttl * 1000;
  const sig = await crypto.subtle.sign('HMAC', await sessionKey(env), new TextEncoder().encode(String(exp)));
  return `${exp}.${b64u(sig)}`;
}

/** @param {{ SITE_TOKEN?: string }} env @param {unknown} value @returns {Promise<boolean>} */
export async function sessionOk(env, value) {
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
export async function tokenEq(a, b) {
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

/** @param {Request} request @param {string} name @returns {string} */
export function readCookie(request, name) {
  const raw = request.headers.get('cookie') || '';
  for (const part of raw.split(/;\s*/)) {
    if (part.startsWith(name + '=')) return part.slice(name.length + 1);
  }
  return '';
}

/** 校验顺序：签名会话 → 老版本 cookie（自动换发）→ 首次 ?t=
 * @param {Request} request
 * @param {URL} url
 * @param {{ SITE_TOKEN?: string }} env
 * @returns {Promise<{ ok: boolean, upgrade: boolean }>}
 */
export async function authState(request, url, env) {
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

/** @param {string} value @returns {string} */
export const sessionCookie = (value) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_TTL}`;

/** 只对「鉴权失败」计数：正常浏览完全不受影响；同 IP 10 分钟失败太多次直接 429
 * @param {Request} request @returns {Promise<boolean>} true 表示这次该回 429
 */
export async function authThrottled(request) {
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
