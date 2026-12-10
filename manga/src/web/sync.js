/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, save, LS } from './store.js';
import { itemKey } from './text.js';
import { SOURCES } from './env.js';
import { api, apiPost } from './api.js';
import { shelf, goneMap } from './shelf.js';
import { viewHome } from './views.js';
// 进度合并的判定和后端共用一份，避免两端规则漂移（见 src/sync.js 的 newerHist）
import { newerHist, normRole, canPush, canPull } from '../sync.js';

  /* ---------------- 多设备同步 ----------------
   * 服务端按访问令牌派生分区，所以电脑和手机天然是同一个抽屉，不用输同步码。
   * 合并规则：书架按 key 并集（后加的为准）、阅读进度取「读得更远 / 更新」的那条、
   * 删除记「墓碑」，否则手机上会出现「PC 删掉的书又回来了」。
   * 同一套规则在 Worker 的 POST /api/sync 里也执行一遍（先合并再落库），
   * 这样两台设备一前一后关页，后推的旧书架也不会把先加的新书顶掉。
   *
   * 推还是拉，另受「本机角色」约束（见 src/sync.js 的 SYNC_ROLES）：
   * 只在手机上看的场景，把电脑设成 pull，它就只读不写，暂停在哪一话都无所谓。
   */
  const SYNC_PULL_EVERY = 30 * 60 * 1000; // 打开书架时最多 30 分钟拉一次
  const SYNC_PULL_MIN = 60 * 1000;        // 从后台切回前台时，超过 1 分钟就补拉一次
  const SYNC_PUSH_EVERY = 5 * 60 * 1000;  // 可见时每 5 分钟补推一次（内容没变就不发；KV 免费额度 1000 写/天）
  const SYNC_KEEPALIVE_MAX = 60000;       // 浏览器 keepalive 请求体上限约 64KB，留点余量
  let syncBusy = false;

  /** 本机角色，每次现读：改了设置不用刷新页面就生效 */
  const syncRole = () => normRole(load(LS.syncRole, 'full'));


  /** 把远端文档并进本地；返回合并进来的阅读记录条数 */
  function mergeRemote(remote) {
    // 墓碑按时间取大：远端可能来自一台「删得更早」的设备，直接 {...local, ...remote}
    // 会让时间戳倒退，等于把已经删掉的书又悄悄恢复成未删除状态。
    const gone = { ...goneMap() };
    let goneChanged = false;
    for (const [k, ts] of Object.entries((remote && remote.gone) || {})) {
      const v = Math.max(Number(gone[k]) || 0, Number(ts) || 0);
      if (v !== (Number(gone[k]) || 0)) { gone[k] = v; goneChanged = true; }
    }

    const byKey = new Map();
    for (const b of shelf()) byKey.set(itemKey(b.src || 'msd', b.id), b);
    /* 只在真的并进东西时才落盘：每次拉取都无条件 save 的话，书架的缓存快照会被作废、
     * 别的标签页也收到一次多余的 storage 事件，而多数拉取其实一个新条目都没有。 */
    let shelfChanged = false;
    for (const b of (remote && remote.shelf) || []) {
      if (!b || !b.id || !SOURCES[b.src || 'msd']) continue;
      const k = itemKey(b.src || 'msd', b.id);
      const cur = byKey.get(k);
      if (!cur) { byKey.set(k, b); shelfChanged = true; continue; }
      if ((b.addedAt || 0) > (cur.addedAt || 0)) { byKey.set(k, { ...cur, ...b }); shelfChanged = true; }
    }
    // 墓碑时间晚于这本书的添加时间 → 说明确实是在某台设备上删掉的，别复活
    for (const [k, ts] of Object.entries(gone)) {
      const cur = byKey.get(k);
      if (cur && ts > (cur.addedAt || 0)) { byKey.delete(k); shelfChanged = true; }
    }
    if (shelfChanged) save(LS.comics, [...byKey.values()]);
    if (goneChanged) save(LS.gone, gone);

    const hist = load(LS.hist, {});
    let merged = 0;
    for (const [k, h] of Object.entries((remote && remote.hist) || {})) {
      if (!h || !h.chapterId) continue;
      const cur = hist[k];
      // 话号大者胜、同话才比 ts（判定和后端共用同一个函数，见 src/sync.js 的注释）
      const best = newerHist(cur, h);
      if (best !== cur) { hist[k] = best; merged++; }
    }
    if (merged) save(LS.hist, hist);
    return merged;
  }

  const syncPayload = () => ({ shelf: shelf(), hist: load(LS.hist, {}), gone: goneMap() });

  /** 真正发出去的文档：角色是「进度只读」时把 hist 清空。
   *  书架和删除照推——不然在电脑上加的书永远到不了手机，那比进度错位更烦人；
   *  服务端拿到空 hist 只会做并集，等于这次「只推书架、顺便拉回进度」。 */
  const outboundPayload = () => {
    const p = syncPayload();
    if (!canPush(syncRole())) p.hist = {};
    return p;
  };

  /** mode: 'both'（默认：推 → 服务端合并 → 把合并结果并进本地）| 'pull'（只拉）| 'push'（只推） */
  async function syncNow(mode) {
    const role = syncRole();
    if (!canPull(role)) return { ok: true, merged: 0, off: true };
    if (syncBusy) return { ok: false, busy: true };
    syncBusy = true;
    try {
      let merged = 0;
      if (mode === 'pull') {
        const remote = await api('/api/sync');
        merged = remote && remote.empty ? 0 : mergeRemote(remote);
      } else {
        // 服务端会先和 KV 里的旧文档合并再落库，所以这里不必先拉一次；
        // 它把合并结果回给客户端，于是「推」同时也完成了一次拉取。
        const payload = outboundPayload();
        const body = JSON.stringify(payload);
        const res = await apiPost('/api/sync', payload);
        pushState.last = body;
        if (res && res.doc) merged = mergeRemote(res.doc);
      }
      save(LS.syncAt, Date.now());
      if (merged && (!location.hash || location.hash === '#/')) viewHome();
      return { ok: true, merged };
    } catch (e) {
      return { ok: false, error: e.message };
    } finally {
      syncBusy = false;
    }
  }

  /** 推送状态：上次成功发出去的内容 + 是否在飞 */
  const pushState = { last: '', inFlight: false };

  /** 推一次，返回 'sent' | 'unchanged' | 'too_large' | 'busy' | 'error' | 'no_push'。
   *  keepalive=true 只用于「页面正在关闭」：浏览器的 keepalive 请求体上限约 64KB，
   *  300 部书架大约 100KB，这种时候发出去也只会失败。所以大书架在这里直接跳过，
   *  交给可见时每 5 分钟的定时推送补上。 */
  function pushSync(keepalive) {
    if (!canPull(syncRole())) return 'no_push';   // 只剩「不同步」这一档真正闭嘴
    if (pushState.inFlight) return 'busy';
    let body;
    try { body = JSON.stringify(outboundPayload()); } catch { return 'error'; }
    if (body === pushState.last) return 'unchanged';           // 内容没变，省一次 KV 写
    const bytes = new TextEncoder().encode(body).length;
    if (keepalive && bytes > SYNC_KEEPALIVE_MAX) return 'too_large';
    pushState.inFlight = true;
    try {
      fetch('/api/sync', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: !!keepalive,
      }).then((r) => {
        if (r && r.ok) pushState.last = body;
      }).catch(() => {}).finally(() => { pushState.inFlight = false; });
    } catch {
      pushState.inFlight = false;
      return 'error';
    }
    return 'sent';
  }

  const syncAgo = () => {
    const ts = Number(load(LS.syncAt, 0)) || 0;
    if (!ts) return '还没同步过';
    const m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    return Math.floor(h / 24) + ' 天前';
  };

export { SYNC_PULL_EVERY, SYNC_PULL_MIN, SYNC_PUSH_EVERY, SYNC_KEEPALIVE_MAX, mergeRemote, syncPayload, syncRole, syncNow, pushState, pushSync, syncAgo };
