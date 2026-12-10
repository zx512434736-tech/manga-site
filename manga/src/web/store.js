/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


  const LS = { comics: 'mk.comics', hist: 'mk.hist', read: 'mk.read', dims: 'mk.dims', filter: 'mk.filter', order: 'mk.order', upd: 'mk.upd', updts: 'mk.updts', gone: 'mk.gone', syncAt: 'mk.syncAt', syncRole: 'mk.syncRole', rfilter: 'mk.rfilter', rfeed: 'mk.rfeed', migrated: 'mk.migrated' };

  /* ---------------- 工具 ---------------- */

  // shelf() 的结果快照：一次渲染里它会被调用十几二十次，每次都 JSON.parse + 去重的话，
  // 300 部书架光这一项就要上百毫秒。写 LS.comics 时置空（见 save）。
  const shelfMemo = { list: null };

  const load = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
  const save = (k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
    if (k === LS.comics) shelfMemo.list = null; // 书架变了，快照作废
  };
  // 另一个标签页改了书架：本地快照跟着作废（localStorage 是跨标签共享的）
  window.addEventListener('storage', (e) => {
    if (!e.key || e.key === LS.comics) shelfMemo.list = null;
  });

  /* ---- 图片尺寸缓存（IndexedDB） ----
   * 每张看过的图都会记一条宽高，用来提前撑开高度、避免翻页时跳动。
   * 这个数据只增不减，放 localStorage 迟早撑满 5MB，所以搬到 IndexedDB；
   * 内存里留一份 Map 供渲染时同步查询。
   */
  const IDB_NAME = 'mk-cache';
  const IDB_STORE = 'imgdims';
  let dimsMap = null;
  let dimsLoading = null;

  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function idbPut(key, val) {
    idbOpen()
      .then((db) => new Promise((res, rej) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(val, key);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
      }))
      .catch(() => {});
  }

  function dimsReady() {
    if (dimsMap) return Promise.resolve(dimsMap);
    if (dimsLoading) return dimsLoading;
    dimsLoading = (async () => {
      const map = new Map();
      try {
        const db = await idbOpen();
        await new Promise((res, rej) => {
          const rq = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).openCursor();
          rq.onsuccess = () => {
            const c = rq.result;
            if (!c) return res();
            map.set(c.key, c.value);
            c.continue();
          };
          rq.onerror = () => rej(rq.error);
        });
      } catch {}
      // 把以前存在 localStorage 的尺寸搬进来，然后删掉旧键
      const old = load(LS.dims, null);
      if (old && typeof old === 'object') {
        for (const [k, v] of Object.entries(old)) {
          if (!map.has(k)) { map.set(k, v); idbPut(k, v); }
        }
        try { localStorage.removeItem(LS.dims); } catch {}
      }
      dimsMap = map;
      return map;
    })();
    return dimsLoading;
  }

  // 图片加载错误不冒泡，只能在捕获阶段兜住：封面挂了就退回「渐变底 + 首字」，别留一块空底
  window.addEventListener('error', (e) => {
    const im = e.target;
    if (!im || im.tagName !== 'IMG' || !im.dataset || !im.dataset.ph) return;
    const box = im.parentNode;
    if (!box) return;
    box.classList.add('ph');
    box.textContent = im.dataset.ph;
  }, true);

  // 章节列表顺序：asc 正序（第 1 话在前）/ desc 倒序（最新在前），选择记在本地
  const chOrder = () => (load(LS.order, 'asc') === 'desc' ? 'desc' : 'asc');

export { LS, shelfMemo, load, save, dimsMap, dimsReady, idbPut, chOrder };
