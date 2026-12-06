/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, save, LS } from './store.js';
import { itemKey, noFromName } from './text.js';
import { APP, SOURCES } from './env.js';
import { api, staleComic } from './api.js';
import { shelf } from './shelf.js';

  /* ---------------- 更新检查 ----------------
   * 书架在本地只有书名封面，想知道「有没有新话」必须问 Worker（/api/updates）。
   * 三层防打穿源站：前端 30 分钟节流（mk.updts）→ 一次批量 30 部 → 服务端边缘缓存 15 分钟。
   * 节流只在「非手动」时生效：点书架上的「检查更新」一定真的去问一次。
   */

  const UPD_BATCH = 30;          // 与服务端单次上限一致，少发 1/3 的请求
  const UPD_EVERY = 30 * 60 * 1000; // 两次自动检查的最小间隔
  /* 分批之间的并发度。串行时 300 部要跑 10 批、每批等一轮源站，总共几十秒；
   * 并发 2 批把总时长压掉一半左右，同时不把源站瞬时压力翻太多（服务端还有 15 分钟缓存兜底）。
   * 不再往上加：再快就是在拿「被源站限流」换几秒钟。 */
  const UPD_PARALLEL = 2;

  /** 极简并发池：同时最多跑 n 个任务，其余排队。失败由调用方自己吞掉 */
  async function runPool(items, n, fn) {
    let next = 0;
    const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    });
    await Promise.all(workers);
  }

  const updMap = () => load(LS.upd, {});
  const updLastAt = () => Number(load(LS.updts, 0)) || 0;

  /** 书架副标题用：上次核对更新的相对时间；从没查过就什么都不显示 */
  function updAgoTxt() {
    const ts = updLastAt();
    if (!ts) return '';
    const m = Math.floor((Date.now() - ts) / 60000);
    if (m < 1) return ' · 刚刚核对过';
    if (m < 60) return ' · ' + m + ' 分钟前核对过';
    const h = Math.floor(m / 60);
    if (h < 24) return ' · ' + h + ' 小时前核对过';
    return ' · ' + Math.floor(h / 24) + ' 天前核对过';
  }

  /** 已读到第几话：优先用阅读记录里存的 no，老记录从章节名里解析 */
  function readNoOf(item, hist) {
    if (!item) return 0;
    const h = hist[itemKey(item.src || 'msd', item.id)];
    if (!h) return 0;
    const n = Number(h.no);
    if (n > 0) return n;
    const byName = noFromName(h.chapterName);
    if (byName != null) return byName;
    // 后记/预告这类没有话号的章节，用它在目录里的序号兜底
    return Number(h.index) || 0;
  }

  /** 角标数字 = 离最新话还差多少（最新话号 - 已读到的话号）；0 表示已经追上最新话 */
  function updDelta(item, u, hist) {
    if (u && u.dead) return 0;
    // 用「最新话号」而不是目录条数：番外/预告/后记这类没有话号的条目不算未读，
    // 否则读到最新一话后仍会挂着 +4/+1
    const latestNo = (u && u.maxNo) || (item && item.maxNo) || 0;
    if (!latestNo) return 0;
    const base = readNoOf(item, hist);
    // 还没读过 → 整部都算未读，正好就是「离最新章还有多少」
    const n = base ? (latestNo > base ? latestNo - base : 0) : latestNo;
    // 71.5 这种半话按「还有 1 话」算
    return n > 0 ? Math.ceil(n) : 0;
  }

  /** 只改角标 DOM，不重画整页：滚动位置、输入框焦点都不会丢 */
  function paintBadges() {
    const cards = APP.querySelectorAll('[data-card]');
    if (!cards.length) return;
    const upd = updMap();
    const hist = load(LS.hist, {});
    const byKey = new Map(shelf().map((c) => [(c.src || 'msd') + ':' + c.id, c]));
    cards.forEach((el) => {
      const b = el.querySelector('.upd');
      if (!b) return;
      const k = el.dataset.card;
      const u = upd[k];
      const it = byKey.get(k);
      const t = el.querySelector('[data-total]');
      if (t && it && it.total) t.textContent = it.total + ' 话';
      const n = updDelta(it, u, hist);
      if (n > 0) {
        b.className = n > 99 ? 'upd wide' : 'upd';
        b.textContent = n > 99 ? '99+' : '+' + n;
        b.title = '离最新话还有 ' + n + ' 话' + (u && u.maxNo ? '（最新：' + (u.latest || '第 ' + u.maxNo + ' 话') + '）' : '');
        b.hidden = false;
      } else if (u && u.dead) {
        b.className = 'upd dead';
        b.textContent = '下架';
        b.title = '源站已经没有这部了（可能改名/下架）';
        b.hidden = false;
      } else {
        b.hidden = true;
      }
    });
  }

  /** 去源站核对一遍。force=true 跳过 30 分钟节流（书架上的「检查更新」按钮用）。
   *  平时每次进书架都会调用，但只有距上次超过 30 分钟才真的发请求：
   *  切筛选 / 改排序也会重画书架，没有节流的话每点一下就打一轮源站。
   *  返回 { ok, fresh, skipped }：ok 表示至少有一批查成功，fresh 是有新话的部数。 */
  let updRunning = false;
  async function checkUpdates(force) {
    const list = shelf().filter((c) => SOURCES[c.src || 'msd']);
    if (!list.length) return { ok: false, fresh: 0, skipped: false };

    const last = updLastAt();
    if (!force && Date.now() - last < UPD_EVERY) return { ok: false, fresh: 0, skipped: true };
    if (updRunning) return { ok: false, fresh: 0, skipped: true };

    updRunning = true;
    let done = 0;
    try {
      const keys = list.map((c) => (c.src || 'msd') + ':' + c.id);
      const upd = updMap();
      const chunks = [];
      for (let i = 0; i < keys.length; i += UPD_BATCH) chunks.push(keys.slice(i, i + UPD_BATCH));
      await runPool(chunks, UPD_PARALLEL, async (chunk) => {
        try {
          const d = await api('/api/updates?list=' + encodeURIComponent(chunk.join(',')));
          (d.list || []).forEach((x) => { if (x && x.key) upd[x.key] = x; });
          save(LS.upd, upd);
          done++;
          paintBadges(); // 每批回来就补角标，不用等全部查完
        } catch {
          /* 这一批失败就跳过，下次进书架再试；不要让一处报错挡住其它书 */
        }
      });

      // 顺手把书架里的话数更新成源站最新值（角标在没有 maxNo 时用 total 兜底）
      const items = shelf();
      let dirty = false;
      for (const it of items) {
        const u = upd[(it.src || 'msd') + ':' + it.id];
        if (!u || u.dead) continue;
        // 话数/最新话号变了，说明目录确实动了：标记一次「下次进目录绕缓存」
        const changed = (u.total && u.total !== it.total) || (u.maxNo && u.maxNo !== it.maxNo);
        if (u.total && u.total !== it.total) { it.total = u.total; dirty = true; }
        if (u.maxNo && u.maxNo !== it.maxNo) { it.maxNo = u.maxNo; dirty = true; }
        if (changed) staleComic.add(itemKey(it.src, it.id));
      }
      if (dirty) save(LS.comics, items);
      paintBadges();

      // 全部失败时不留时间戳，下次进书架还能再试；成功过一次就记下来
      if (done) save(LS.updts, Date.now());

      const hist = load(LS.hist, {});
      const fresh = items.reduce(
        (n, it) => n + (updDelta(it, upd[(it.src || 'msd') + ':' + it.id], hist) > 0 ? 1 : 0),
        0
      );
      return { ok: done > 0, fresh, skipped: false };
    } finally {
      updRunning = false;
    }
  }

export { UPD_BATCH, UPD_EVERY, updMap, updLastAt, updAgoTxt, readNoOf, updDelta, paintBadges, checkUpdates };
