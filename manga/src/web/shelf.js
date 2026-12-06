/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, save, LS, shelfMemo } from './store.js';
import { itemKey, shelfTitle, bookKey } from './text.js';

  const goneMap = () => load(LS.gone, {});
  function markGone(key) {
    const g = goneMap();
    g[key] = Date.now();
    save(LS.gone, g);
  }

  /** 源站有时一本书有两个详情页（链接不同、章节数也不同），算同一本 */
  function sameBook(a, b) {
    if ((a.src || 'msd') !== (b.src || 'msd')) return false;
    if (!a.title || !b.title || shelfTitle(a.title) !== shelfTitle(b.title)) return false;
    const aa = shelfTitle(a.author);
    const ba = shelfTitle(b.author);
    return !aa || !ba || aa === ba;
  }

  /** 读书架时顺手合并同源同名条目：优先保留有阅读进度的那条（章节 id 跟页面绑定，不能混着搬）。
   *  结果缓存在 shelfMemo，写 LS.comics 时失效：一次渲染里 shelf() 会被调用十几次，
   *  每次都 JSON.parse 一遍再去重，300 部书架白白花掉上百毫秒。 */
  function shelf() {
    if (shelfMemo.list) return shelfMemo.list;
    const list = load(LS.comics, []);
    if (list.length < 2) { shelfMemo.list = list; return list; }

    // 第一遍只分桶：没有任何同名条目就直接返回，连 hist / read / upd 都不用读
    const boxes = new Map();
    for (const b of list) {
      const k = bookKey(b);
      const box = boxes.get(k);
      if (box) box.push(b); else boxes.set(k, [b]);
    }
    let hasDup = false;
    for (const box of boxes.values()) if (box.length > 1) { hasDup = true; break; }
    if (!hasDup) { shelfMemo.list = list; return list; }

    const histAll = load(LS.hist, {});
    const readAll = load(LS.read, {});
    const updAll = load(LS.upd, {});
    const hasProgress = (b) => !!(histAll[itemKey(b.src, b.id)] || readAll[itemKey(b.src, b.id)]);
    const out = [];
    const seen = new Map(); // bookKey -> 已放进 out 的条目（连它在 out 里的下标一起记）
    let dirty = false;
    let hDirty = false;
    let rDirty = false;
    let uDirty = false;
    for (const b of list) {
      const k = bookKey(b);
      let slot = seen.get(k);
      if (!slot) { slot = []; seen.set(k, slot); }
      const hit = slot.find((x) => sameBook(x.b, b));
      if (!hit) {
        slot.push({ b, i: out.length });
        out.push(b);
        continue;
      }
      dirty = true;
      const cur = hit.b;
      let keep = cur;
      let drop = b;
      if (hasProgress(b) && !hasProgress(cur)) { keep = b; drop = cur; }
      else if (hasProgress(b) === hasProgress(cur) && (b.total || 0) > (cur.total || 0)) { keep = b; drop = cur; }
      // 两条都读过就留在先加入的那条，阅读记录不动
      keep.cover = keep.cover || drop.cover;
      if (!keep.author) keep.author = drop.author;
      keep.readable = keep.readable !== false && drop.readable !== false;
      keep.addedAt = Math.min(keep.addedAt || Date.now(), drop.addedAt || Date.now());
      out[hit.i] = keep;
      hit.b = keep;
      const dk = itemKey(drop.src, drop.id);
      if (histAll[dk]) { delete histAll[dk]; hDirty = true; }
      if (readAll[dk]) { delete readAll[dk]; rDirty = true; }
      if (updAll[dk]) { delete updAll[dk]; uDirty = true; }
    }
    if (hDirty) save(LS.hist, histAll);
    if (rDirty) save(LS.read, readAll);
    if (uDirty) save(LS.upd, updAll);
    if (dirty) save(LS.comics, out); // 这里会清快照，所以赋值放在它后面
    shelfMemo.list = out;
    return out;
  }

  /** 早期版本只按漫画 ID 存进度；把老数据搬进「源:ID」键（幂等，只跑一次） */
  function migrateLocalKeys() {
    if (load(LS.migrated, false)) return;
    const books = shelf();
    for (const lsKey of [LS.hist, LS.read]) {
      const m = load(lsKey, {});
      let dirty = false;
      for (const k of Object.keys(m)) {
        if (k.includes(':')) continue;
        const val = m[k];
        // 同一个 ID 可能被多个源收藏：给每个源都复制一份，宁可多不可少
        const owners = books.filter((b) => String(b.id) === k);
        if (!owners.length) owners.push({ src: 'msd', id: k });
        for (const b of owners) {
          const nk = itemKey(b.src, b.id);
          if (!m[nk]) m[nk] = val;
        }
        delete m[k];
        dirty = true;
      }
      if (dirty) save(lsKey, m);
    }
    save(LS.migrated, true);
  }

  function putOnShelf(c, src) {
    const list = shelf();
    const s = src || 'msd';
    let i = list.findIndex((x) => (x.src || 'msd') === s && String(x.id) === String(c.comicId));
    const twin = i < 0 ? list.findIndex((x) => sameBook(x, { src: s, title: c.title, author: c.author })) : -1;
    if (i >= 0) {
      // 同一本书：刷新元数据和章节总数
      list[i] = {
        ...list[i],
        title: c.title || list[i].title,
        author: c.author || list[i].author,
        cover: c.cover || list[i].cover,
        total: c.total || list[i].total,
        series: c.series || list[i].series || '',
        readable: c.readable !== false,
      };
    } else if (twin >= 0) {
      const old = list[twin];
      const dk = itemKey(old.src, old.id);
      const hasProgress = !!(load(LS.hist, {})[dk] || load(LS.read, {})[dk]);
      if (hasProgress) {
        // 已有进度：章节 id 和详情页绑定，不能换 id，只补元数据
        list[twin] = {
          ...old,
          title: c.title || old.title,
          author: c.author || old.author,
          cover: c.cover || old.cover,
          readable: old.readable !== false && c.readable !== false,
        };
      } else {
        // 没进度：直接用本次这个链接（一般章节更全），旧链接的更新缓存作废
        const upd = load(LS.upd, {});
        if (upd[dk]) { delete upd[dk]; save(LS.upd, upd); }
        list[twin] = {
          id: c.comicId, src: s,
          title: c.title || old.title, author: c.author || old.author,
          cover: c.cover || old.cover, total: c.total || old.total,
          series: c.series || old.series || '',
          readable: c.readable !== false,
          addedAt: old.addedAt || Date.now(),
        };
      }
    } else {
      list.unshift({
        id: c.comicId, src: s,
        title: c.title || '', author: c.author || '',
        cover: c.cover || '', total: c.total || 0,
        series: c.series || '',
        readable: c.readable !== false,
        addedAt: Date.now(),
      });
    }
    save(LS.comics, list);
  }

export { goneMap, markGone, sameBook, shelf, migrateLocalKeys, putOnShelf };
