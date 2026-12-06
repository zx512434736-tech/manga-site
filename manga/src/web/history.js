/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, save, LS } from './store.js';
import { itemKey } from './text.js';

  /** 已读记录只保留最近读过的若干部：否则书架搬了几百部之后，这个对象会把 localStorage 撑满 */
  const READ_KEEP = 60;
  function pruneRead(m) {
    const keys = Object.keys(m);
    if (keys.length <= READ_KEEP) return;
    const hist = load(LS.hist, {});
    const ts = (k) => (hist[k] && hist[k].ts) || 0;
    keys.sort((a, b) => ts(b) - ts(a));
    for (const k of keys.slice(READ_KEEP)) delete m[k];
  }

  function markRead(src, comicId, chapterId) {
    const m = load(LS.read, {});
    const k = itemKey(src, comicId);
    (m[k] = m[k] || {})[chapterId] = 1;
    pruneRead(m);
    save(LS.read, m);
  }

export { READ_KEEP, pruneRead, markRead };
