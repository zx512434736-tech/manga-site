/** 找书：聚合搜索、全站更新榜、书架更新检查。 */
import { json, mapLimit } from '../http.js';
import { SOURCES } from '../sources.js';
import { clusterByTitle, relevance, RELEVANT_FLOOR, FILTER_TRIGGER } from '../titles.js';
import {
  FEED_KEY,
  UPD_CONCURRENCY,
  badSrc,
  comicSummary,
  getRule,
  pathsOf,
  pickSource,
  recentOne,
  searchOne,
} from '../app.js';

/** /api/search、/api/recent、/api/updates */
export async function handleDiscover({ url, ctx }) {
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
          const items = await searchOne(s, q, ctx);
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

    /* 各源结果拼起来之后：先按「标题像不像查询」排序，再按「同名」聚类。
     * 源站搜索普遍偏宽，搜「海贼王」会带出只因站内标签命中的无关条目，
     * 原来它们和其它结果混在一起，读者得自己筛。
     *
     * 过滤是有前提的：至少 FILTER_TRIGGER 条过 RELEVANT_FLOOR 才敢丢其余。
     * 用英文名/别名搜时（所有标题都 0 分），原样返回，不能变成「没搜到」——
     * 那会被理解成源站挂了，比多几条无关结果糟得多。 */
    const merged = groups.flatMap((g) => g.items);
    const scored = merged.map((it) => ({ it, s: relevance(q, it.title) }));
    const kept = scored.filter((x) => x.s >= RELEVANT_FLOOR);
    const use = kept.length >= FILTER_TRIGGER ? kept : scored;
    use.sort((a, b) => b.s - a.s);
    const items = clusterByTitle(use.map((x) => x.it));

    /* 过滤之后各源还剩几条：顶部「漫画1234 9 条」必须和下面的卡片数对得上，
     * 否则读者会以为结果被吞了。rawCount 留着给排查用。 */
    const shown = new Map();
    for (const it of items) shown.set(it.src, (shown.get(it.src) || 0) + 1);

    return json({
      ok: true,
      q,
      count: items.length,
      filtered: merged.length - items.length,
      groups: groups.map((g) => ({
        src: g.src,
        label: g.label,
        count: shown.get(g.src) || 0,
        rawCount: g.count,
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
    // 否则全部模式下会变成「漫画1234 20 条 → W漫画 12 条」的分段列表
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
        { error: 'bad_list', hint: '用法：/api/updates?list=wmh1234:1234,wmanhua:623（最多 30 部）' },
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
  return null;
}
