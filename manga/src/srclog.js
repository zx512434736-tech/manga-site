/**
 * 源站账本：按源 / 按天 / 按能力 / 按结果，把「跟源站到底发生了什么」记进 KV。
 *
 * 为什么需要它：`/api/sources` 的健康度用的是 Cache API 的 5 分钟滚动窗口，
 * 只在「此刻」有意义——出事那一刻过去就查不到了。于是每次「这个源怎么又挂了」
 * 都只能靠猜：是出口被拦、被限流，还是源站自己宕机？是偶发还是持续一整天？
 * 这里把它落成 KV，按北京时间的日期分桶，留 60 天，事后能翻。
 *
 * 只记「这次请求真的跟源站交换过」的结果：
 *   - 边缘缓存命中 / KV 清单命中 → 不记（那不是源站的状态）
 *   - 作品下架、这一话没了、参数错、本站内部错误 → 不记（既不是源站故障，也不是它能用的证据）
 *
 * 写的时候是 read-modify-write：KV 没有原子自增，同一格并发写会丢计数。
 * 这个账本只用来判断「趋势」，而真正高频的缓存命中根本不记账，回源本身受
 * 目录 10 分钟 / 章节 30 分钟缓存约束，够稀疏。真要精确到个位数得换 Durable Object。
 */

const STAT_TTL = 60 * 24 * 3600; // 秒，留 60 天
const CN_OFFSET = 8 * 3600 * 1000; // UTC+8，无夏令时，固定偏移即可
const DAY_MS = 86400 * 1000;
const PREFIX = 'stat:';
const MAX_DAYS = 30;

/** 北京时间日期，YYYYMMDD。只用来分桶，不参与展示，所以不用 Intl。 */
export function dayOf(ts = Date.now()) {
  return new Date(ts + CN_OFFSET).toISOString().slice(0, 10).replace(/-/g, '');
}

/** 一格的键：源 × 天 × 能力 × 结果。字段里不会出现冒号（源 key / op / state 都是标识符） */
export const statKey = (day, srcKey, op, state) => `${PREFIX}${day}:${srcKey}:${op}:${state}`;

/**
 * 记一笔。返回写进去的那格（单测用），失败静默——记账不该影响阅读。
 * @param {{FEED?: KVNamespace}} env
 * @param {string} srcKey 源 key（wmh1234 / wmanhua）
 * @param {string} op comic | chapter | search | recent | updates
 * @param {string} state ok | source_blocked | source_throttled | source_timeout |
 *                      source_unreachable | source_down | source_changed | source_failed | fallback
 */
export async function bumpSource(env, srcKey, op, state) {
  if (!env || !env.FEED || !srcKey || !op || !state) return null;
  const key = statKey(dayOf(), srcKey, op, state);
  let rec = null;
  try {
    rec = await env.FEED.get(key, 'json');
  } catch {
    rec = null; // 读不到就当从 0 开始，宁可少算也别丢这一笔
  }
  const now = Date.now();
  const next = { n: ((rec && rec.n) || 0) + 1, first: (rec && rec.first) || now, last: now };
  try {
    await env.FEED.put(key, JSON.stringify(next), { expirationTtl: STAT_TTL });
  } catch {
    return null;
  }
  return next;
}

/**
 * 读最近 days 天的账本，聚合成「日期 → 源 → 能力 → 结果 → { n, last }」，
 * 直接把 JSON 丢给人看也读得懂。
 * @param {{FEED?: KVNamespace}} env
 * @param {{days?: number, now?: number}} [opts]
 */
export async function readStats(env, { days = 7, now = Date.now() } = {}) {
  if (!env || !env.FEED) return {};
  const want = new Set();
  const span = Math.min(Math.max(days | 0 || 7, 1), MAX_DAYS);
  for (let i = 0; i < span; i++) want.add(dayOf(now - i * DAY_MS));

  const names = [];
  // 分页上限只是防「键被人塞爆」时把自己拖死；正常量级一天不到十条
  for (let page = 0, cursor; page < 20; page++) {
    let got;
    try {
      got = await env.FEED.list({ prefix: PREFIX, cursor });
    } catch {
      return {};
    }
    for (const k of got.keys || []) names.push(k.name);
    if (got.list_complete) break;
    cursor = got.cursor;
  }

  const rows = await Promise.all(
    names.map(async (name) => {
      const [, day, srcKey, op, state] = name.split(':');
      if (!want.has(day) || !srcKey || !op || !state) return null;
      let rec = null;
      try {
        rec = await env.FEED.get(name, 'json');
      } catch {
        return null;
      }
      if (!rec || !rec.n) return null;
      return { day, srcKey, op, state, n: rec.n, last: rec.last || 0 };
    })
  );

  const out = {};
  for (const r of rows) {
    if (!r) continue;
    const byDay = (out[r.day] = out[r.day] || {});
    const bySrc = (byDay[r.srcKey] = byDay[r.srcKey] || {});
    const byOp = (bySrc[r.op] = bySrc[r.op] || {});
    byOp[r.state] = { n: r.n, last: r.last };
  }
  return out;
}

/** 会被记账的接口。图片代理、同步、健康度这些不碰源站（或不是源站的事），不在里面。 */
export const TALLIED_PATHS = ['/api/comic', '/api/chapter', '/api/search', '/api/recent', '/api/updates'];

/* 这些不是「源站怎么了」：本站内部错误、参数错、作品下架/这一话没了、同步不可用。
 * 不记，否则账本里会混进一堆跟出口/封禁无关的噪声，结论就看不出来了。 */
const IGNORABLE = /^(?:internal|bad_\w*|missing_\w*|method_not_allowed|dead_link|not_readable|no_recent_source|sync_unavailable|too_large|recent_missing)$/;

/**
 * 从一次响应里读出「这次到底跟源站发生了什么」。
 *
 * x-cache 是缓存层写的来源标记，各接口的取值：
 *   MISS       真的回源了，拿到了内容
 *   KV / KV-STALE  章节清单来自 KV（KV-STALE 是回源失败、退回 30 天前的清单）
 *   HIT / STALE    边缘缓存命中（STALE 是「先给旧的、后台再刷」）
 * 只有 MISS 和 KV-STALE 算「这次跟源站交换过」。
 *
 * 纯函数（不碰 env / 网络），形状都取自线上实测的 JSON，方便单测。
 * @returns {{src:string, op:string, state:string}[]}
 */
export function outcomesOf(path, params, xc, _status, body) {
  const out = [];
  // body 读不出来（流已断、不是 JSON）就什么都不知道：宁可不记，也不能把一次 500 记成 ok
  if (!body || typeof body !== 'object') return out;
  const push = (src, op, state) => {
    if (src && state) out.push({ src: String(src), op, state: String(state) });
  };
  const bodyErr = body && typeof body === 'object' ? String(body.error || '') : '';
  const cached = xc === 'HIT' || xc === 'STALE';

  if (path === '/api/comic') {
    if (cached) return out; // 没碰源站
    push(params.get('src'), 'comic', bodyErr || 'ok');
  } else if (path === '/api/chapter') {
    if (cached || xc === 'KV') return out;
    // KV-STALE：源站这次没给（超时/5xx/404），退到 KV 里旧清单。失败是真实的，
    // 但页面还能看，所以单独记成 fallback，免得跟「真的读不了」混在一起。
    push(params.get('src'), 'chapter', xc === 'KV-STALE' ? 'fallback' : bodyErr || 'ok');
  } else if (path === '/api/search' || path === '/api/recent') {
    const op = path === '/api/search' ? 'search' : 'recent';
    for (const g of (body && body.groups) || []) push(g && g.src, op, (g && g.error) || 'ok');
  } else if (path === '/api/updates') {
    for (const it of (body && body.list) || []) {
      if (!it || it.dead) continue; // 下架不算故障
      push(it.src, 'updates', it.error || 'ok');
    }
  }
  return out.filter((o) => !IGNORABLE.test(o.state));
}
