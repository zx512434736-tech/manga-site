/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { load, LS } from './store.js';
import { firstChar, imgUrl, esc, itemKey } from './text.js';
import { toast, SOURCES } from './env.js';
import { shelf } from './shelf.js';
import { updMap } from './updates.js';
import { openDialog } from './a11y.js';

  /* ---- 书架分享图 ----
   * 为什么在前端画：封面本来就走 /img 同源代理，canvas 不会被污染；Worker 侧零 CPU 开销。
   * 排序跟书架页保持一致，最多画 36 本（再多图会长到发不出去），页脚交代还有多少没画。
   * 导出 JPEG 而不是 PNG：整张图都是不透明深色底，JPEG 小一个数量级，微信里发得动。 */

  const SHARE_W = 1080;
  const SHARE_PAD = 56;
  const SHARE_COLS = 4;
  const SHARE_GAP = 26;
  const SHARE_MAX = 36;
  const SHARE_FONT = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif';

  /** 圆角矩形路径（Safari 16 以下没有 ctx.roundRect） */
  function roundRect(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  /** 左上/右上一团柔光，撑出跟站内一样的深空底 */
  function paintGlow(ctx, x, y, r, color) {
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  /** 按 cover 裁切填满（等价 CSS 的 object-fit:cover） */
  function drawCover(ctx, img, x, y, w, h, r) {
    ctx.save();
    roundRect(ctx, x, y, w, h, r);
    ctx.clip();
    const s = Math.max(w / img.width, h / img.height) || 1;
    const dw = img.width * s;
    const dh = img.height * s;
    ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    ctx.restore();
    ctx.save();
    roundRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
    ctx.strokeStyle = 'rgba(255,255,255,.10)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  /** 没封面就用首字 + 青紫渐变顶一下 */
  function drawCoverPh(ctx, title, x, y, w, h, r) {
    ctx.save();
    roundRect(ctx, x, y, w, h, r);
    ctx.clip();
    const g = ctx.createLinearGradient(x, y, x + w, y + h);
    g.addColorStop(0, 'rgba(94,234,212,.16)');
    g.addColorStop(1, 'rgba(167,139,250,.18)');
    ctx.fillStyle = g;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = 'rgba(255,255,255,.30)';
    ctx.font = '700 54px ' + SHARE_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(firstChar(title), x + w / 2, y + h / 2);
    ctx.restore();
    ctx.save();
    roundRect(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
    ctx.strokeStyle = 'rgba(255,255,255,.10)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }

  /** 标题折行：超出行数就在最后一行加省略号 */
  function wrapTitle(ctx, text, maxW, maxLines) {
    const chars = [...String(text || '').trim()];
    const lines = [];
    let cur = '';
    for (const ch of chars) {
      if (!cur && ch === ' ') continue;
      if (cur && ctx.measureText(cur + ch).width > maxW) { lines.push(cur); cur = ch; }
      else cur += ch;
    }
    if (cur) lines.push(cur);
    if (lines.length <= maxLines) return lines;
    const cut = lines.slice(0, maxLines);
    let last = cut[maxLines - 1];
    while (last && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1);
    cut[maxLines - 1] = (last || '') + '…';
    return cut;
  }

  function loadCover(src) {
    return new Promise((resolve) => {
      if (!src) return resolve(null);
      const img = new Image();
      const timer = setTimeout(() => resolve(null), 9000);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); resolve(null); };
      img.src = src;
    });
  }

  /** 并发上限：一次 8 张，别把 /img 和源站同时打爆 */
  async function mapLimit(list, limit, fn) {
    const out = new Array(list.length);
    let next = 0;
    const run = async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, list.length) || 1 }, run));
    return out;
  }

  /** 分享图沿用书架页当前的排序，不按「只看有更新」过滤——分享的是收藏，不是筛选结果 */
  function sortedForShare() {
    const list = shelf().filter((c) => SOURCES[c.src || 'msd']);
    const sort = load('mk.sort', 'upd');
    if (sort === 'title') {
      return list.slice().sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'));
    }
    if (sort === 'upd') {
      const upd = updMap();
      const hist = load(LS.hist, {});
      return list.slice().sort((a, b) =>
        (upd[itemKey(b.src, b.id)] || {}).ts - (upd[itemKey(a.src, a.id)] || {}).ts ||
        (hist[itemKey(b.src, b.id)] || {}).ts - (hist[itemKey(a.src, a.id)] || {}).ts
      );
    }
    return list;
  }

  async function buildShelfImage() {
    const list = sortedForShare();
    const items = list.slice(0, SHARE_MAX);
    const covers = await mapLimit(items, 8, (c) => loadCover(imgUrl(c.cover)));

    const pad = SHARE_PAD;
    const gap = SHARE_GAP;
    const cols = SHARE_COLS;
    const cellW = Math.floor((SHARE_W - pad * 2 - gap * (cols - 1)) / cols);
    const coverH = Math.round(cellW * 1.4);
    const cellH = coverH + 16 + 2 * 30;
    const rows = Math.ceil(items.length / cols);
    const headH = 200;
    const footH = 108;
    const H = headH + rows * cellH + Math.max(0, rows - 1) * 30 + footH;

    const canvas = document.createElement('canvas');
    canvas.width = SHARE_W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#070a14';
    ctx.fillRect(0, 0, SHARE_W, H);
    paintGlow(ctx, -40, -60, 820, 'rgba(94,234,212,.16)');
    paintGlow(ctx, SHARE_W + 60, 120, 880, 'rgba(167,139,250,.17)');
    paintGlow(ctx, SHARE_W * 0.55, H + 80, 900, 'rgba(255,92,173,.10)');

    /* 头部：logo + 标题 + 数量日期，右上角落款 */
    const lx = pad;
    const ly = 58;
    const ls = 58;
    roundRect(ctx, lx, ly, ls, ls, 17);
    const lg = ctx.createLinearGradient(lx, ly, lx + ls, ly + ls);
    lg.addColorStop(0, '#5eead4');
    lg.addColorStop(1, '#a78bfa');
    ctx.fillStyle = lg;
    ctx.fill();
    ctx.fillStyle = 'rgba(7,10,20,.52)';
    roundRect(ctx, lx + 13, ly + 15, 7, 28, 3.5); ctx.fill();
    roundRect(ctx, lx + 26, ly + 11, 7, 32, 3.5); ctx.fill();
    roundRect(ctx, lx + 39, ly + 17, 9, 24, 4.5); ctx.fill();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#f2f6ff';
    ctx.font = '800 46px ' + SHARE_FONT;
    ctx.fillText('我的书架', lx + ls + 22, ly + 38);

    const d = new Date();
    const pad2 = (n) => String(n).padStart(2, '0');
    const dateStr = `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;
    ctx.fillStyle = '#93a0b8';
    ctx.font = '22px ' + SHARE_FONT;
    ctx.fillText(`${list.length} 部收藏 · ${dateStr}`, lx + ls + 23, ly + 76);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(147,160,184,.9)';
    ctx.font = '600 21px ' + SHARE_FONT;
    ctx.fillText('漫栈', SHARE_W - pad, ly + 34);
    ctx.fillStyle = 'rgba(147,160,184,.55)';
    ctx.font = '17px ' + SHARE_FONT;
    ctx.fillText(location.host, SHARE_W - pad, ly + 66);

    ctx.beginPath();
    ctx.moveTo(pad, headH - 26);
    ctx.lineTo(SHARE_W - pad, headH - 26);
    ctx.strokeStyle = 'rgba(255,255,255,.12)';
    ctx.lineWidth = 1;
    ctx.stroke();

    /* 网格：4 列，封面 1:1.4，标题两行 */
    items.forEach((c, i) => {
      const x = pad + (i % cols) * (cellW + gap);
      const y = headH + Math.floor(i / cols) * (cellH + 30);
      const img = covers[i];
      if (img) drawCover(ctx, img, x, y, cellW, coverH, 14);
      else drawCoverPh(ctx, c.title, x, y, cellW, coverH, 14);

      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#e9eefb';
      ctx.font = '600 21px ' + SHARE_FONT;
      wrapTitle(ctx, c.title || c.id, cellW, 2).forEach((ln, k) => {
        ctx.fillText(ln, x, y + coverH + 34 + k * 29);
      });
    });

    /* 页脚：落款 + 没画完的交代清楚 */
    const fy = H - 52;
    ctx.beginPath();
    ctx.moveTo(pad, fy - 30);
    ctx.lineTo(SHARE_W - pad, fy - 30);
    ctx.strokeStyle = 'rgba(255,255,255,.10)';
    ctx.stroke();

    ctx.textAlign = 'left';
    ctx.fillStyle = 'rgba(147,160,184,.85)';
    ctx.font = '20px ' + SHARE_FONT;
    ctx.fillText('漫栈 · 自用漫画书架', pad, fy);

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(147,160,184,.6)';
    ctx.font = '18px ' + SHARE_FONT;
    const rest = list.length - items.length;
    ctx.fillText(rest > 0 ? `另有 ${rest} 部未展示` : `共 ${list.length} 部`, SHARE_W - pad, fy);

    const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.92));
    if (!blob) throw new Error('浏览器没能导出这张图');
    return { blob, w: SHARE_W, h: H, total: list.length, shown: items.length, dateStr };
  }

  function openShareImage() {
    // 连点会在上面叠好几层，生成一次要十几秒，先挡住
    if (document.querySelector('.mask')) return;
    const books = sortedForShare();
    if (!books.length) return toast('书架是空的，没什么可分享的');

    const m = document.createElement('div');
    m.className = 'mask';
    m.innerHTML = `
      <div class="sheet">
        <button class="btn close">关闭</button>
        <h3>书架分享图</h3>
        <div class="sub">正在把封面拼成一张图，马上就好。</div>
        <div class="share-wait">正在加载 ${Math.min(books.length, SHARE_MAX)} 张封面<br>封面多的书要十几秒，请稍候</div>
      </div>`;
    document.body.appendChild(m);

    let objUrl = '';
    const close = openDialog(m, {
      onClose: () => { if (objUrl) URL.revokeObjectURL(objUrl); },
    });
    m.addEventListener('click', (e) => { if (e.target === m) close(); });
    m.querySelector('.close').onclick = close;

    buildShelfImage().then(({ blob, w, h, total, shown, dateStr }) => {
      if (!m.isConnected) return;
      objUrl = URL.createObjectURL(blob);
      const name = `manga-shelf-${dateStr.replace(/\./g, '')}.jpg`;
      const file = new File([blob], name, { type: 'image/jpeg' });
      const canShare = !!(navigator.canShare && navigator.canShare({ files: [file] }));
      m.innerHTML = `
        <div class="sheet">
          <button class="btn close">关闭</button>
          <h3>书架分享图</h3>
          <div class="sub">${w}×${h} · 共 ${total} 部${shown < total ? `（画了前 ${shown} 部）` : ''}。
            手机上点「分享」可以直接发出去，电脑上点「保存图片」。</div>
          <img class="share-img" src="${objUrl}" alt="书架分享图">
          <div class="cbtns">
            <button class="btn primary" id="shSave">保存图片</button>
            ${canShare ? '<button class="btn" id="shShare">分享</button>' : ''}
          </div>
        </div>`;
      m.querySelector('.close').onclick = close;

      const save = () => {
        const a = document.createElement('a');
        a.href = objUrl;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        toast('已保存到下载目录');
      };
      m.querySelector('#shSave').onclick = save;

      // 长图在手机上只有缩略图大小，点一下展开到原比例再滚着看
      const imgEl = m.querySelector('.share-img');
      if (imgEl) imgEl.onclick = () => imgEl.classList.toggle('big');

      const shareBtn = m.querySelector('#shShare');
      if (shareBtn) {
        shareBtn.onclick = async () => {
          try {
            await navigator.share({ files: [file], title: '我的书架' });
          } catch (e) {
            // 用户自己取消不算失败
            if (!e || e.name !== 'AbortError') toast('分享没成功，可以改用「保存图片」');
          }
        };
      }
    }).catch((e) => {
      if (!m.isConnected) return;
      m.innerHTML = `
        <div class="sheet">
          <button class="btn close">关闭</button>
          <h3>生成失败</h3>
          <div class="sub">${esc(e && e.message ? e.message : String(e))}</div>
        </div>`;
      m.querySelector('.close').onclick = close;
    });
  }

export { sortedForShare, buildShelfImage, openShareImage };
