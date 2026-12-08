/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { esc } from './text.js';
import { openBackup } from './backup.js';
import { viewHome } from './views.js';

  /* ---------------- 页头导航 / 底部 Tab / 备份 ---------------- */

  /** 全局页头：品牌「漫栈」+ 三个入口 + 搜索 + 装饰头像 */
  function navHtml(active, q) {
    const on = (k) => (active === k ? ' on' : '');
    // 当前页给读屏一个标记（视觉上已经有 .on 的高亮，但那只对眼睛有效）
    const cur = (k) => (active === k ? ' aria-current="page"' : '');
    return `
    <nav class="nav" aria-label="站点">
      <div class="nav-in">
        <a class="brand" href="#/"><span class="mark">栈</span><b>漫栈</b></a>
        <div class="nav-tabs">
          <a href="#/" class="${on('home').trim()}"${cur('home')}>书架</a>
          <a href="#/u" class="${on('updates').trim()}"${cur('updates')}>最近更新</a>
        </div>
        <div class="nav-search">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <input id="navQ" value="${esc(q || '')}" placeholder="搜漫画名，或粘地址" aria-label="搜漫画名，或粘漫画页地址" autocomplete="off" spellcheck="false" />
          <button type="button" class="nav-go" id="navGo">搜索</button>
        </div>
        <button type="button" class="nav-ico" id="navSearchIcon" aria-label="搜索">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        </button>
      </div>
    </nav>
    <div class="msearch" id="msearch">
      <input id="mQ" value="${esc(q || '')}" placeholder="搜漫画名，或粘地址" aria-label="搜漫画名，或粘漫画页地址" autocomplete="off" spellcheck="false" />
      <button id="mGo">搜索</button>
    </div>`;
  }

  function tabbarHtml(active) {
    const on = (k) => (active === k ? ' class="on"' : '');
    const cur = (k) => (active === k ? ' aria-current="page"' : '');
    return `
    <nav class="tabbar" aria-label="快捷入口">
      <a href="#/"${on('home')}${cur('home')}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>
        <span>书架</span></a>
      <a href="#/u"${on('updates')}${cur('updates')}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 4v5h-5"/></svg>
        <span>更新</span></a>
      <button type="button" id="tabSearch"${on('search')}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <span>搜索</span></button>
      <button type="button" id="tabBackup">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v11"/><path d="m8 10 4 4 4-4"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>
        <span>备份</span></button>
    </nav>`;
  }

  /** 绑定页头搜索与手机底部 Tab；onSearch 传了就用页面自己的提交逻辑 */
  function bindNav(onSearch) {
    const navQ = document.getElementById('navQ');
    const mQ = document.getElementById('mQ');
    const mBox = document.getElementById('msearch');
    const run = onSearch || ((v) => {
      const q = v.trim();
      if (!q) return;
      const next = '#/s/' + encodeURIComponent(q);
      if (location.hash === next) viewHome(q);
      else location.hash = next;
    });
    if (navQ) navQ.onkeydown = (e) => { if (e.key === 'Enter') run(navQ.value); };
    const navGo = document.getElementById('navGo');
    if (navGo) navGo.onclick = () => run(navQ.value);
    if (mQ) mQ.onkeydown = (e) => { if (e.key === 'Enter') run(mQ.value); };
    const mGo = document.getElementById('mGo');
    if (mGo) mGo.onclick = () => run(mQ.value);
    const ts = document.getElementById('tabSearch');
    if (ts) ts.onclick = () => {
      if (mBox) mBox.classList.add('on');
      if (mQ) mQ.focus();
    };
    const si = document.getElementById('navSearchIcon');
    if (si) si.onclick = () => {
      if (mBox) mBox.classList.add('on');
      if (mQ) mQ.focus();
    };
    const tb = document.getElementById('tabBackup');
    if (tb) tb.onclick = openBackup;
  }

export { navHtml, tabbarHtml, bindNav };
