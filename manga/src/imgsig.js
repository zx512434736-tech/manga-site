/**
 * 图床地址签名（?st=…&e=<unix 秒>）的时效处理
 *
 * 由来（2026-12-12 线上事故）：漫画1234 的图床给每张图都带 st/e 签名，而 e 是
 * 「当天 0 点 UTC」——折成北京时间就是当天 08:00 失效。我们的图片清单要在三个
 * 地方过夜：
 *   1) KV 持久层，30 天（chstore.js 说的「地址保持源站原样」）
 *   2) 边缘缓存 30 分钟
 *   3) 前端会话缓存 + 预取
 * 08:00 一过，存量清单里的签名全部作废，图床对过期签名直接 410 Gone；
 * 同一张图去掉签名反而 200（.jpg / .webp 都能取到，见 12-12 实测）。
 * 表现就是每天早上八点后整站黑图，而链接本身没错、图也还在。
 *
 * 所以出口统一做一次「过期就剥」：
 *   签名还有效 → 原样用，不擅自丢掉源站的防盗链意图
 *   签名已过期 → 剥掉 st/e，让图床按裸地址给图
 *
 * 注意是「过期才剥」而不是「一律剥」：万一哪天图床开始强制校验签名，无脑剥会
 * 把整条链路弄挂；只救已经确认失效的那部分，最坏也只是退回原来的 410，不会更差。
 */

/** 这套签名固定是这两个参数；只认成对出现的，避免把别的站点的 ?e= 当过期时间 */
const SIG_KEYS = ['st', 'e'];

/** 保留一点时钟余量：e 只精确到秒，且服务端与客户端时钟可能差几十秒 */
const CLOCK_SKEW_MS = 60 * 1000;

/** 是不是「带这套签名」的 http(s) 地址 */
function hasSig(url) {
  return url.searchParams.has('st') && url.searchParams.has('e');
}

/**
 * 签名过期时刻（毫秒时间戳）。没有签名、不是 http(s)、e 不像 unix 秒 → 返回 0。
 * @param {string} u @returns {number}
 */
export function sigExpiryMs(u) {
  if (typeof u !== 'string' || !u) return 0;
  let url;
  try {
    url = new URL(u);
  } catch {
    return 0;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 0;
  if (!hasSig(url)) return 0;
  const e = url.searchParams.get('e') || '';
  // 9–12 位数字才当 unix 秒：见过把 e 用作别的含义的图床，别误判
  if (!/^\d{9,12}$/.test(e)) return 0;
  return Number(e) * 1000;
}

/**
 * 去掉 st/e。不是 http(s) 地址、或本来就没有签名 → 原样返回（保持引用不变）。
 * @param {string} u @returns {string}
 */
export function stripSig(u) {
  if (typeof u !== 'string' || !u) return u;
  let url;
  try {
    url = new URL(u);
  } catch {
    return u;
  }
  if (!hasSig(url)) return u;
  let changed = false;
  for (const k of SIG_KEYS) {
    if (url.searchParams.has(k)) {
      url.searchParams.delete(k);
      changed = true;
    }
  }
  return changed ? url.toString() : u;
}

/**
 * 签名过期就换成裸地址，否则原样返回。
 * 出口（章节接口、图片代理、前端直连）都走这一个判定，避免各写一套。
 * @param {string} u @param {number} [now] 便于测试注入
 * @returns {string}
 */
export function healSig(u, now = Date.now()) {
  const exp = sigExpiryMs(u);
  if (!exp) return u;
  return exp - CLOCK_SKEW_MS > now ? u : stripSig(u);
}
