/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { APP, SOURCES, toast } from './env.js';
import { load, save, LS, dimsMap, dimsReady, idbPut } from './store.js';
import { esc, noFromName, itemKey } from './text.js';
import { shelf, putOnShelf, markGone, sameBook } from './shelf.js';
import { getComic, normalize, comicCache, errTip, api, chapterUrl } from './api.js';
import { openSwitch } from './comic.js';
import { markRead } from './history.js';
import { runtime } from './runtime.js';
import { createReaderDebug } from './debug.js';
import { imgSrc, canonical, imgLine, setImgLine, DIRECT, PROXY } from './imgline.js';
import { openDialog, setPressed } from './a11y.js';
import { shouldPersist } from '../sync.js';

  // 本次会话里已经取过的章节（含预取），翻章时不用再等接口
  const chapterCache = new Map();
  const prefetchPending = new Map();
  const PREFETCHED = new Set();

  /* ---------------- 阅读器 ---------------- */

  /** 取一话：所有源都由后端 /api/chapter 直接给好 images */
  const fetchChapter = (src, comicId, chapterId, alt) => api(chapterUrl(src, comicId, chapterId, alt));

  function cacheChapter(key, data) {
    chapterCache.set(key, data);
    if (chapterCache.size > 30) chapterCache.delete(chapterCache.keys().next().value);
  }
  // 已经提示过「用的是本地清单」的章节：一话提示一次，翻页不重复弹
  const STALE_NOTICED = new Set();

  /** 预取章节清单；imgCount>0 时顺带抓前 N 张图。重复调用只发一次请求 */
  function prefetchChapter(src, comicId, chapterId, alt, imgCount = 0) {
    const key = itemKey(src, chapterId);
    if (!chapterId) return;

    const loadImgs = (d) => {
      if (!imgCount) return;
      const ik = 'img:' + key + ':' + imgCount;
      if (PREFETCHED.has(ik)) return;
      PREFETCHED.add(ik);
      (d.images || []).slice(0, imgCount).forEach((s) => {
        const im = new Image();
        im.decoding = 'async';
        im.src = imgSrc(s);
        // 下完就顺手解码：不解码的话，滚到那一页时还要在主线程解一张 1200×1600，
        // 手机上会掉一帧到两帧（表现为「图出来了但卡一下」）。解码失败无所谓，忽略。
        if (im.decode) im.decode().catch(() => {});
      });
    };

    const cached = chapterCache.get(key);
    if (cached) return loadImgs(cached);

    let p = prefetchPending.get(key);
    if (!p) {
      p = fetchChapter(src, comicId, chapterId, alt)
        .then((d) => { cacheChapter(key, d); return d; })
        .finally(() => prefetchPending.delete(key));
      prefetchPending.set(key, p);
      p.catch(() => {});
    }
    p.then(loadImgs).catch(() => {});
  }

  async function viewReader(src, comicId, chapterId) {
    document.body.className = 'reader-mode';
    window.scrollTo(0, 0);
    document.title = '阅读 · 漫栈';
    if (!SOURCES[src]) {
      APP.innerHTML = `<div class="wrap"><div class="topnav"><a href="#/">← 书架</a></div>
        <div class="errbox"><b>这个源已经下线了</b><br />
          <span class="dim">这一话来自已移除的源。回书架搜同名作品换个源接着看。</span></div></div>`;
      return;
    }

    const chKey = itemKey(src, chapterId);
    const cachedComic = comicCache.get(src + ':' + comicId);
    let comic = cachedComic ? normalize(cachedComic) : null;
    // 目录和章节并行发：目录只用于标题和上一/下一话，别再挡在章节请求前面
    const comicP = getComic(comicId, src).then(normalize).catch(() => null);
    const altOf = (c) => {
      const m = c && (c.chapters || []).find((x) => x.id === chapterId);
      return m && m.alt;
    };

    let data = chapterCache.get(chKey);
    // 上一章可能已经把这一话预取到一半了：等它那个请求，别再发一个一模一样的
    if (!data && prefetchPending.has(chKey)) data = await prefetchPending.get(chKey).catch(() => null);
    if (!data) {
      /* 骨架屏而不是「载入中…」：顶栏先出来，用户随时能返回；
       * 下面两页灰块按 2:3 占位，图真到了不会二次跳动。 */
      APP.innerHTML = `
        <div class="pgbar"><i></i></div>
        <div class="rbar">
          <a class="rbtn" href="#/c/${esc(src)}/${esc(comicId)}" title="返回目录">←</a>
          <div class="rmid"><div class="rtitle">载入中…</div></div><div class="ract"></div>
        </div>
        <div class="rskeleton"><i></i><i></i></div>`;
      try {
        try {
          data = await fetchChapter(src, comicId, chapterId, altOf(comic));
        } catch (e) {
          // 目录还没回来时拿不到 alt；等目录到了再按同章号副本试一次
          if (!comic) comic = await comicP;
          if (!comic) throw e;
          data = await fetchChapter(src, comicId, chapterId, altOf(comic));
        }
        cacheChapter(chKey, data);
      } catch (e) {
        const hint = e.code === 'decrypt_failed'
          ? '密钥被源站换了。需要在浏览器里重新提取一次（我可以给你步骤）。'
          : e.code === 'not_readable'
            ? '这个源不支持站内阅读，只能跳回源站看。'
            : errTip(e.code);
        APP.innerHTML = `
        <div class="rbar">
          <a class="rbtn" href="#/c/${esc(src)}/${esc(comicId)}">←</a>
          <div class="rmid"><div class="rtitle">这一章载入失败</div></div><div></div>
        </div>
        <div class="wrap" style="padding-top:76px">
          <div class="errbox"><b>${esc(e.message)}</b><br />${esc(hint)}<br />
            <span class="dim">章节 ID：<code>${esc(chapterId)}</code></span>
            <div class="acts">
              <button class="btn" id="chRetry">重试</button>
              <button class="btn primary" id="chSw">换个源</button>
            </div>
          </div>
        </div>`;
        const chRetry = document.getElementById('chRetry');
        if (chRetry) chRetry.onclick = () => viewReader(src, comicId, chapterId);
        const chSw = document.getElementById('chSw');
        if (chSw) {
          chSw.onclick = () => openSwitch(
            comic
              ? { id: comic.id, src, title: comic.title, chapters: comic.chapters }
              : { id: comicId, src, title: '', chapters: [] }
          );
        }
        return;
      }
    }

    comic = comic || await comicP;

    /* 兜底数据要留痕：这份清单来自服务端 KV，说明源站这一刻取不到（超时/404/挂掉）。
     * 图还是能看，但别让人以为源站好好的——顺带解释为什么可能缺页。 */
    if (data.stale && !STALE_NOTICED.has(chKey)) {
      STALE_NOTICED.add(chKey);
      toast('源站这一话暂时取不到，先用本地存的清单');
    }
    // 章节地址统一带上漫画 id：漫画1234、W漫画的章节 URL 都需要它来拼
    const chMeta = comic ? (comic.chapters || []).find((c) => c.id === chapterId) : null;

    const chs = comic ? comic.chapters : [];
    const idx = chs.findIndex((c) => c.id === chapterId);
    const chName = data.title || (idx >= 0 ? chs[idx].name : chapterId);
    // 标签页标题带上作品和话名：切回来一眼知道看到哪，书签也认得出来
    document.title = chName + (comic && comic.title ? ' · ' + comic.title : '') + ' · 漫栈';
    // 源站页面给了上一/下一章就用它，没给就按目录顺序推
    const prevId = data.prev || (idx > 0 ? chs[idx - 1].id : null);
    const nextId = data.next || (idx >= 0 && idx < chs.length - 1 ? chs[idx + 1].id : null);
    const hist = load(LS.hist, {})[itemKey(src, comicId)];
    const same = hist && hist.chapterId === chapterId;
    const target = same && typeof hist.ratio === 'number' && hist.ratio < 0.97 ? hist.ratio : 0;

    APP.innerHTML = `
      <div class="pgbar"><i></i></div>
      <div class="rbar">
        <a class="rbtn" href="#/c/${esc(src)}/${esc(comicId)}" title="返回目录">←</a>
        <div class="rmid">
          <div class="rtitle">${esc(chName)}</div>
          <div class="rsub">${esc(comic ? comic.title : comicId)}${idx >= 0
            ? ' · ' + (idx + 1) + '/' + chs.length : ' · ' + data.count + ' 页'}</div>
        </div>
        <div class="ract">
          <button class="rbtn" id="rSet" title="阅读设置" aria-label="阅读设置">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>
          </button>
          <button class="rbtn" id="rFav" title="收藏到书架" aria-label="收藏到书架">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3.5h12a1 1 0 0 1 1 1V21l-7-4.2L5 21V4.5a1 1 0 0 1 1-1z"/></svg>
          </button>
        </div>
      </div>
      <button class="side prev" id="prevSide" ${prevId ? '' : 'disabled'} title="上一章（←）" aria-label="上一章">‹</button>
      <button class="side next" id="nextSide" ${nextId ? '' : 'disabled'} title="下一章（→）" aria-label="下一章">›</button>
      <div class="reader" id="reader"></div>
      <div class="rload" id="rload" hidden><i></i><span>载入中</span></div>
      <div class="rbot" id="rbot">
        <div class="rb-slider">
          <input type="range" id="pageRange" min="0" max="1000" value="0" aria-label="阅读进度" />
          <span class="rb-num" id="pageNum">1 / ${data.images.length || 1}</span>
        </div>
        <div class="rb-acts">
          <button class="rb-act" id="bPrev" ${prevId ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="15 18 9 12 15 6"/></svg>
            <span>上一章</span>
          </button>
          <button class="rb-act" id="bHome">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 10.5 12 4l8 6.5"/><path d="M6 10v9h12v-9"/></svg>
            <span>首页</span>
          </button>
          <button class="rb-act" id="bChs" ${chs.length ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/></svg>
            <span>章节</span>
          </button>
          <button class="rb-act" id="bFull">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>
            <span id="bFullTxt">全屏</span>
          </button>
          <button class="rb-act" id="bNext" ${nextId ? '' : 'disabled'}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polyline points="9 18 15 12 9 6"/></svg>
            <span>下一章</span>
          </button>
        </div>
      </div>`;

    /* ---- 图片 ---- */
    // 尺寸表不挡首屏：先用已知的，IndexedDB 读完再补上未知的
    const dims = dimsMap;
    const dimsP = dimsReady();

    // 下一章清单 300ms 后就开始取（只是 JSON），前 6 张图等页面稳定后再抓
    const nextMeta = nextId ? chs.find((c) => c.id === nextId) : null;
    const prefetchNext = (n) => prefetchChapter(src, comicId, nextId, nextMeta && nextMeta.alt, n);
    const prefetchTimers = nextId
      ? [setTimeout(() => prefetchNext(0), 300), setTimeout(() => prefetchNext(6), 1500)]
      : [];
    let nextImgsPrefetched = false;

    /* 提前多少页开始排队。按「页数」而不是视口比例给：一张冷图要 1.8–2.4s（边缘
     * MISS 时从图床直取），而单页高度跟宽度走、跟视口无关——桌面宽屏上这一话有的页
     * 有 2300px 高，原来 IO 的 2.5 个视口（约 1570px）连一页都盖不住。
     * 2g 给 3 页、3g 5 页、4g 7 页；再往前就接近「整章排队」的限流区。 */
    const netType = (navigator.connection && navigator.connection.effectiveType) || '';
    const AHEAD = /2g$/.test(netType) ? 3 : /3g$/.test(netType) ? 5 : 7;

    /* 诊断面板：把「这页为什么是黑的」变成可读的事实。
     * 地址带 ?dbg=1 或按 Ctrl+Shift+D 打开；不看的时候就只是个空闭包，不占渲染。 */
    const dbg = createReaderDebug({
      images: data.images,
      wraps: () => pageWraps,
      netType,
      ahead: AHEAD,
      chapter: `${src}/${comicId}/${chapterId}`,
    });

    /* ---- 预取闸门：串行 + 给视口让路 -------------------------------------
     *
     * 一份线上快照（h2、queue 全在 8ms 以内）把问题指得很清楚：排在前面的
     * 不是连接、不是服务端，而是 transfer —— 收 50–150KB 花了 6.7s / 11.5s /
     * 35.2s，有效吞吐低到 2–15KB/s；同一批里命中浏览器缓存的只要 2–9ms。
     *
     * 带宽固定时 h2 会把带宽均分给所有流。原来 7 张预取 + IO 提前几屏 +
     * 首屏 3 张，同时在飞 14 个流，正在看的那一张只分到 1/14：本地把带宽钉在
     * 120KB/s 复现，跳页后视口图要等 9.1 秒，跟你看到的完全一致。
     *
     * 所以预取不再「一次性排 N 张」，而是：
     *   1) 同时在飞最多 1 张 —— 算过账：带宽 B、页大小 S、翻页速度 v 时，
     *      并发 N 下预取一页要 N·S/B，追上滚动需 N ≤ B/(S·v)。实测 B≈120KB/s、
     *      S≈70KB、v≈0.8 页/s，N 最多 2，还得扣掉视口那张，所以预取只留 1 张；
     *   2) 视口里还有没就绪的图就一张都不发 —— 让它独占带宽；
     *   3) 视口图一就绪，立刻续上预取。滚动时窗口整体前移，队列跟着换。
     */
    const PREFETCH_MAX = 1;
    let wantStart = 1;
    let wantEnd = 1;
    let fetching = 0;
    const fetched = new Set(); // 已经发起过请求的页，不重复发

    /** 视口里（含跨屏那半页）还有没就绪的图吗。失败的页不算：它有自己的重试按钮。
     *  从当前页前后各两页开始看，不从第 1 页遍历——读到第 100 页时那是 100 次
     *  getBoundingClientRect，会反复强制布局。 */
    function viewportBusy() {
      const vh = window.innerHeight;
      const n = currentPage(window.scrollY + 10); // 1 起
      const from = Math.max(0, n - 3);
      const to = Math.min(pageWraps.length, n + 2);
      for (let k = from; k < to; k++) {
        const w = pageWraps[k];
        if (!w) continue;
        if (w.classList.contains('err')) continue;
        const r = w.getBoundingClientRect();
        if (r.bottom <= 0 || r.top >= vh) continue;
        const im = w.querySelector('img');
        if (im && !(im.complete && im.naturalWidth > 0)) return true;
      }
      return false;
    }

    function pumpPrefetch() {
      if (!pageWraps.length) return;
      if (viewportBusy()) return; // 视口优先，预取先歇着
      while (fetching < PREFETCH_MAX) {
        let i = -1;
        for (let k = wantStart - 1; k < wantEnd; k++) {
          if (!data.images[k] || fetched.has(k)) continue;
          // 已经正常显示出来的页别再拉一遍（切线路时队列会整体重新排，靠这句跳过已好的页）
          const w0 = pageWraps[k];
          const im0 = w0 && w0.querySelector('img');
          if (im0 && im0.complete && im0.naturalWidth > 0) { fetched.add(k); continue; }
          i = k;
          break;
        }
        if (i < 0) return;
        fetched.add(i);
        fetching++;
        dbg.note(i, 'prefetch', { via: '预取' });
        const im = new Image();
        im.decoding = 'async';
        im.fetchPriority = 'low';
        let fired = false;
        const done = () => {
          if (fired) return; // onload 之后超时还会再来一次
          fired = true;
          fetching--;
          queuePump();
        };
        const tid = setTimeout(done, 20000); // 请求挂死时别把闸门焊住
        im.onload = im.onerror = () => { clearTimeout(tid); done(); };
        im.src = imgSrc(data.images[i]);
        if (im.decode) im.decode().catch(() => {});
      }
    }

    /* 滚动时 updateSlider 每帧都会调进来，这里合到下一帧并做 100ms 节流：
     * viewportBusy 每次要量几页的 boundingRect，逐帧量没必要。 */
    let pumpAt = 0;
    function queuePump() {
      const t = performance.now();
      if (t < pumpAt) return;
      pumpAt = t + 100;
      requestAnimationFrame(pumpPrefetch);
    }

    const preloadAhead = (n) => {
      wantStart = Math.max(1, n);
      wantEnd = Math.min(data.images.length, n + AHEAD);
      queuePump();
    };
    const reader = document.getElementById('reader');
    const frag = document.createDocumentFragment();

    /* 只取「快看到了」的那几张。
     * 以前每张图都直接设 src 再加 loading=lazy —— 但元素是离屏创建的，
     * src 一设浏览器就开始取，lazy 属性管不住已经发出去的请求。
     * 实测 75 页的章节会立刻发 81 个请求（整章一次拉完）：移动网络下很慢，
     * 也容易把源站撞进限流（这正是「限流」类报错的主要来源）。
     * 现在前 3 张直接取，其余交给 IntersectionObserver，提前 2.5 屏开始取。 */
    const EAGER = 3;
    const gated = [];
    /* 图片线路（站内代理 / 直连图床，见 imgline.js）。
     *   dsrc —— 当前线路下要填进 <img src> 的真实地址，IO 到点就发这个
     *   psrc —— 服务端给的代理地址，始终留着：直连失败时用它兜底 */
    data.images.forEach((src, i) => {
      const wrap = document.createElement('div');
      wrap.className = 'pwrap';
      const im = document.createElement('img');
      im.alt = String(i + 1);
      im.dataset.i = String(i);
      im.decoding = 'async';
      im.dataset.psrc = src;
      im.dataset.dsrc = imgSrc(src);
      if (i < EAGER) {
        im.loading = 'eager';
        if (i === 0) im.fetchPriority = 'high';
        im.src = im.dataset.dsrc;
        dbg.note(i, 'src', { via: '首屏' });
      } else {
        im.loading = 'lazy';   // 留给老浏览器兜底；真正生效的是下面的 observer
        gated.push(im);
      }
      // 尺寸按原图地址存：换线路后 key 不变，比例还能复用，页面不会又跳一次
      const d = dims && (dims.get(canonical(src)) || dims.get(src));
      if (d) im.style.aspectRatio = d[0] + ' / ' + d[1];

      im.addEventListener('load', () => {
        wrap.classList.add('on'); // 没加载完的页底色略亮，加载好就归位
        dbg.note(i, 'ok', { w: im.naturalWidth, h: im.naturalHeight });
        queueLoadHint();
        queuePump(); // 视口这张到位了，预取可以续上
        if (d) return; // 比例一开始就知道 → 盒子高度没变，位置表不用作废
        const v = [im.naturalWidth, im.naturalHeight];
        const ck = canonical(src); // 两条线路共用一条尺寸记录
        if (dims) dims.set(ck, v);
        if (dimsMap) dimsMap.set(ck, v);
        idbPut(ck, v);
        onLayoutChange(); // 这张图撑开了，下面所有页的位置都变了
      });
      im.addEventListener('error', () => {
        /* 直连失败先退回站内代理再试一次：实验开关不该把阅读器拖黑。
         * 只降级这一张，线路不动——一次网络抖动不该让整章永久切回代理。 */
        if (!im.dataset.fb && im.dataset.psrc && im.getAttribute('src') !== im.dataset.psrc) {
          im.dataset.fb = '1';
          dbg.note(i, 'src', { via: '直连失败，改走代理' });
          im.src = im.dataset.psrc;
          return;
        }
        if (im.dataset.retry) {
          wrap.classList.add('err');
          dbg.note(i, 'err');
          queueLoadHint();
          queuePump(); // 这页挂了别再挡着预取
          return;
        }
        im.dataset.retry = '1';
        dbg.note(i, 'err', { first: true });
        /* 重试优先走站内代理：fb 已置位说明这张图在直连上刚失败过，回到 dsrc 只是把
         * 同一条坏链路再走一遍——12-12 直连图床整片 410 就是卡死在这一步出不来。
         * 代理有边缘缓存，服务端还会给过期签名兜底（见 imgsig.js），成功率高得多。 */
        setTimeout(() => {
          im.src = im.dataset.fb && im.dataset.psrc ? im.dataset.psrc : im.dataset.dsrc;
          dbg.note(i, 'retry');
        }, 1200);
      });
      wrap.appendChild(im);
      // 缓存里已有的图可能在监听挂上之前就 complete 了，这里补一次，免得底色一直亮着
      if (im.complete && im.naturalWidth > 0) wrap.classList.add('on');
      wrap.addEventListener('click', () => {
        if (!wrap.classList.contains('err')) return;
        wrap.classList.remove('err');
        delete im.dataset.retry;
        delete im.dataset.fb; // 手动重试：从当前线路重新走一遍（含直连→代理那次兜底）
        // 重算一次 dsrc：页面开着跨过签名失效点（北京时间早上 8 点）时，旧地址仍然会 410
        im.dataset.dsrc = imgSrc(im.dataset.psrc || im.dataset.dsrc);
        im.src = im.dataset.dsrc;
        dbg.note(i, 'src', { via: '手动重试' });
      });
      frag.appendChild(wrap);
    });
    reader.appendChild(frag);
    // 没有 IntersectionObserver 的老浏览器：退回一次性全取，功能不受影响
    let io = null;
    if (gated.length) {
      if (typeof IntersectionObserver === 'function') {
        /* IO 只负责「跳转兜底」和「即将进视口的一两页」：更远的那几页交给
         * 上面的预取闸门（它串行、可让路）。原来上下各 2.5 屏，等于自己又
         * 加了 5–7 个并发流，把视口那张的带宽摊薄了——实测同时 14 个流时
         * 视口图要 9.1 秒。现在收到一屏多一点，慢网仍多留一点余量。 */
        const ahead = /2g$/.test(netType) ? '200% 0px' : '130% 0px';
        io = new IntersectionObserver((entries) => {
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            const im = en.target;
            io.unobserve(im);
            if (!im.src) {
              /* 必须先把 lazy 改掉：留着 lazy，元素还在视口外时浏览器会把请求
               * 压到「快到了再发」，等于把 rootMargin 的提前量吃掉一半——
               * 之前「下一页还是黑的」八成就是这么来的。 */
              im.loading = 'eager';
              im.fetchPriority = 'high';
              im.src = im.dataset.dsrc;
              dbg.note(Number(im.dataset.i), 'src', { via: '进入视口前' });
            }
          }
        }, { rootMargin: ahead });
        gated.forEach((im) => io.observe(im));
      } else {
        gated.forEach((im) => { im.src = im.dataset.dsrc; });
      }
    }
    /* ---- 页码定位：一次量好每页的绝对位置，滚动时二分找 ----
       原来每次 scroll 都 querySelectorAll + 逐页 getBoundingClientRect：
       179 页的章节读到后半程，每帧要量一百多个元素，中低端手机上必掉帧。
       现在位置表只在「布局真的变了」时失效（图片撑开、换图片宽度、窗口尺寸变化）。 */
    const pageWraps = [...reader.querySelectorAll('.pwrap')];
    let pageTops = null; // null = 位置表需要重新量

    // 第一发预取排在 pageWraps 之后：闸门要靠它量「视口忙不忙」
    preloadAhead(1);

    /* ---- 切换图片线路：就地生效，不整页重载 -------------------------------
     * 整页重载会丢掉滚动位置和已经解好的图。这里只动还没看到的那些页：
     * 已显示出来的保持原样（重下等于白花流量），正在下 / 失败 / 还没开始的换新地址。
     * 预取队列整体重排（fetched 清空）——pumpPrefetch 会跳过已就绪的页，不会空拉。 */
    function switchLine(next) {
      const toDirect = next === DIRECT;
      setImgLine(next);
      pageWraps.forEach((w, i) => {
        const im = w.querySelector('img');
        if (!im || !im.dataset.psrc) return;
        const prev = im.getAttribute('src');
        im.dataset.dsrc = imgSrc(im.dataset.psrc);
        if (im.complete && im.naturalWidth > 0) return; // 已经看过的别动
        if (w.classList.contains('err') || im.dataset.retry) {
          w.classList.remove('err');
          delete im.dataset.retry;
        }
        delete im.dataset.fb; // 线路换了，兜底记录作废，重新走一遍
        if (!prev || prev === im.dataset.dsrc) return; // 还没开始取 → IO 到点会用新的 dsrc
        im.src = im.dataset.dsrc;
        dbg.note(i, 'src', { via: toDirect ? '切到直连' : '切回代理' });
      });
      fetched.clear();
      queuePump();
      toast(toDirect ? '图片线路：直连图床 · 新图直接问图床要'
        : '图片线路：站内代理 · 新图走边缘缓存');
    }

    // ?dbg=1 直接带着面板进来（必须放在 pageWraps 之后：面板要读它）
    if (/[?&]dbg=1(&|$)/.test(location.search)) dbg.open();

    function invalidateTops() {
      pageTops = null;
    }
    function measureTops() {
      pageTops = pageWraps.map((w) => w.getBoundingClientRect().top + window.scrollY);
    }
    /** 视口顶端落在第几页（1 起）。y 用小偏移 +10，跟原来的判定保持一致 */
    function currentPage(y) {
      if (!pageTops) measureTops();
      let lo = 0;
      let hi = pageTops.length - 1;
      let hit = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (pageTops[mid] <= y) { hit = mid; lo = mid + 1; } else hi = mid - 1;
      }
      return Math.max(1, hit + 1); // 一页都没到（视口在最顶上/之上）也算第 1 页
    }
    function pageInfo() {
      return [Math.max(1, currentPage(window.scrollY + 10)), pageWraps.length || 1];
    }

    /* 当前屏那一页还没就绪时，底部给一条小提示。
     * 起因：未加载的页底色就是页面底色（深色模式下近乎纯黑），跟「一张黑底的图」
     * 长得一模一样，读者只能干等，分不清是在载入还是坏了。
     * 只判断当前这一页，不遍历全部——126 页全扫一遍太贵。 */
    const rload = document.getElementById('rload');
    const rloadTxt = rload && rload.querySelector('span');
    let hintQueued = false;
    let hintTimer = 0;
    function queueLoadHint() {
      if (hintQueued) return;
      hintQueued = true;
      requestAnimationFrame(() => { hintQueued = false; updateLoadHint(); });
    }
    function updateLoadHint() {
      if (!rload) return;
      if (!rload.isConnected) { // 已经离开阅读器：别让 500ms 的刷新定时器空转
        if (hintTimer) { clearTimeout(hintTimer); hintTimer = 0; }
        return;
      }
      const [n, total] = pageInfo();
      const ready = (w) => {
        const im = w && w.querySelector('img');
        return !!(im && im.complete && im.naturalWidth > 0);
      };
      const a = pageWraps[n - 1];
      const b = pageWraps[n]; // 视口偶尔跨两页（窄窗口 / 短页），顺手看一下
      let busy = 0;
      if (a && !ready(a) && !a.classList.contains('err')) busy = n; // 真取不到图的那页有自己的提示
      else if (b) {
        const r = b.getBoundingClientRect();
        if (r.top < window.innerHeight && r.bottom > 0 && !ready(b) && !b.classList.contains('err')) busy = n + 1;
      }
      if (busy) {
        /* 带上「已经等了多久」：读者能自己分辨「刚滚到」和「卡了 8 秒」，
         * 也省得再来问一句「你等了多久才出图」。1.2s 内不加，免得每个瞬间都在跳字。 */
        const ms = dbg.waitMs(busy - 1);
        const sec = ms > 1200 ? ' · ' + (ms / 1000).toFixed(1) + 's' : '';
        rloadTxt.textContent = '载入中 ' + busy + '/' + total + sec;
        if (!hintTimer) hintTimer = setTimeout(() => { hintTimer = 0; updateLoadHint(); }, 500);
      } else if (hintTimer) {
        clearTimeout(hintTimer);
        hintTimer = 0;
      }
      rload.hidden = !busy;
    }
    queueLoadHint(); // 刚进阅读器时也要显示，等第一次滚动就太晚了
    // 图片按真实比例撑开后高度会变，位置表跟着作废
    window.addEventListener('resize', invalidateTops);

    // 尺寸表晚到时补上比例，避免图片加载前的空白高度
    dimsP.then((m) => {
      if (!m) return;
      reader.querySelectorAll('img[data-dsrc]').forEach((im) => {
        if (im.style.aspectRatio) return;
        const v = m.get(canonical(im.dataset.psrc || im.dataset.dsrc)) ||
          m.get(im.dataset.dsrc) ||
          (im.complete && im.naturalWidth ? [im.naturalWidth, im.naturalHeight] : null);
        if (v) im.style.aspectRatio = v[0] + ' / ' + v[1];
      });
      invalidateTops(); // 一次补一批比例，量一次就够
    });

    /* ---- 进度与位置 ---- */
    const bar = document.querySelector('.pgbar i');
    const ratioNow = () => {
      const max = document.documentElement.scrollHeight - window.innerHeight;
      return max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
    };

    let readMarked = false;
    function persist() {
      const r = ratioNow();
      const hs = load(LS.hist, {});
      const k = itemKey(src, comicId);
      const prev = hs[k];
      const next = {
        chapterId: chapterId,
        chapterName: chName,
        no: chMeta ? chMeta.no : noFromName(chName),
        comicTitle: comic ? comic.title : '',
        comicId: comicId,
        src: src,
        index: idx + 1,
        total: chs.length,
        ratio: r,
        ts: Date.now(),
      };
      /* 到 91% 就该记「已读」，这件事跟「这次要不要重写进度」无关：
       * 位置没变被跳过时也得记，否则同一话从 90% 再往上读，反而不会被标成读完。 */
      if (r > 0.9 && !readMarked) { readMarked = true; markRead(src, comicId, chapterId); }
      /* 同一话且位置几乎没变就不写：恢复进度后的 scrollTo、切后台、关页、翻章前的
       * 顺手一存都会走到这里，位置明明没动却把 ts 刷成现在，于是这台「停着不动」的
       * 设备在合并时压过真正在读的那一台（判定见 src/sync.js 的 shouldPersist）。 */
      if (!shouldPersist(prev, next)) return;
      hs[k] = next;
      save(LS.hist, hs);
    }

    let userMoved = false;
    const onIntent = () => { userMoved = true; };
    let resumePrefetched = false;
    const reapply = () => {
      if (userMoved || target <= 0) return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (max > 0) {
        window.scrollTo(0, Math.round(target * max));
        /* 恢复进度后，落点那一页的图一张都还没开始取：它既不在前 3 张 eager 里，
         * 也还没进 IntersectionObserver 的观察窗口（那个要等下一帧才回调）。
         * 实测有进度的章节首屏 284ms、从头看只要 139ms，差的就是这一段。
         * 这里按落点直接排一次队——占位比例和真实值差一成半，取 n-1..n+3 足够盖住。 */
        if (!resumePrefetched) {
          resumePrefetched = true;
          preloadAhead(currentPage(window.scrollY + 10));
        }
      }
    };

    /** 图片撑开导致布局变化：位置表立刻作废（保证这一帧算出的页码是对的），
     *  但「滚回阅读进度」合并到下一帧 —— 179 页的章节里图片是一张张到的，
     *  原来每张都滚一次，一帧能重算好几遍位置表（每次 179 个 getBoundingClientRect）。 */
    let layoutFrame = 0;
    function onLayoutChange() {
      invalidateTops();
      if (layoutFrame) return;
      layoutFrame = requestAnimationFrame(() => {
        layoutFrame = 0;
        reapply();
      });
    }

    let lastPersist = 0;
    // 滚动回调每帧最多跑一次：一次滚动事件里同时读 scrollHeight、改样式、算页码，
    // 不合并的话一帧能触发好几次，全是重复的强制布局。
    let scrollQueued = false;
    let stopped = false; // 离开阅读页后，排队中的 rAF 回调直接丢掉
    const paintScroll = () => {
      if (stopped) return;
      const r = ratioNow();
      bar.style.transform = 'scaleX(' + r + ')';
      updateSlider();
      updateLoadHint();
      // 读到一半就提前抓下一章的前几张图，不要等翻页时才现拉
      if (nextId && r > 0.55 && !nextImgsPrefetched) {
        nextImgsPrefetched = true;
        prefetchNext(6);
      }
      const now = Date.now();
      if (now - lastPersist > 1200) { lastPersist = now; persist(); }
    };
    const onScroll = () => {
      if (scrollQueued) return;
      scrollQueued = true;
      requestAnimationFrame(() => {
        scrollQueued = false;
        paintScroll();
      });
    };

    const go = (id) => { persist(); location.hash = '#/r/' + src + '/' + comicId + '/' + id; };

    const onKey = (e) => {
      const tag = e.target && e.target.tagName;
      if (tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA') return;
      // 弹层开着时按键归弹层：Esc 是「关掉设置」，不该顺带把整章退回目录页；
      // 方向键同理，读者在弹层里翻页会把底下的章节换掉。
      if (document.querySelector('.mask')) return;
      if (e.key === 'ArrowLeft') { if (prevId) { e.preventDefault(); go(prevId); } }
      else if (e.key === 'ArrowRight') { if (nextId) { e.preventDefault(); go(nextId); } }
      else if (e.key === 'Escape') { location.hash = '#/c/' + src + '/' + comicId; }
    };

    // 翻章入口：底部控制条 + 宽屏两侧浮动按钮，都走同一个 go()
    const bind = (id, target) => {
      const el = document.getElementById(id);
      if (el && target) el.onclick = () => go(target);
    };
    bind('bPrev', prevId); bind('bNext', nextId);
    bind('prevSide', prevId); bind('nextSide', nextId);

    /* ---- 点按画面：显示 / 隐藏顶部栏和翻章按钮 ---- */
    let uiTimer = 0;
    const showUI = () => {
      document.body.classList.remove('ui-hidden');
      clearTimeout(uiTimer);
      uiTimer = setTimeout(() => document.body.classList.add('ui-hidden'), 3600);
    };
    const hideUI = () => { clearTimeout(uiTimer); document.body.classList.add('ui-hidden'); };
    const toggleUI = () => {
      if (document.body.classList.contains('ui-hidden')) showUI();
      else hideUI();
    };
    let tapX = 0, tapY = 0, tapT = 0;
    const onTapDown = (e) => { tapX = e.clientX; tapY = e.clientY; tapT = Date.now(); };
    const onTapUp = (e) => {
      if (e.button) return;
      if (Date.now() - tapT > 420) return;
      if (Math.abs(e.clientX - tapX) + Math.abs(e.clientY - tapY) > 14) return;
      if (e.target.closest('.pwrap.err')) return;            // 这页没取到图时，点一下是重试
      if (String(window.getSelection() || '').length) return; // 正在选文字
      toggleUI();
    };
    reader.addEventListener('pointerdown', onTapDown);
    reader.addEventListener('pointerup', onTapUp);
    showUI();
    if (!load('mk.taphint', false)) {
      setTimeout(() => { toast('点按画面可显示 / 隐藏菜单'); save('mk.taphint', true); }, 900);
    }

    /* ---- 底部控制条：页码滑条 + 章节操作 ---- */
    const rbot = document.getElementById('rbot');
    const pageRange = document.getElementById('pageRange');
    const pageNum = document.getElementById('pageNum');

    function updateSlider() {
      const [n, total] = pageInfo();
      if (pageNum) pageNum.textContent = n + ' / ' + total;
      if (pageRange) pageRange.value = String(Math.round(ratioNow() * 1000));
      preloadAhead(n);
    }
    if (pageRange) {
      pageRange.oninput = () => {
        const max = document.documentElement.scrollHeight - window.innerHeight;
        window.scrollTo(0, Math.round((Number(pageRange.value) / 1000) * Math.max(0, max)));
        const [n, total] = pageInfo();
        if (pageNum) pageNum.textContent = n + ' / ' + total;
        /* 这里故意不预取：拖动时 oninput 每变一次就触发，挨个位置预取会把整章的图
         * 全排上队（正是「限流」报错的来源）。松手时 onchange → updateSlider 会按
         * 落点补一次 preloadAhead，够用。 */
      };
      pageRange.onchange = updateSlider;
    }
    // 拖滑条时别让控制条自动收起来
    if (rbot) {
      rbot.addEventListener('pointerdown', () => clearTimeout(uiTimer));
      rbot.addEventListener('pointerup', showUI);
    }

    const bHome = document.getElementById('bHome');
    if (bHome) bHome.onclick = () => { persist(); location.hash = '#/'; };

    const bChs = document.getElementById('bChs');
    if (bChs) bChs.onclick = () => {
      const m = document.createElement('div');
      m.className = 'mask';
      m.innerHTML = `<div class="sheet">
        <button class="btn close">关闭</button>
        <h3>章节 <span class="dim" style="font-weight:400">共 ${chs.length} 话</span></h3>
        <div class="chsheet">${chs.map((c) => `<button class="ch${c.id === chapterId ? ' cur' : ''}" data-cid="${esc(c.id)}">${esc(c.name)}</button>`).join('')}</div>
      </div>`;
      document.body.appendChild(m);
      // 打开时直接聚焦「当前在看的那一话」：它已经滚到视口中央，读屏也从这个位置念
      const close = openDialog(m, { initial: '.ch.cur' });
      m.addEventListener('click', (e) => { if (e.target === m) close(); });
      m.querySelector('.close').onclick = close;
      m.querySelectorAll('[data-cid]').forEach((b) => {
        b.onclick = () => { close(); persist(); location.hash = '#/r/' + src + '/' + comicId + '/' + b.dataset.cid; };
      });
      const cur = m.querySelector('.ch.cur');
      if (cur) cur.scrollIntoView({ block: 'center' });
    };

    const bFull = document.getElementById('bFull');
    const onFs = () => {
      const t = document.getElementById('bFullTxt');
      if (t) t.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
    };
    const toggleFull = async () => {
      try {
        if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
        else await document.exitFullscreen();
      } catch { toast('这个浏览器不支持全屏'); }
    };
    if (bFull) bFull.onclick = toggleFull;
    document.addEventListener('fullscreenchange', onFs);

    /* ---- 阅读设置：图片宽度 / 背景，记住选择 ---- */
    let rw = load('mk.rw', 'normal');
    let rbg = load('mk.rbg', 'dark');
    // 手机浏览器地址栏跟着阅读背景走（纸白模式下不会再顶一条深色）
    const THEME = { dark: '#070a14', black: '#000000', paper: '#ece5d8' };
    const applyTheme = () => {
      const m = document.querySelector('meta[name="theme-color"]');
      if (m) m.setAttribute('content', THEME[rbg] || '#070a14');
    };
    const applyLook = () => {
      document.body.classList.remove('rw-narrow', 'rw-normal', 'rw-wide', 'rbg-dark', 'rbg-black', 'rbg-paper');
      document.body.classList.add('rw-' + rw, 'rbg-' + rbg);
      applyTheme();
      invalidateTops(); // 图片宽度变了，每页高度跟着变，位置表作废
    };
    applyLook();

    const openSet = () => {
      const seg = (key, cur, items, label) => `<div class="seg" data-seg="${key}" role="group" aria-label="${label}">${
        items.map(([k, t]) => `<button data-k="${k}" class="${cur === k ? 'on' : ''}" aria-pressed="${cur === k}">${t}</button>`).join('')}</div>`;
      const m = document.createElement('div');
      m.className = 'mask';
      m.innerHTML = `<div class="sheet">
        <button class="btn close">关闭</button>
        <h3>阅读设置</h3>
        <div class="setrow"><span>图片线路</span>${seg('line', imgLine(),
          [[PROXY, '站内代理'], [DIRECT, '直连图床']], '图片线路')}</div>
        <div class="setnote">实验项。直连少一跳、直奔图床，但没有边缘缓存，速度看你和图床之间的线路；
          哪张直连取不到会自动退回代理，不用手动切。</div>
        <div class="setrow"><span>图片宽度</span>${seg('rw', rw,
          [['narrow', '窄'], ['normal', '标准'], ['wide', '宽']], '图片宽度')}</div>
        <div class="setrow"><span>阅读背景</span>${seg('bg', rbg,
          [['dark', '深蓝'], ['black', '纯黑'], ['paper', '米白']], '阅读背景')}</div>
      </div>`;
      document.body.appendChild(m);
      const close = openDialog(m, { label: '阅读设置' });
      m.addEventListener('click', (e) => { if (e.target === m) close(); });
      m.querySelector('.close').onclick = close;
      m.querySelectorAll('[data-seg="line"] button').forEach((b) => {
        b.onclick = () => {
          setPressed(m.querySelectorAll('[data-seg="line"] button'), b);
          switchLine(b.dataset.k);
        };
      });
      m.querySelectorAll('[data-seg="rw"] button').forEach((b) => {
        b.onclick = () => {
          rw = b.dataset.k; save('mk.rw', rw);
          setPressed(m.querySelectorAll('[data-seg="rw"] button'), b);
          applyLook(); updateSlider();
        };
      });
      m.querySelectorAll('[data-seg="bg"] button').forEach((b) => {
        b.onclick = () => {
          rbg = b.dataset.k; save('mk.rbg', rbg);
          setPressed(m.querySelectorAll('[data-seg="bg"] button'), b);
          applyLook();
        };
      });
    };
    const rSet = document.getElementById('rSet');
    if (rSet) rSet.onclick = openSet;

    /* ---- 顶栏收藏（替换原 #rFullTop；全屏仍由底部 #bFull 提供） ---- */
    const rFav = document.getElementById('rFav');
    if (rFav) {
      const TIP_ON = '点击取消收藏', TIP_OFF = '收藏到书架';
      const favKey = itemKey(src, comicId);
      // 传列表进来：find 与 filter 必须作用于同一个数组引用。
      // shelf() 每次 JSON.parse 都是全新对象，另调一次再比 !== 会恒为 true，删不掉书。
      const findIn = (list) => list.find((x) => (x.src || 'msd') === src &&
        (String(x.id) === String(comicId) || (comic ? sameBook(x, comic) : false)));
      const setFav = (on) => {
        rFav.classList.toggle('on', on);
        const tip = on ? TIP_ON : TIP_OFF;
        rFav.title = tip; rFav.setAttribute('aria-label', tip);
      };
      // comic 可能为 null（目录接口失败）：按 已有书架条目 → mk.hist.comicTitle → comicId 兜底
      const favPayload = () => {
        const old = shelf().find((x) => (x.src || 'msd') === src && String(x.id) === String(comicId));
        const h = load(LS.hist, {})[favKey] || {};
        return {
          comicId: comicId,          // putOnShelf 只认 comicId，绝不能传 normalize 的 id
          title:  (comic && comic.title)  || (old && old.title)  || h.comicTitle || String(comicId),
          author: (comic && comic.author) || (old && old.author) || '',
          cover:  (comic && comic.cover)  || (old && old.cover)  || '',
          total:  (comic && comic.total)  || (old && old.total)  || 0,
          series: (comic && comic.series) || (old && old.series) || '',
          readable: comic ? comic.readable !== false : (old ? old.readable !== false : true),
        };
      };
      setFav(!!findIn(shelf()));                 // 初始状态
      rFav.onclick = () => {
        const list = shelf();                   // 一次取列表，下面 find + filter 共用它
        const mine = findIn(list);
        if (mine) {
          save(LS.comics, list.filter((x) => x !== mine));  // 只移出书架，进度/已读/角标全不动
          markGone(itemKey(mine.src || 'msd', mine.id));    // 记墓碑，免得被另一台设备的旧书架复活
          setFav(false);
          toast('已取消收藏（阅读进度保留）');
        } else {
          putOnShelf(favPayload(), src);
          setFav(true);
          toast('已收藏，进书架会自动检查新话');
        }
      };
    }
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('keydown', onKey);
    window.addEventListener('wheel', onIntent, { passive: true });
    window.addEventListener('touchstart', onIntent, { passive: true });

    const onVis = () => { if (document.visibilityState === 'hidden') persist(); };
    const onUnload = () => persist();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('beforeunload', onUnload);

    if (target > 0) {
      requestAnimationFrame(() => { bar.style.transform = 'scaleX(' + target + ')'; reapply(); });
      [160, 420, 900, 1600, 2600, 4000].forEach((t) => setTimeout(reapply, t));
    }

    runtime.cleanup = () => {
      stopped = true;
      dbg.close(); // 面板挂在 body 上，翻章不清掉会叠出第二个
      persist();
      prefetchTimers.forEach(clearTimeout);
      if (io) io.disconnect();
      clearTimeout(uiTimer);
      if (layoutFrame) cancelAnimationFrame(layoutFrame);
      document.body.classList.remove('ui-hidden', 'rw-narrow', 'rw-normal', 'rw-wide',
        'rbg-dark', 'rbg-black', 'rbg-paper');
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      if (themeMeta) themeMeta.setAttribute('content', '#070a14'); // 离开阅读页恢复书架配色
      reader.removeEventListener('pointerdown', onTapDown);
      reader.removeEventListener('pointerup', onTapUp);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', invalidateTops);
      window.removeEventListener('wheel', onIntent);
      window.removeEventListener('touchstart', onIntent);
      document.removeEventListener('visibilitychange', onVis);
      document.removeEventListener('fullscreenchange', onFs);
      window.removeEventListener('beforeunload', onUnload);
    };
  }

export { chapterUrl, fetchChapter, cacheChapter, prefetchChapter, viewReader };
