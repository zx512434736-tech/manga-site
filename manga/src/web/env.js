/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, save, LS } from './store.js';
// 源清单全站只有一份：和后端共用 src/sources.js。
// 以前这里手写一份镜像，漏改时后端能搜到、前端 SOURCES[k] 是 undefined，
// 点进去只看到「没认出这是哪个受支持源的地址」。现在两边 import 同一个对象。
import { SOURCES } from '../sources.js';

  const APP = document.getElementById('app');

  /* 解析指纹。服务端发页面时会把下面这个占位符换成当前解析代码的哈希，
   * 所以「改了 chapters.js」这件事会随下一次页面加载自动传到浏览器。
   * 页面是 no-store、每次网络取，比 Service Worker 的更新更早生效
   * （实测浏览器要两次刷新才会换上新 SW，用户就一直在看上一版的旧目录）。 */
  const APP_EPOCH = '__PSIG__';
  /* 指纹变了就把 SW 里那批目录整批作废。离线时不清：清了也补不回来，
   * 等联网那次加载再处理。 */
  const epochReady = (async () => {
    try {
      if (localStorage.getItem('mk.epoch') === APP_EPOCH) return;
      // 离线时清了也补不回来，别把标记写下去，等联网那次加载再处理
      if (navigator.onLine === false) return;
      localStorage.setItem('mk.epoch', APP_EPOCH);
      if (!window.caches) return;
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.indexOf('mk-api-') === 0).map((k) => caches.delete(k)));
    } catch {}
  })();

  // 与 Worker 共用同一份清单（见文件顶部 import）。
  // 已经下线的源（漫士多、异次元、包子漫画…）不在这里列，书架里的旧条目会自动进
  // 「来源已下线」区块，点卡片就能在现存源里搜同名作品换过去。
  const ALL = Object.keys(SOURCES);
  // 能进「最近更新」榜的源（保留 noFeed 兼容：以后有连不上的源可以直接标）
  const FEED_SRCS = ALL.filter((k) => !SOURCES[k].noFeed);
  // 书架筛选（全部 / 单个源），和「搜索用哪个源」无关——搜索永远是全源聚合
  const curFilter = () => {
    const k = load(LS.filter, 'all');
    return k === 'all' || SOURCES[k] ? k : 'all';
  };
  const setFilter = (k) => { if (k === 'all' || SOURCES[k]) save(LS.filter, k); };

  let toastTimer = 0;
  function toast(msg) {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('on'), 2600);
  }

export { APP, APP_EPOCH, epochReady, SOURCES, ALL, FEED_SRCS, curFilter, setFilter, toast };
