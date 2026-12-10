/**
 * 多设备同步文档的纯函数（合并 / 清洗 / 比较）
 *
 * 分离出来的原因：这是唯一会「写坏云端数据」的地方，
 * 而它的三条规则（并集、墓碑、按时间取新）都能脱离 Worker 单测。
 * 源列表通过参数注入，测试里不必拖着整张 SOURCES 表。
 */

/**
 * 两条阅读记录里取「更靠后」的那条。
 *
 * 不能只看 ts：阅读器在 visibilitychange / pagehide 时都会 persist()，
 * 哪怕位置一点没动也把 ts 刷成现在。于是「电脑切到后台」就能把手机上读得更远的
 * 记录抢走——实测表现就是手机读到第 21 话，刷新后回到第 19 话。
 *
 * 规则：话号大的胜；话号相同（或两边都没话号）才比 ts。
 * 代价：回头重读旧章节不会把「继续阅读」拉回去。这一条是故意的，追更时
 * 「读得最远」才是用户认知里的进度。
 */
export function newerHist(a, b) {
  if (!a) return b;
  if (!b) return a;
  const an = Number(a.no) || 0;
  const bn = Number(b.no) || 0;
  if (an !== bn) return bn > an ? b : a;
  return (Number(b.ts) || 0) > (Number(a.ts) || 0) ? b : a;
}

/* ---------------- 设备角色 ----------------
 * 用在「两台都在线、但只在一台上看」的情形：没在看的那台必须闭嘴。
 * 它每次切后台都会 persist 一次，哪怕位置一点没动也把 ts 刷成现在，
 * 于是它停着的那一话会以「最新」的名义盖掉真正在读的那台。
 *
 * full：正常推拉（默认）
 * pull：只拉不推——照样能看到别的设备读到哪，但自己的状态永不写回云端
 * off ：完全不参与同步
 */
export const SYNC_ROLES = ['full', 'pull', 'off'];

export function normRole(v) {
  const s = String(v || '').toLowerCase();
  return SYNC_ROLES.includes(s) ? s : 'full';
}

export const canPush = (role) => normRole(role) === 'full';
export const canPull = (role) => normRole(role) !== 'off';

/**
 * 这次 persist 值不值得写。
 *
 * 同一话、位置只差不到 1% 的（滚动节流、恢复进度后的 scrollTo、切后台、关页）
 * 一律不写，免得刷新 ts。只有真的读到新位置才推进 ts，
 * 它才配当合并时判断先后的依据（见 newerHist）。
 */
export function shouldPersist(cur, next) {
  if (!cur || !next) return true;
  if (String(cur.chapterId || '') !== String(next.chapterId || '')) return true;
  return Math.abs((Number(cur.ratio) || 0) - (Number(next.ratio) || 0)) >= 0.01;
}

export function makeSyncTools({ isKnownSrc, defaultSrc }) {
  const SYNC_MAX_BOOKS = 300;
  const SYNC_MAX_HIST = 2000;
  const SYNC_MAX_GONE = 500;
  const SYNC_KEY_RE = /^[A-Za-z0-9_:-]{3,60}$/;

  /** 只收认识的字段、限制长度和条数：KV 里的东西不能由客户端随便塞 */
  function cleanSyncDoc(body) {
    const doc = { at: Date.now(), shelf: [], hist: {}, gone: {} };

    for (const b of (Array.isArray(body && body.shelf) ? body.shelf : []).slice(0, SYNC_MAX_BOOKS)) {
      if (!b || typeof b.id !== 'string' || !/^[A-Za-z0-9_-]{2,40}$/.test(b.id)) continue;
      const src = String(b.src || defaultSrc).toLowerCase();
      if (!isKnownSrc(src)) continue;
      doc.shelf.push({
        id: b.id,
        src,
        title: String(b.title || '').slice(0, 200),
        author: String(b.author || '').slice(0, 120),
        cover: String(b.cover || '').slice(0, 600),
        total: Number(b.total) || 0,
        maxNo: Number(b.maxNo) || 0,
        series: String(b.series || '').slice(0, 120),
        readable: b.readable !== false,
        addedAt: Number(b.addedAt) || 0,
      });
    }

    const histIn = (body && body.hist) || {};
    for (const k of Object.keys(histIn).slice(0, SYNC_MAX_HIST)) {
      const h = histIn[k];
      if (!h || typeof h !== 'object' || !SYNC_KEY_RE.test(k)) continue;
      doc.hist[k] = {
        chapterId: String(h.chapterId || '').slice(0, 40),
        chapterName: String(h.chapterName || '').slice(0, 160),
        no: Number(h.no) || 0,
        comicTitle: String(h.comicTitle || '').slice(0, 200),
        comicId: String(h.comicId || '').slice(0, 40),
        src: String(h.src || '').slice(0, 20),
        index: Number(h.index) || 0,
        total: Number(h.total) || 0,
        ratio: Math.min(1, Math.max(0, Number(h.ratio) || 0)),
        ts: Number(h.ts) || 0,
      };
    }

    // 删除墓碑：没有它的话，「PC 上删掉的书」会被手机的旧书架原样复活
    const goneIn = (body && body.gone) || {};
    for (const k of Object.keys(goneIn).slice(0, SYNC_MAX_GONE)) {
      if (SYNC_KEY_RE.test(k)) doc.gone[k] = Number(goneIn[k]) || 0;
    }

    return doc;
  }

  /** 合并两份同步文档：书架按「源:ID」并集（同一条取 addedAt 新的、字段互补）、
   *  阅读进度按 ts 取新、墓碑按 ts 取大。
   *  客户端也有一份同样规则的 mergeRemote；这里再执行一遍，是因为「推」是并发写：
   *  手机上那份还停在 9 点的书架，如果在 PC 加完书之后才推上来，直接覆盖就会把新书顶掉。 */
  function mergeSyncDocs(a, b) {
    const gone = {};
    for (const doc of [a, b]) {
      for (const [k, ts] of Object.entries((doc && doc.gone) || {})) {
        gone[k] = Math.max(gone[k] || 0, Number(ts) || 0);
      }
    }

    const byKey = new Map();
    for (const doc of [a, b]) {
      for (const bk of (doc && doc.shelf) || []) {
        const k = (bk.src || defaultSrc) + ':' + bk.id;
        const cur = byKey.get(k);
        if (!cur) { byKey.set(k, bk); continue; }
        const newer = (bk.addedAt || 0) >= (cur.addedAt || 0) ? bk : cur;
        const older = newer === bk ? cur : bk;
        byKey.set(k, { ...older, ...newer });
      }
    }
    // 墓碑晚于这本书的添加时间 → 确实在某台设备上删过，别复活
    for (const [k, ts] of Object.entries(gone)) {
      const cur = byKey.get(k);
      if (cur && ts > (cur.addedAt || 0)) byKey.delete(k);
    }

    const hist = {};
    for (const doc of [a, b]) {
      for (const [k, h] of Object.entries((doc && doc.hist) || {})) {
        hist[k] = newerHist(hist[k], h);
      }
    }

    // 超过上限时按时间倒序，保证 cleanSyncDoc 截断的是「最老的」而不是「刚加进来的」
    const shelf = [...byKey.values()];
    if (shelf.length > SYNC_MAX_BOOKS) shelf.sort((x, y) => (y.addedAt || 0) - (x.addedAt || 0));
    const keys = Object.keys(hist);
    if (keys.length > SYNC_MAX_HIST) {
      const sorted = keys.sort((x, y) => ((hist[y] || {}).ts || 0) - ((hist[x] || {}).ts || 0));
      const trimmed = {};
      for (const k of sorted) trimmed[k] = hist[k];
      return { shelf, hist: trimmed, gone };
    }

    return { shelf, hist, gone };
  }

  /** 落库前比较：内容没变就不写 KV。免费额度只有 1000 写/天，
   *  每 5 分钟一次的空推送不该消耗配额。书架顺序、hist/gone 的键序都先归一。 */
  function syncDocEqual(a, b) {
    const canon = (d) => {
      const keyOf = (bk) => (bk.src || defaultSrc) + ':' + bk.id;
      const shelf = ((d && d.shelf) || []).slice().sort((x, y) => (keyOf(x) < keyOf(y) ? -1 : keyOf(x) > keyOf(y) ? 1 : 0));
      const hist = Object.keys((d && d.hist) || {}).sort().map((k) => [k, d.hist[k]]);
      const gone = Object.keys((d && d.gone) || {}).sort().map((k) => [k, d.gone[k]]);
      return JSON.stringify({ shelf, hist, gone });
    };
    return canon(a) === canon(b);
  }


  return { cleanSyncDoc, mergeSyncDocs, syncDocEqual };
}
