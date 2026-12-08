/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { APP, SOURCES, ALL, FEED_SRCS, curFilter, setFilter, toast } from './env.js';
import { load, save, LS } from './store.js';
import { esc, imgUrl, coverInner, firstChar, noFromName, itemKey, unitOf } from './text.js';
import { shelf, putOnShelf, markGone } from './shelf.js';
import { getComic, normalize, staleComic, api, chapterUrl, warmChapter, FAIL_CN, loadSourceWarn } from './api.js';
import { updMap, updAgoTxt, updDelta, paintBadges, checkUpdates } from './updates.js';
import { navHtml, tabbarHtml, bindNav } from './nav.js';
import { openShareImage } from './share.js';
import { openBackup } from './backup.js';
import { openSwitch } from './comic.js';

  function viewHome(q) {
    const searching = !!q;
    document.title = (searching ? '搜索：' + q : '书架') + ' · 漫栈';
    document.body.className = '';
    window.scrollTo(0, 0);

    const filter = curFilter();
    // 只显示「源还在」的书；被移除的源留下的条目单独列在下面，给一次换源的机会
    const all = shelf().filter((c) => SOURCES[c.src || 'msd']);
    const orphan = shelf().filter((c) => !SOURCES[c.src || 'msd']);
    const list = filter === 'all' ? all : all.filter((c) => (c.src || 'msd') === filter);
    const hist = load(LS.hist, {});
    const onlyNew = !!load('mk.onlyupd', false);
    const sort = load('mk.sort', 'upd');
    const upd = updMap();

    // 只看有更新 / 排序：只影响展示顺序，不动存储
    let shown = list;
    if (onlyNew) shown = shown.filter((c) => updDelta(c, upd[itemKey(c.src, c.id)], hist) > 0);
    if (sort === 'title') {
      shown = shown.slice().sort((a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'));
    } else if (sort === 'upd') {
      shown = shown.slice().sort((a, b) => (upd[itemKey(b.src, b.id)] || {}).ts - (upd[itemKey(a.src, a.id)] || {}).ts || (hist[itemKey(b.src, b.id)] || {}).ts - (hist[itemKey(a.src, a.id)] || {}).ts);
    }

    const rec = Object.entries(hist)
      .filter(([, h]) => h && h.chapterId && SOURCES[h.src || 'msd'])
      .sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0))[0];

    let heroHtml = '';
    if (rec) {
      const [hkey, h] = rec;
      const hsrc = h.src || 'msd';
      // 键是「源:ID」，老数据可能仍是纯 ID，统一从值里取，取不到再剥键
      const cid = h.comicId || hkey.slice(hkey.indexOf(':') + 1);
      const c = all.find((x) => x.id === cid && (x.src || 'msd') === hsrc) || {};
      const title = h.comicTitle || c.title || cid;
      // 进度要按「目录里的位置」算，不能拿话号跟条数相减：
      // 有的源（漫画1234）目录里混着几十章「只有名字、没有话号」的条目，
      // 这种书 maxNo 远小于目录条数，用话号算会凭空多出「剩 N 话」。
      const total = Number(c.total) || Number(h.total) || 0;
      const pos = Number(h.index) > 0 ? Number(h.index) : 0;
      const rno = Number(h.no) > 0 ? Number(h.no) : (noFromName(h.chapterName) || 0);
      const done = Math.min(pos || rno, total || Infinity) || 0;
      const pct = total ? Math.min(100, Math.max(0, Math.round((done / total) * 100))) : 0;
      const left = total ? Math.max(0, total - done) : 0;
      const cover = c.cover ? imgUrl(c.cover) : '';
      const readerHref = `#/r/${esc(hsrc)}/${esc(cid)}/${esc(h.chapterId)}`;
      heroHtml = `
      <section class="hero">
        <a class="hero-cover${cover ? '' : ' ph'}" href="${readerHref}">${coverInner(cover, title)}</a>
        <div class="hero-body">
          <div class="eyebrow">继续阅读</div>
          <h2>${esc(title)}</h2>
          <p>读到 ${esc(h.chapterName || '未开始')}${total ? ' · 共 ' + total + ' 话' : ''}</p>
          <div class="hero-bar"><i style="width:${pct}%"></i></div>
          <div class="hero-meta"><span>已读 ${pct}%</span>${total ? `<span>${left ? `剩 ${left} 话` : '已追平最新话'}</span>` : ''}</div>
        </div>
        <div class="hero-actions">
          <a class="btn primary" href="${readerHref}">继续阅读</a>
          <a class="btn" href="#/c/${esc(hsrc)}/${esc(cid)}">目录</a>
        </div>
      </section>`;
    }

    const cards = shown.map((c) => {
      const h = hist[itemKey(c.src, c.id)];
      const cover = imgUrl(c.cover);
      const cs = c.src || 'msd';
      const meta = [c.total ? `<span data-total>${c.total} 话</span>` : '', h ? '读到 ' + esc(h.chapterName || '') : '']
        .filter(Boolean).join(' · ');
      return `
      <div class="card" data-card="${esc(cs + ':' + c.id)}">
        <b class="upd" hidden></b>
        <a href="#/c/${esc(cs)}/${esc(c.id)}">
          <div class="cover${cover ? '' : ' ph'}">${coverInner(cover, c.title)}</div>
          <div class="ctitle">${esc(c.title || c.id)}</div>
          <div class="cmeta"><span class="badge">${esc((SOURCES[cs] || {}).label || cs)}</span>${meta}</div>
        </a>
        <button class="del" data-del="${esc(cs + ':' + c.id)}" title="从书架移除">✕</button>
      </div>`;
    }).join('');

    // 筛选条：全部 / 每个源
    const seg = [
      `<button data-f="all" class="${filter === 'all' ? 'on' : ''}" aria-pressed="${filter === 'all'}">全部</button>`,
      ...ALL.map((k) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}" aria-pressed="${filter === k}">${esc(SOURCES[k].label)}</button>`),
    ].join('');

    APP.innerHTML = `
      ${navHtml(searching ? 'search' : 'home', q)}
      <div class="wrap">
        <div id="srcwarn" hidden></div>
        ${searching
          ? `<h2 class="sec" style="margin-top:6px">“${esc(q)}”的结果 <span class="smeta" id="smeta"></span></h2>
             <div class="grid" id="results"><div class="empty">所有源一起搜…</div></div>
             <p class="back"><a href="#/">← 返回书架</a></p>`
          : `${heroHtml}
<div class="shelf-head">
                <div>
                  <h1>书架 <span class="count">${shown.length}</span></h1>
                  <p>${filter === 'all' ? '追更中的作品' : esc(SOURCES[filter].label) + ' 的作品'}${updAgoTxt()}</p>
                </div>
                <div class="shelf-tools">
                  <button class="chip-toggle${onlyNew ? ' on' : ''}" id="onlyNew">只看有更新</button>
                  <select class="sortsel" id="sortSel" title="排序">
                    <option value="upd"${sort === 'upd' ? ' selected' : ''}>最近更新</option>
                    <option value="added"${sort === 'added' ? ' selected' : ''}>添加顺序</option>
                    <option value="title"${sort === 'title' ? ' selected' : ''}>书名</option>
                  </select>
                  <button class="chip-toggle" id="updBtn" title="立刻去各源核对有没有新话（平时 30 分钟自动查一次）">检查更新</button>
                  <button class="kebab" id="shareBtn" title="生成书架分享图" aria-label="生成书架分享图">
                    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7"
                         stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px">
                      <path d="M3.5 8.6h3l1.5-2.1a1.2 1.2 0 0 1 1-.5h6a1.2 1.2 0 0 1 1 .5l1.5 2.1h3a1 1 0 0 1 1 1v8.3a1 1 0 0 1-1 1h-17a1 1 0 0 1-1-1V9.6a1 1 0 0 1 1-1z"/>
                      <circle cx="12" cy="13.4" r="3.4"/>
                    </svg>
                  </button>
                  <button class="kebab" id="moreBtn" title="书架备份">⋯</button>
                </div>
              </div>
             ${ALL.length > 1 ? `<div class="seg chips" id="seg" role="group" aria-label="按来源筛选">${seg}</div>` : ''}
             <div class="grid">${cards || `<div class="empty">${onlyNew ? '没有检测到更新的作品。' : '书架是空的。上面搜漫画名，或粘一个漫画详情页地址。'}</div>`}</div>
             ${orphan.length && filter === 'all'
               ? `<h2 class="sec">来源已下线（${orphan.length}）</h2>
                  <div class="grid">${orphan.map((c) => `
                    <div class="card">
                      <a href="javascript:void(0)" data-rebind="${esc((c.src || 'msd') + ':' + c.id)}">
                        <div class="cover ph">${esc(firstChar(c.title))}</div>
                        <div class="ctitle">${esc(c.title || c.id)}</div>
                        <div class="cmeta"><span class="badge">源已移除</span>点这里换个源</div>
                      </a>
                      <button class="del" data-del="${esc((c.src || 'msd') + ':' + c.id)}" title="从书架移除">✕</button>
                    </div>`).join('')}</div>
                  <p class="dim" style="margin:8px 2px 0;font-size:12.5px">这些书来自已经下线的源（如漫士多、异次元、G站）。点卡片会在现存的源里搜同名作品，已读进度按章节名接过去。</p>`
               : ''}`}
      </div>
      ${tabbarHtml(searching ? 'search' : 'home')}`;

    bindNav(submit);

    /* 书架顶部的「继续阅读」是首屏主路径：点下去直接进阅读器，中间没有目录页可以缓冲，
     * 于是那一话的清单请求（线上实测 0.84s）和首图请求全都得现等。
     * 这里在书架画完之后提前取回来——清单进 SW 缓存，头两页图进浏览器 immutable 缓存，
     * 点「继续阅读」时首屏基本是立刻出来的。用户只是看看书架没点，代价是一个 13KB JSON。 */
    if (rec && !searching) {
      const [hkey0, h0] = rec;
      const hsrc0 = h0.src || 'msd';
      const cid0 = h0.comicId || hkey0.slice(hkey0.indexOf(':') + 1);
      const def0 = SOURCES[hsrc0];
      if (def0 && def0.readable && h0.chapterId) {
        // 有进度时点进去会滚到上次位置，要预取的是落点那几页，不是开头两页
        setTimeout(() => {
          if (!document.querySelector('.hero')) return; // 已经翻到别的页了
          api(chapterUrl(hsrc0, cid0, h0.chapterId))
            .then((d) => warmChapter(d.images, h0.ratio || 0))
            .catch(() => {});
        }, 800);
      }
    }

    const segBox = document.getElementById('seg');
    if (segBox) segBox.onclick = (e) => {
      const b = e.target.closest('[data-f]');
      if (!b || b.dataset.f === filter) return;
      setFilter(b.dataset.f);
      if (searching) location.hash = '#/';
      else viewHome();
    };

    const onlyBtn = document.getElementById('onlyNew');
    if (onlyBtn) onlyBtn.onclick = () => { save('mk.onlyupd', !onlyNew); viewHome(); };
    const sortSel = document.getElementById('sortSel');
    if (sortSel) sortSel.onchange = () => { save('mk.sort', sortSel.value); viewHome(); };

    // 手动核对更新：不走 30 分钟节流，点一次就真去问一遍源站
    const updBtn = document.getElementById('updBtn');
    if (updBtn) updBtn.onclick = async () => {
      if (updBtn.disabled) return;
      const label = updBtn.textContent;
      updBtn.disabled = true;
      updBtn.textContent = '核对中…';
      const r = await checkUpdates(true).catch(() => ({ ok: false, fresh: 0 }));
      updBtn.disabled = false;
      updBtn.textContent = label;
      if (!r || !r.ok) { toast('这次没连上源站，稍后再试'); return; }
      toast(r.fresh ? `核对完成：${r.fresh} 部有新话` : '核对完成：暂时没有新话');
      viewHome(); // 重画一次，「最近更新」排序和副标题才会跟上
    };
    const moreBtn = document.getElementById('moreBtn');
    if (moreBtn) moreBtn.onclick = openBackup;
    const shareBtn = document.getElementById('shareBtn');
    if (shareBtn) shareBtn.onclick = openShareImage;

    async function submit(v) {
      v = (v || '').trim();
      if (!v) return;

      // 看起来是漫画地址 → 按域名判断是哪个源，直接进书架
      const target = parseTarget(v);
      if (target) {
        // 认得出的旧源（已经下线的），别让它掉进「源站没有这一部」这种误导性报错
        if (!SOURCES[target.src]) {
          toast(target.src
            ? '这个源已经下线了。回书架点这部书的卡片可以换到现有的源。'
            : '这个地址不是本站支持的源，认不出是哪一部。');
          return;
        }
        try {
          const data = await getComic(target.id, target.src, true);
          putOnShelf(data, target.src);
          toast('已加入书架：' + (data.title || target.id) + '（' + data.total + ' ' + unitOf(data.chapters) + '）');
          location.hash = '#/c/' + target.src + '/' + target.id;
        } catch (e) {
          toast('添加失败：' + e.message);
        }
        return;
      }

      const next = '#/s/' + encodeURIComponent(v);
      if (location.hash === next) viewHome(v);
      else location.hash = next;
    }


    if (searching) {
      const box = document.getElementById('results');
      const meta = document.getElementById('smeta');
      api('/api/search?q=' + encodeURIComponent(q))
        .then((data) => {
          const groups = data.groups || [];
          if (meta) {
            /* 「已滤 N 条」是特意露出来的：结果条数比源站说的少时，读者要能看出
             * 是「被判定为无关收起来了」，而不是「有几条没加载出来」。 */
            const cut = data.filtered > 0 ? ` · 已滤 ${data.filtered} 条无关` : '';
            meta.innerHTML = groups
              .map((g) => `${esc(g.label)} ${g.error ? '<b class="bad">' + esc(FAIL_CN[g.error] || '失败') + '</b>' : g.count + ' 条'}`)
              .join(' · ') + cut;
          }
          if (!data.items || !data.items.length) {
            const bad = groups.filter((g) => g.error);
            box.innerHTML = '<div class="empty">' +
              esc(bad.length
                ? '所有源都没返回结果（' + bad.map((g) => g.label + ' ' + (FAIL_CN[g.error] || '失败')).join('；') + '）'
                : '没搜到。换个别名或更短的关键词试试。') + '</div>';
            return;
          }
          box.innerHTML = data.items.map((c) => `
            <div class="card">
              <a href="#/c/${esc(c.src)}/${esc(c.id)}">
                <div class="cover${c.cover ? '' : ' ph'}">${c.pick ? '<span class="picktag">最新</span>' : ''}${coverInner(imgUrl(c.cover), c.title)}</div>
                <div class="ctitle">${esc(c.title || c.id)}</div>
                <div class="cmeta"><span class="badge">${esc(c.label || c.src)}</span>${esc([c.author, c.latest].filter(Boolean).join(' · '))}</div>
              </a>
            </div>`).join('');
        })
        .catch((e) => {
          box.innerHTML = `<div class="errbox">搜索失败：${esc(e.message)}</div>`;
        });
    }

    APP.querySelectorAll('[data-rebind]').forEach((a) => {
      a.onclick = () => {
        const raw = a.dataset.rebind;
        const p = raw.indexOf(':');
        const cs = raw.slice(0, p);
        const id = raw.slice(p + 1);
        const item = shelf().find((x) => (x.src || 'msd') === cs && x.id === id);
        if (!item) return;
        // 章节列表拿不到了（源已下线），换源时按「章节名」接进度
        openSwitch({ id: item.id, src: cs, title: item.title || '', chapters: [] });
      };
    });

    APP.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = (e) => {
        e.preventDefault();
        const raw = b.dataset.del;
        const p = raw.indexOf(':');
        const cs = p > 0 ? raw.slice(0, p) : 'msd';
        const id = p > 0 ? raw.slice(p + 1) : raw;
        if (!confirm('从书架移除这部？（阅读进度一起删掉，漫画本身不受影响）')) return;
        save(LS.comics, shelf().filter((x) => !((x.src || 'msd') === cs && x.id === id)));
        markGone(itemKey(cs, id)); // 记墓碑，否则下次同步会被别的设备的旧书架复活
        const hk = itemKey(cs, id);
        const h = load(LS.hist, {});
        delete h[hk];
        save(LS.hist, h);
        const rd = load(LS.read, {});
        delete rd[hk];
        save(LS.read, rd);
        const upd = updMap();
        delete upd[cs + ':' + id];
        save(LS.upd, upd);
        viewHome();
      };
    });

    if (!searching && list.length) {
      paintBadges(); // 先用上次的缓存结果把角标画出来，不等网络
      checkUpdates().catch(() => {});
    }
    if (!searching) loadSourceWarn();
  }

  /* ---------------- 最近更新（全站各源） ----------------
   * 不依赖书架：后端去各源的「最近更新」列表页抓一页，按源交叉排列。
   * 源站没有统一时间，只有图库带「X分钟前更新」，其余按页面顺序（新→旧）。
   */

  /** 「最新话」按钮：先取一次目录拿到最后一话，再直接进阅读页（省掉在目录里找） */
  async function openLatest(src, id, btn) {
    if (!SOURCES[src]) return toast('这个源已经下线了');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = '打开中…';
    try {
      // 「最新话」是用户明确要最新：一律绕缓存（否则边缘缓存里的旧目录会少最后一话）
      staleComic.delete(itemKey(src, id));
      const c = normalize(await getComic(id, src, true));
      const chs = c.chapters || [];
      if (!chs.length) throw new Error('没解析到章节');
      location.hash = '#/r/' + src + '/' + id + '/' + chs[chs.length - 1].id;
    } catch (e) {
      toast('打不开最新话：' + e.message);
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  async function viewUpdates() {
    document.title = '最近更新 · 漫栈';
    document.body.className = '';
    window.scrollTo(0, 0);

    const saved = load(LS.rfilter, '');
    const filter = FEED_SRCS.includes(saved) ? saved : FEED_SRCS[0];

    APP.innerHTML = `
      ${navHtml('updates')}
      <div class="wrap">
        <header class="hdr">
          <h1>最近更新</h1>
          <div class="tools">
            <div class="seg" id="useg" role="group" aria-label="按来源筛选">
              ${FEED_SRCS.map((k) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}" aria-pressed="${filter === k}">${esc(SOURCES[k].label)}</button>`).join('')}
            </div>
          </div>
        </header>
        <h2 class="sec">最新更新 <span class="smeta" id="umeta"></span></h2>
        <div class="grid" id="ulist"><div class="empty">正在取更新榜…</div></div>
        <p class="dim" style="margin-top:20px;font-size:12.5px">来自该源自己的「最近更新」列表，后台每 10 分钟抓一次；打开时先显示上次结果，再静默刷新。点卡片进目录。</p>
      </div>
      ${tabbarHtml('updates')}`;

    bindNav();

    document.getElementById('useg').onclick = (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      save(LS.rfilter, b.dataset.f);
      viewUpdates();
    };

    const box = document.getElementById('ulist');
    const meta = document.getElementById('umeta');

    // 卡片上的「最新话」走事件委托，重画卡片不用重绑
    box.onclick = (e) => {
      const lt = e.target.closest('[data-latest]');
      if (lt) {
        e.preventDefault();
        const raw = lt.dataset.latest;
        const i = raw.indexOf(':');
        openLatest(raw.slice(0, i), raw.slice(i + 1), lt);
      }
    };

    /* 原先写「更新于 N 小时前」，容易被读成「你这一页是 N 小时前抓的」。
     * 实际是后台那份更新榜快照的生成时刻：cron 每 10 分钟刷一次、KV 15 分钟过期，
     * 所以超过 30 分钟还没换，就是后台真的没在跑，明说比让读者猜好。 */
    const since = (ms) => {
      const m = Math.round(ms / 60000);
      if (m < 1) return '刚刚';
      if (m < 60) return m + ' 分钟前';
      if (m < 60 * 24) return Math.round(m / 60) + ' 小时前';
      return Math.round(m / 1440) + ' 天前';
    };
    const STALE_MS = 30 * 60000;
    // 「数据 刚刚同步」中间那个空格在中文里很别扭，一分钟内单独说
    const syncTxt = (age) => (age < 60000 ? '数据刚刚同步' : '数据 ' + since(age) + '同步');

    const paint = (data) => {
      const groups = (data.groups || []).filter((g) => FEED_SRCS.includes(g.src));
      const g = groups.find((x) => x.src === filter);
      if (meta) {
        const age = data.ts ? Math.max(0, Date.now() - data.ts) : 0;
        // 抓取失败时列表会沿用上一版快照（后端标 stale）：必须写出来，
        // 否则「数据是旧的、封面又是死链」看起来就像本站坏了
        meta.innerHTML =
          (g ? `${esc(g.label)} ${g.error ? '<b class="bad">' + esc(FAIL_CN[g.error] || '失败') + '</b>' : g.count + ' 条'}` : '') +
          (g && g.stale ? ' · <b class="bad">下面是旧榜</b>' : '') +
          (data.ts ? `${g ? ' · ' : ''}${syncTxt(age)}` + (age > STALE_MS ? ' · <b class="bad">更新可能已停</b>' : '') : '');
      }

      const items = (data.items || []).filter((c) => c.src === filter);
      if (!items.length) {
        box.innerHTML = '<div class="empty">' +
          esc(g && g.error
            ? `${g.label}暂时取不到更新榜（${FAIL_CN[g.error] || '失败'}），过几分钟再来。`
            : '这个源暂时没有更新条目。') + '</div>';
        return;
      }

      const lib = new Map(shelf().map((b) => [itemKey(b.src || 'msd', b.id), b]));
      const hist = load(LS.hist, {});
      const upd = updMap();

      box.innerHTML = items.map((c) => {
        const k = itemKey(c.src, c.id);
        const book = lib.get(k);
        const n = book ? updDelta(book, upd[k], hist) : 0;
        return `
      <div class="card">
        <a href="#/c/${esc(c.src)}/${esc(c.id)}">
          <div class="cover${c.cover ? '' : ' ph'}">${coverInner(imgUrl(c.cover), c.title)}</div>
          <div class="ctitle">${esc(c.title || c.id)}</div>
          <div class="cmeta">${book ? `<span class="inlib">书架${n ? ' · 还有 ' + n + ' 话' : ''}</span>` : ''}<span class="badge">${esc(c.label || (SOURCES[c.src] || {}).label || c.src)}</span>${esc([c.latest, c.time].filter(Boolean).join(' · '))}</div>
        </a>
        <button class="latest" data-latest="${esc(c.src)}:${esc(c.id)}">最新话</button>
      </div>`;
      }).join('');
    };

    // 先画上次的结果（秒开），再去拿新的；拿不到就保留旧的
    const cached = load(LS.rfeed, null);
    if (cached && cached.items && cached.items.length) paint(cached);

    let data;
    try {
      data = await api('/api/recent');
    } catch (e) {
      if (!cached || !cached.items || !cached.items.length) {
        box.innerHTML = `<div class="errbox">更新榜取不回来：${esc(e.message)}</div>`;
      }
      return;
    }
    save(LS.rfeed, { ts: data.ts, items: data.items, groups: data.groups });
    paint(data);
  }

  /** 从输入里认出「这是某部漫画」：按域名判断源，取不出就返回 null（当关键词搜） */
  function parseTarget(v) {
    const s = String(v).trim();
    let m = s.match(/wmh1234\.com\/comic\/(\d+)\.html/i);
    if (m) return { src: 'wmh1234', id: m[1] };
    // W漫画的 id 也是纯数字，必须按域名先认
    m = s.match(/wmanhua\.com\/comic\/(\d+)/i);
    if (m) return { src: 'wmanhua', id: m[1] };
    // 包子系（kukuc / 各种 baozimh 换皮）：源已下线，但地址还必须认出来，
    // 否则粘进来会被下面的通用规则截成 id 去搜，蹦出一堆不相干的结果。
    m = s.match(/(?:kukuc\.co|baozimh\w*\.com)\/comic\/([A-Za-z0-9_-]+)/i);
    if (m) return { src: 'kukuc', id: m[1] };
    // 别的站的 /comic/ 地址不猜源：各源 ID 体系互不相通，猜错会打开另一本书。
    // 返回 src:'' 让调用方给出「这个源不支持」的明确提示，而不是拿 id 去搜出一堆不相干结果。
    m = s.match(/\/comic\/([A-Za-z0-9]+)/i);
    if (m) return { src: '', id: m[1] };
    // 只有长得像 ID 的才当 ID；漫画名里基本不会只有字母数字
    if (/^[A-Za-z0-9]{8,20}$/.test(s)) return { src: '', id: s };
    return null;
  }

export { viewHome, viewUpdates, openLatest, parseTarget };
