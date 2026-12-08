/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, save, LS } from './store.js';
import { esc, itemKey } from './text.js';
import { toast, SOURCES } from './env.js';
import { shelf } from './shelf.js';
import { syncNow, syncAgo } from './sync.js';
import { viewHome } from './views.js';
import { openDialog } from './a11y.js';

  /* ---- 书架备份：导出/导入 JSON，清缓存或换设备时不用重新加书 ---- */

  function exportShelf() {
    const books = shelf();
    if (!books.length) return toast('书架是空的，没有可导出的内容');
    const payload = { app: 'manga-shelf', v: 1, at: new Date().toISOString(), books };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a');
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    a.href = url;
    a.download = `manga-shelf-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${books.length} 部`);
  }

  async function importShelf(file) {
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      const books = Array.isArray(data) ? data : data && Array.isArray(data.books) ? data.books : null;
      if (!books) throw new Error('文件里没有 books 数组');
      const list = shelf();
      const seenKeys = new Set(list.map((b) => itemKey(b.src || 'msd', b.id)));
      let added = 0;
      let skipped = 0;
      for (const b of books) {
        if (!b || !b.id || !SOURCES[b.src || 'msd'] || seenKeys.has(itemKey(b.src || 'msd', b.id))) {
          skipped++;
          continue;
        }
        list.push({
          id: String(b.id),
          src: b.src || 'msd',
          title: String(b.title || ''),
          author: String(b.author || ''),
          cover: String(b.cover || ''),
          total: Number(b.total) || 0,
          series: String(b.series || ''),
          readable: b.readable !== false,
          addedAt: Number(b.addedAt) || Date.now(),
        });
        seenKeys.add(itemKey(b.src || 'msd', b.id));
        added++;
      }
      save(LS.comics, list);
      toast(`导入完成：新增 ${added} 部，跳过 ${skipped} 部（重复或来源已下线）`);
      viewHome();
    } catch (e) {
      toast('导入失败：' + e.message);
    }
  }

  /** 书架备份弹层：导出 / 导入都复用原逻辑 */
  function openBackup() {
    const m = document.createElement('div');
    m.className = 'mask';
    m.innerHTML = `
      <div class="sheet">
        <button class="btn close">关闭</button>
        <h3>书架备份与同步</h3>
        <div class="sub">同步走你自己的 Worker：书架和阅读进度在电脑 / 手机之间互通。导出只是备份，导入是合并。</div>
        <div class="cbtns">
          <button class="btn primary" id="bkSync">立即同步</button>
          <button class="btn" id="bkExp">导出书架</button>
          <button class="btn" id="bkImp">导入备份</button>
          <input type="file" id="bkFile" accept="application/json,.json" hidden />
        </div>
        <div class="sub" id="bkTip">上次同步：${esc(syncAgo())}</div>
      </div>`;
    document.body.appendChild(m);
    const close = openDialog(m);
    m.addEventListener('click', (e) => { if (e.target === m) close(); });
    m.querySelector('.close').onclick = close;
    m.querySelector('#bkExp').onclick = exportShelf;
    const tip = m.querySelector('#bkTip');
    const sb = m.querySelector('#bkSync');
    if (sb) sb.onclick = async () => {
      if (sb.disabled) return;
      const label = sb.textContent;
      sb.disabled = true;
      sb.textContent = '同步中…';
      const r = await syncNow('both');
      sb.disabled = false;
      sb.textContent = label;
      if (tip) tip.textContent = '上次同步：' + syncAgo();
      if (r.ok) toast(r.merged ? `已同步，合并了 ${r.merged} 条阅读记录` : '已同步，没有新变化');
      else toast('同步失败：' + (r.error || '未知错误'));
    };
    const f = m.querySelector('#bkFile');
    m.querySelector('#bkImp').onclick = () => f.click();
    f.onchange = () => {
      const file = f.files && f.files[0];
      f.value = '';
      importShelf(file);
      close();
    };
  }

export { exportShelf, importShelf, openBackup };
