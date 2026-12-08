/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { APP, SOURCES, ALL, toast } from './env.js';
import { openDialog, setPressed } from './a11y.js';
import { load, save, LS, chOrder } from './store.js';
import { esc, imgUrl, coverInner, itemKey, maxNoOf, unitOf, unitDetail, jumpTarget } from './text.js';
import { shelf, putOnShelf, markGone, sameBook } from './shelf.js';
import { getComic, normalize, errTip, rememberComic, staleComic, api, comicCache, chapterUrl, warmChapter } from './api.js';
import { updMap } from './updates.js';
import { navHtml, tabbarHtml, bindNav } from './nav.js';
import { parseTarget } from './views.js';

  /* ---------------- 目录 ---------------- */

  async function viewComic(src, id) {
    document.body.className = '';
    window.scrollTo(0, 0);
    document.title = '目录 · 漫栈';
    if (!SOURCES[src]) {
      APP.innerHTML = `${navHtml('')}<div class="wrap"><div class="topnav"><a href="#/">← 书架</a></div>
        <div class="errbox"><b>这个源已经下线了</b><br />
          <span class="dim">作品本身还在的话，回书架搜同名作品，或粘一个别的源的漫画地址加回来。</span></div></div>`;
      bindNav();
      return;
    }

    const cached = comicCache.get(src + ':' + id) || shelf().find((c) => c.id === id && (c.src || 'msd') === src);
    // 书架里存的只有标题封面，没有章节；有章节才直接画，否则先显示载入中
    const rendered = !!(cached && cached.chapters && cached.chapters.length);
    if (rendered) renderComic(normalize(cached));
    else APP.innerHTML = '<div class="rloading">载入目录…</div>';

    try {
      // 刚核对到新话的书走一次强制刷新（跳过 10 分钟边缘缓存），其余走缓存
      const data = await getComic(id, src, staleComic.delete(itemKey(src, id)));
      document.title = (data.title || '目录') + ' · 漫栈';
      renderComic(normalize(data));
      if (shelf().some((c) => (c.src || 'msd') === src && (String(c.id) === String(id) || sameBook(c, { src, title: data.title, author: data.author })))) putOnShelf(data, src);
    } catch (e) {
      if (rendered) {
        toast('刷新目录失败：' + e.message);
        return;
      }
      /* 目录一页都拿不到时，用户最需要的是「还有别的办法」：
       * ① 直接重试（源站抖动常常一次就好）；② 换个源——沿用书架里的书名去别的源搜同名，
       * 换过去时阅读进度按「第 N 话」接上，书架条目就地替换，不用回书架重新搜一遍。 */
      const known = (cached && cached.title) || '';
      APP.innerHTML = `
        <div class="wrap">
          <div class="topnav"><a href="#/">← 书架</a></div>
          <div class="errbox"><b>目录取不回来</b><br />${esc(e.message)}<br />
            <span class="dim">${esc(errTip(e.code))}</span>
            <div class="acts">
              <button class="btn" id="retryBtn">重试</button>
              ${ALL.length > 1 ? '<button class="btn primary" id="swBtn">在其它源找这本</button>' : ''}
            </div>
            <div class="dim" style="margin-top:12px;font-size:12.5px">
              ${known
                ? '换源会在别的源里搜「' + esc(known) + '」，选中后书架条目和已读位置一起搬过去。'
                : '换源也可以直接把别的源的同名作品地址粘进去。'}
            </div>
          </div>
        </div>`;
      const retryBtn = document.getElementById('retryBtn');
      if (retryBtn) retryBtn.onclick = () => viewComic(src, id);
      const swBtn = document.getElementById('swBtn');
      if (swBtn) {
        swBtn.onclick = () => openSwitch({ id, src, title: known, chapters: (cached && cached.chapters) || [] });
      }
    }
  }

  // 章节格子：按当前顺序（正序/倒序）生成，切换顺序时只重画这一块，不打断滚动位置
  function chapterCells(comic, order) {
    const hist = load(LS.hist, {})[itemKey(comic.src, comic.id)];
    const read = load(LS.read, {})[itemKey(comic.src, comic.id)] || {};
    const extBase = comic.origin ? comic.origin + '/' + comic.id + '/' : '';
    const chs = (comic.chapters || []).slice();
    if (order === 'desc') chs.reverse();

    return chs.map((ch) => {
      const cls = ['ch', read[ch.id] ? 'done' : '', hist && hist.chapterId === ch.id ? 'cur' : '']
        .filter(Boolean).join(' ');
      return comic.readable
        ? `<a class="${cls}" data-id="${esc(ch.id)}" href="#/r/${esc(comic.src)}/${esc(comic.id)}/${esc(ch.id)}">${esc(ch.name)}</a>`
        : `<a class="${cls}" data-id="${esc(ch.id)}" href="${esc(extBase + ch.id + '.html')}" target="_blank" rel="noopener noreferrer">${esc(ch.name)}</a>`;
    }).join('');
  }

  function renderComic(comic) {
    const hist = load(LS.hist, {})[itemKey(comic.src, comic.id)];
    const cover = imgUrl(comic.cover);
    const chs = comic.chapters || [];
    // 目录是卷还是话（还是两者都有）：混合的写成「共 405 项（105 卷 + 300 话）」
    const unit = unitOf(chs);
    const detail = unitDetail(chs);
    const countText = comic.total ? ' · 共 ' + comic.total + ' ' + unit + (detail ? '<span class="nb">（' + detail + '）</span>' : '') : '';
    const extBase = comic.origin ? comic.origin + '/' + comic.id + '/' : '';
    const order = chOrder();
    const list = chapterCells(comic, order);
    // 书架 = 收藏夹：只有这里点「收藏」才会进书架，光看漫画不会自动加
    const onShelf = shelf().some((x) => (x.src || 'msd') === comic.src && (String(x.id) === String(comic.id) || sameBook(x, comic)));

    const readBtn = (label, cls, chapterId) => comic.readable
      ? `<a class="btn ${cls}" href="#/r/${esc(comic.src)}/${esc(comic.id)}/${esc(chapterId)}">${label}</a>`
      : `<a class="btn ${cls}" href="${esc(extBase + chapterId + '.html')}" target="_blank" rel="noopener noreferrer">${label} ↗</a>`;

    APP.innerHTML = `
      ${navHtml('')}
      <div class="wrap">
        <div class="topnav"><a href="#/">← 书架</a> · <span>${esc(comic.label)}</span></div>
        <div class="chead">
          <div class="ccover${cover ? '' : ' ph'}">${coverInner(cover, comic.title)}</div>
          <div class="cinfo">
            <h1>${esc(comic.title || comic.id)}</h1>
            <div class="dim">${esc(comic.author || '')}${countText}${comic.latest ? ' · 最新：' + esc(comic.latest) : ''}</div>
            ${hist ? `<div class="dim">上次读到 ${esc(hist.chapterName || '')}</div>` : ''}
            <div class="cbtns">
              ${hist && comic.readable && chs.some((c) => c.id === hist.chapterId) ? readBtn('继续阅读', 'primary', hist.chapterId) : ''}
              ${chs.length ? readBtn('从头开始', '', chs[0].id) : ''}
              ${chs.length ? readBtn('最新一话', '', chs[chs.length - 1].id) : ''}
              <button class="btn" id="favBtn" title="${onShelf ? '点击取消收藏' : '收藏后，进书架会自动检查有没有新话'}">${onShelf ? '已收藏 ✓' : '＋ 收藏'}</button>
              ${ALL.length > 1 ? '<button class="btn" id="switchBtn" title="在别的源里找同名作品，书架条目和阅读进度一起搬过去">换个源</button>' : ''}
            </div>
            ${comic.readable
              ? ''
              : `<div class="notice">${esc(comic.label)}的章节图片是浏览器里现算的，本站读不了。点章节会在新标签打开源站阅读。</div>`}
          </div>
        </div>
        <div class="chsec">
          <h2 class="sec">章节（${chs.length}）</h2>
          <div class="chsec-r">
            ${chs.length > 100 ? `<div class="jumpbox"><input id="chJump" class="jump" type="number" inputmode="numeric" min="1" placeholder="跳到第几话" aria-label="跳到第几话"><button class="btn jbtn" id="chJumpBtn">跳</button></div>` : ''}
            <div class="seg mini" id="sortSeg" role="group" aria-label="章节排序">
              <button data-o="asc" class="${order === 'asc' ? 'on' : ''}" aria-pressed="${order === 'asc'}">正序</button>
              <button data-o="desc" class="${order === 'desc' ? 'on' : ''}" aria-pressed="${order === 'desc'}">倒序</button>
            </div>
          </div>
        </div>
        <div class="chlist" id="chlist">${list || '<div class="empty">没解析到章节。</div>'}</div>
      </div>
      ${tabbarHtml('home')}`;

    bindNav();

    /* 目录页就把「马上要点进去的那一话」的图片清单取回来。
     * 从目录点进阅读器时，/api/chapter 是一个完整 RTT（线上实测 0.84s），而前端必须
     * 先拿到这份清单才知道第一张图该取哪个地址——这段时间页面上什么都没有，是纯等待。
     * 提前取一次，结果会落进 Service Worker 的 /api/chapter 缓存（TTL 3 分钟），
     * 点进去时直接命中，首图不用再等这个 RTT。用户没点进去的代价只是一个 13KB 的 JSON。 */
    const enterId = comic.readable && chs.length
      ? (hist && chs.some((c) => c.id === hist.chapterId) ? hist.chapterId : chs[0].id)
      : '';
    if (enterId) {
      const alt = (chs.find((c) => c.id === enterId) || {}).alt;
      // 有进度时点进去会滚到上次位置，预取的应该是落点那几页，不是开头两页
      const ratio = hist && hist.chapterId === enterId ? hist.ratio || 0 : 0;
      setTimeout(() => {
        // 已经离开目录页（点了别的链接）就别再发了
        if (!document.getElementById('chlist')) return;
        api(chapterUrl(comic.src, comic.id, enterId, alt))
          .then((d) => warmChapter(d.images, ratio))
          .catch(() => {});
      }, 700);
    }

    const sb = document.getElementById('switchBtn');
    if (sb) sb.onclick = () => openSwitch(comic);

    const favBtn = document.getElementById('favBtn');
    if (favBtn) favBtn.onclick = () => {
      const cs = comic.src;
      const list = shelf();
      const mine = list.find((x) => (x.src || 'msd') === cs && (String(x.id) === String(comic.id) || sameBook(x, comic)));
      if (mine) {
        // 只取消收藏，阅读进度（继续阅读/已读标记）保留；
        // 但必须记墓碑，否则另一台设备一推送，这本书会被书架并集重新加回来
        save(LS.comics, list.filter((x) => x !== mine));
        markGone(itemKey(mine.src || 'msd', mine.id));
        toast('已取消收藏（阅读进度保留）');
      } else {
        putOnShelf({
          comicId: comic.id, title: comic.title, author: comic.author, cover: comic.cover,
          total: comic.total, series: comic.series, readable: comic.readable, chapters: comic.chapters,
        }, cs);
        toast('已收藏，进书架会自动检查新话');
      }
      favBtn.textContent = mine ? '＋ 收藏' : '已收藏 ✓';
      favBtn.title = mine ? '收藏后，进书架会自动检查有没有新话' : '点击取消收藏';
    };

    const seg = document.getElementById('sortSeg');
    if (seg) seg.onclick = (e) => {
      const b = e.target.closest('[data-o]');
      if (!b || b.dataset.o === chOrder() || !chs.length) return;
      save(LS.order, b.dataset.o);
      const box = document.getElementById('chlist');
      if (box) box.innerHTML = chapterCells(comic, b.dataset.o);
      setPressed(seg.querySelectorAll('[data-o]'), b);
      toast(b.dataset.o === 'desc' ? '已切到倒序：最新一话在最前' : '已切到正序：第 1 话在最前');
    };

    /* 目录超过 100 条时给一个「跳到第 N 话」。405 条的目录在手机上要划十几屏，
     * 而读者常常是「电视看到第 900 话，回来接着看」——只能滚是这里最大的可用性缺陷。 */
    const jump = document.getElementById('chJump');
    if (jump) {
      const go = () => {
        const n = Number(String(jump.value).replace(/[^\d]/g, ''));
        if (!n) { jump.focus(); return; }
        const t = jumpTarget(chs, n);
        const el = t && document.querySelector('#chlist .ch[data-id="' + CSS.escape(String(t.id)) + '"]');
        if (!el) {
          const last = chs[chs.length - 1];
          toast('没找到第 ' + n + ' 话；这本目录到「' + (last ? last.name : '?') + '」为止');
          return;
        }
        jump.blur();
        el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el.classList.add('hit');
        setTimeout(() => el.classList.remove('hit'), 2400);
        // 落在最近一话上时说一声，免得读者以为跳偏了
        if (t.name) toast('已定位到「' + t.name + '」');
      };
      jump.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); go(); } };
      const jb = document.getElementById('chJumpBtn');
      if (jb) jb.onclick = go;
    }
  }

  /* ---------------- 换源 ---------------- */

  function openSwitch(comic) {
    const others = ALL.filter((k) => k !== comic.src);
    // 只有 searchable 的源能按名字搜；其余的只能粘地址
    const searchable = others.filter((k) => SOURCES[k].searchable);
    const mask = document.createElement('div');
    mask.className = 'mask';
    mask.innerHTML = `
      <div class="sheet">
        <button class="btn close" id="swClose">关闭</button>
        <h3>「${esc(comic.title || comic.id)}」换源</h3>
        <div class="sub">${searchable.length
          ? `在 ${searchable.map((k) => esc(SOURCES[k].label)).join(' / ')} 里搜同名作品。选中后书架条目换成新源，已读位置按章号接过去。`
          : '没有可搜索的源，直接用下面粘地址换过去。'}</div>
        <div id="swBody"><div class="empty">搜索中…</div></div>
        <div class="sub" style="margin-top:14px">搜不到就粘地址：把别的源的漫画页地址贴进来，也能直接换过去。</div>
        <div class="add" style="margin-top:8px">
          <input id="swPaste" placeholder="https://www.wmanhua.com/comic/623.html" autocomplete="off" spellcheck="false" />
          <button id="swGo">换过去</button>
        </div>
      </div>`;
    document.body.appendChild(mask);

    const close = openDialog(mask);
    mask.onclick = (e) => { if (e.target === mask) close(); };
    mask.querySelector('#swClose').onclick = close;

    const paste = mask.querySelector('#swPaste');
    const goBtn = mask.querySelector('#swGo');
    const go = async () => {
      const t = parseTarget(paste.value);
      if (!t || !SOURCES[t.src]) { toast('没认出这是哪个受支持源的地址'); return; }
      goBtn.disabled = true;
      try {
        await doSwitch(comic, t.src, t.id);
        close();
      } catch (e) {
        toast('换源失败：' + e.message);
        goBtn.disabled = false;
      }
    };
    goBtn.onclick = go;
    paste.onkeydown = (e) => { if (e.key === 'Enter') go(); };

    const body = mask.querySelector('#swBody');
    // 不知道书名（不是从书架点进来的）就别拿 id 去搜——搜出来也是不相干的东西
    const q = String(comic.title || '').trim();
    if (!q) {
      body.innerHTML = '<div class="empty">拿不到这本书的书名（它不是从书架打开的），搜索没法按名字匹配。把别的源的同名作品地址粘到下面就行。</div>';
      return;
    }
    Promise.all(
      searchable.map((k) =>
        api('/api/search?q=' + encodeURIComponent(q) + '&src=' + k)
          .then((d) => (d.items || []).map((it) => ({ ...it, src: k, label: SOURCES[k].label })))
          .catch(() => [])
      )
    ).then((lists) => {
      const items = lists.flat();
      if (!items.length) {
        body.innerHTML = '<div class="empty">没搜到同名作品（同名不同译名也算搜不到）。把源站的漫画页地址粘到下面试试。</div>';
        return;
      }
      body.innerHTML = `<div class="grid">${items.map((c) => `
        <div class="card">
          <a href="javascript:void(0)" data-sw="${esc(c.src)}:${esc(c.id)}">
            <div class="cover${c.cover ? '' : ' ph'}">${coverInner(imgUrl(c.cover), c.title)}</div>
            <div class="ctitle">${esc(c.title || c.id)}</div>
            <div class="cmeta"><span class="badge">${esc(SOURCES[c.src].label)}</span>${esc(c.latest || '')}</div>
          </a>
        </div>`).join('')}</div>`;
      body.querySelectorAll('[data-sw]').forEach((a) => {
        a.onclick = async () => {
          const cut = a.dataset.sw.indexOf(':');
          const s = a.dataset.sw.slice(0, cut);
          const id = a.dataset.sw.slice(cut + 1);
          a.style.opacity = '.45';
          try {
            await doSwitch(comic, s, id);
            close();
          } catch (e) {
            toast('换源失败：' + e.message);
            a.style.opacity = '';
          }
        };
      });
    });
  }

  async function doSwitch(old, newSrc, newId) {
    const data = normalize(await getComic(newId, newSrc, true));
    const chsNew = data.chapters || [];
    const oldById = new Map((old.chapters || []).map((c) => [c.id, c]));

    // 新源里找同章号；没有就退到「不超过它的最近一话」（新源常常比旧源更旧）
    const nearest = (ono) => {
      if (ono == null) return null;
      let best = null;
      for (const c of chsNew) {
        if (c.no == null) continue;
        if (c.no === ono) return c;
        if (c.no < ono && (!best || c.no > best.no)) best = c;
      }
      return best;
    };

    // 章号对不上时（源已下线、拿不到旧目录），从章节名里抠「第N话」再试，最后才按名字匹配
    const numFromName = (nm) => {
      const m = /第\s*(\d{1,4})\s*[话話章回]/.exec(String(nm || ''));
      return m ? Number(m[1]) : null;
    };
    const byName = (nm) => {
      const t = String(nm || '').trim();
      if (!t) return null;
      return chsNew.find((c) => c.name === t) ||
        chsNew.find((c) => c.name && (c.name.includes(t) || t.includes(c.name))) || null;
    };

    // 阅读位置
    const hist = load(LS.hist, {});
    const oldKey = itemKey(old.src, old.id);
    const newKey = itemKey(newSrc, newId);
    const oh = hist[oldKey];
    delete hist[oldKey];
    if (oh) {
      const nc =
        nearest((oldById.get(oh.chapterId) || {}).no) ||
        nearest(numFromName(oh.chapterName)) ||
        byName(oh.chapterName);
      hist[newKey] = {
        ...oh,
        src: newSrc,
        comicId: newId,
        comicTitle: data.title,
        chapterId: nc ? nc.id : '',
        chapterName: nc ? nc.name : oh.chapterName,
        no: nc ? nc.no : oh.no,
        index: nc ? chsNew.findIndex((c) => c.id === nc.id) + 1 : 0,
        total: chsNew.length,
        ts: Date.now(),
      };
    }
    save(LS.hist, hist);

    // 已读标记
    const readAll = load(LS.read, {});
    const or = readAll[oldKey] || {};
    const nr = {};
    Object.keys(or).forEach((cid) => {
      const nc = nearest((oldById.get(cid) || {}).no);
      if (nc) nr[nc.id] = 1;
    });
    delete readAll[oldKey];
    if (Object.keys(nr).length) readAll[newKey] = nr;
    save(LS.read, readAll);

    // 书架条目换掉（保留加入时间与位置）；换源当下就以新源话号为基线，免得立刻冒角标
    const list = shelf();
    const i = list.findIndex((x) => (x.src || 'msd') === old.src && x.id === old.id);
    const item = {
      id: newId, src: newSrc,
      title: data.title, author: data.author,
      cover: data.cover, total: data.total,
      series: data.series || '',
      readable: true,
      addedAt: i >= 0 ? list[i].addedAt : Date.now(),
    };
    if (i >= 0) list[i] = item;
    else list.unshift(item);
    save(LS.comics, list);
    // 换源后旧条目从书架消失：同样要记墓碑，否则另一台设备同步时会把旧源那条当「本地独有」加回来
    if (oldKey !== newKey) markGone(oldKey);

    // 更新检查的缓存跟着条目走，旧源的摘要作废
    const upd = updMap();
    delete upd[old.src + ':' + old.id];
    upd[newSrc + ':' + newId] = {
      total: data.total, maxNo: maxNoOf(data.chapters) || data.total || 0, latest: data.latest || '', ts: Date.now(),
    };
    save(LS.upd, upd);

    rememberComic(newSrc + ':' + newId, data);
    toast('已换到' + SOURCES[newSrc].label + '：' + (data.title || newId));
    location.hash = '#/c/' + newSrc + '/' + newId;
  }

export { viewComic, chapterCells, renderComic, openSwitch, doSwitch };
