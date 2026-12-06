/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { APP, SOURCES } from './env.js';
import { esc } from './text.js';
import { shelf } from './shelf.js';
import { viewHome, viewUpdates } from './views.js';
import { viewComic } from './comic.js';
import { viewReader } from './reader.js';
import { runtime } from './runtime.js';

  /* ---------------- 路由 ---------------- */

  function route() {
    if (runtime.cleanup) { try { runtime.cleanup(); } catch (e) {} runtime.cleanup = null; }
    const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean);
    let p;
    if (parts[0] === 'r' && parts[1] && parts[2] && parts[3]) p = viewReader(parts[1], parts[2], parts[3]);
    else if (parts[0] === 'u') p = viewUpdates();
    else if (parts[0] === 'c' && parts[1] && parts[2]) p = viewComic(parts[1], parts[2]);
    else if (parts[0] === 'c' && parts[1]) {
      // 早期路由是 #/c/<id>，不带源：去书架里找这个 id 的条目，用它记录的源打开
      const hit = shelf().find((b) => String(b.id) === parts[1]);
      p = viewComic(hit && SOURCES[hit.src] ? hit.src : '', parts[1]);
    }
    else if (parts[0] === 's') p = viewHome(decodeURIComponent(parts.slice(1).join('/')));
    else p = viewHome();
    Promise.resolve(p).catch((e) => {
      APP.innerHTML = `<div class="wrap"><div class="errbox"><b>出错了</b><br />${esc(e.message)}</div></div>`;
    });
  }

export { route };
