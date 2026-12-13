/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { toast } from './env.js';
import { load, save, LS } from './store.js';
import { migrateLocalKeys } from './shelf.js';
import { syncNow, pushSync, SYNC_PULL_EVERY, SYNC_PULL_MIN, SYNC_PUSH_EVERY } from './sync.js';
import { READ_KEEP, pruneRead } from './history.js';
import { route } from './router.js';
import { initImgLine } from './imgline.js';
import { openSrcHealth } from './srchealth.js';

  window.addEventListener('hashchange', route);

  /* 打开就拉一次远端：手机上打开也能接上电脑看到的地方（30 分钟内不重复拉）。
     推送分两条路：切后台 / 关页时用 keepalive 发（体积小才发），
     外加可见时每 5 分钟补推一次 —— 大书架的 keepalive 会超限，靠这条兜住。 */
  if (Date.now() - (Number(load(LS.syncAt, 0)) || 0) > SYNC_PULL_EVERY) {
    syncNow('pull').then((r) => {
      if (r && r.ok && r.merged) toast(`已同步 ${r.merged} 条阅读记录`);
    }).catch(() => {});
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { pushSync(true); return; }
    /* 回到前台也要拉一次：手机从后台唤醒时看到的还是离开那一刻的进度，
     * 而电脑那边可能刚读过去几分钟。30 分钟的长节流只保留给「首次打开」，
     * 切前台用 1 分钟的短节流，免得来回切换把 GET 打满。 */
    if (Date.now() - (Number(load(LS.syncAt, 0)) || 0) > SYNC_PULL_MIN) {
      syncNow('pull').then((r) => {
        if (r && r.ok && r.merged) toast(`已同步 ${r.merged} 条阅读记录`);
      }).catch(() => {});
    }
  });
  window.addEventListener('pagehide', () => pushSync(true));
  setInterval(() => {
    if (document.visibilityState === 'visible') pushSync(false);
  }, SYNC_PUSH_EVERY);

  migrateLocalKeys();
  // 历史遗留的超量已读记录，开页面时顺手收一次
  const oldRead = load(LS.read, {});
  if (Object.keys(oldRead).length > READ_KEEP) {
    pruneRead(oldRead);
    save(LS.read, oldRead);
  }
  // 注册 Service Worker：在线时缓存页面壳，断网时还能打开书架（本机调试也允许）
  if ('serviceWorker' in navigator &&
      (location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname))) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  /* 地址栏的 ?direct=1 / ?direct=0 是一次性开关：读进 localStorage 后就把参数摘掉。
   * 必须排在 route() 前面——首屏可能直接落在阅读器里。 */
  initImgLine();

  route();

  /* ?src=1 是诊断入口：直接打开源健康面板。参数不动（方便截图、复述给对方听），
   * 只在启动时看一次 —— hashchange 不会再弹。 */
  if (/[?&]src=1(?:&|$)/.test(location.search)) openSrcHealth();