/** 体检与源健康度：给自己看的两块状态接口，走鉴权。 */
import { json } from '../http.js';
import { SOURCES } from '../sources.js';
import { readStats } from '../srclog.js';
import { FEED_KEY, HEALTH_OPS, OP_LABEL, SEVERITY, deepProbe, readHealth } from '../app.js';

/** /api/health、/api/sources */
export async function handleOps({ url, env }) {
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
    /* 账本默认不返回：前端每次打开书架都会问这个接口，它不该顺带读几十个 KV 键。
     * 要历史就显式带 ?history=天数（1–30，默认 7）：/api/sources?history=7 */
    const histDays = url.searchParams.get('history');
    const history = histDays === null ? null : await readStats(env, { days: Number(histDays) || 7 });
    return json({ ok: true, ts: Date.now(), sources: list, ...(history ? { history } : {}) });
  }
  return null;
}
