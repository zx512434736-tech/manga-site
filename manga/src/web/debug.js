/* 阅读器诊断面板。
 *
 * 由来：读者滚到某页看到一块黑，能说的只有「它黑了」。到底是还没轮到、请求发出去
 * 没回、图床 403、还是 Workers 那边 15s 超时——前端只知道 <img> 报了 error，
 * 连状态码都拿不到。这个面板把能拿到的事实摊开，不用猜：
 *
 *   1. 每页状态（未排队 / 请求中 / 就绪 / 失败）与「已经等了多久」
 *   2. 浏览器的 Resource Timing：真正下载用了多久、传了多少字节、是否命中缓存
 *   3. 「探测」按钮：直接问 Worker 上游是什么答复（/api/imgprobe，只发 HEAD，不重下图）
 *   4. 「复制诊断」：一段 JSON，贴给维护者就能定位
 *
 * 打开方式：地址带 ?dbg=1，或 Ctrl+Shift+D。手机上改一下 URL 也就打开了。
 */

import { upstreamOf, imgLine, DIRECT } from './imgline.js';

const KEEP_EVENTS = 40;
const SLOW_SEC = 1.5;      // 超过这么久还没就绪就列进「卡住」
const REDRAW_MS = 500;

export function createReaderDebug({ images, wraps, netType, ahead, chapter }) {
  const t0 = performance.now();
  const events = [];
  const st = new Map();      // 页码索引 -> { firstSrcAt, tries, kind, errAt }
  const probes = new Map();  // 页码索引 -> 探测结果
  let panel = null;
  let redrawTimer = 0;

  const now = () => performance.now() - t0;
  const slot = (i) => {
    let s = st.get(i);
    if (!s) st.set(i, (s = { firstSrcAt: 0, tries: 0, kind: '', errAt: 0 }));
    return s;
  };

  /** 记一条事件。kind: src / retry / click / prefetch / ok / err */
  function note(i, kind, extra) {
    // 预取会一口气刷 7 条，把真正有用的（谁在什么时候才开始取）挤没了，不进事件流
    if (kind !== 'prefetch') {
      events.push({ at: Math.round(now()), i, kind, ...(extra || {}) });
      if (events.length > KEEP_EVENTS) events.shift();
    }
    const s = slot(i);
    if (kind === 'src' || kind === 'retry' || kind === 'click' || kind === 'prefetch') {
      s.tries += 1;
      s.kind = (extra && extra.via) || kind;
      if (!s.firstSrcAt) s.firstSrcAt = performance.now();
      // 真正填进 DOM 的 <img> 的时刻（预取不算）：算「填 src→出图」要从这里起
      if (kind === 'src' || kind === 'retry') s.domAt = performance.now();
    } else if (kind === 'err') {
      s.errAt = performance.now();
    } else if (kind === 'ok') {
      // 出图时刻：跨域图床拿不到 Resource Timing 分段时，用它算 src→出图的真实耗时
      s.okAt = performance.now();
    }
    if (panel) queueRedraw();
  }

  /** 这一页从第一次开始取到现在过了多久（毫秒）；没开始取过返回 0 */
  function waitMs(i) {
    const s = st.get(i);
    if (!s || !s.firstSrcAt) return 0;
    return performance.now() - s.firstSrcAt;
  }

  function imgAt(i) {
    const w = wraps()[i];
    return w ? w.querySelector('img') : null;
  }

  /** 这一页从填 src 到真正出图用了多久（毫秒）；没出图返回 0。
   *  同源 /img 有完整分段耗时，跨域直连只能靠它兜底。 */
  function loadMs(i) {
    const s = st.get(i);
    if (!s) return 0;
    const from = s.domAt || s.firstSrcAt; // 预取可能早于进 DOM，那段时间不算读者等待
    if (!from || !s.okAt) return 0;
    return Math.max(0, Math.round(s.okAt - from));
  }

  /** 跨域且图床没给 Timing-Allow-Origin 时，浏览器只留下一个总时长，
   *  排队/首字节/传输/字节数全被置 0。这种条目不能当分段耗时用——否则会报出
   *  「排队 0ms · 传输 0ms」或者把所有 0 平均成「中位 0ms」的假结论。 */
  const opaqueTiming = (t) =>
    !!t && !t.cached && t.size === 0 && t.body === 0 &&
    t.queue === 0 && t.ttfb === 0 && t.transfer === 0;

  /** 一页的判定 + 依据 */
  function stateOf(i) {
    const w = wraps()[i];
    const im = imgAt(i);
    if (!w || !im) return { code: 'none', text: '未建' };
    if (im.complete && im.naturalWidth > 0) {
      return { code: 'ok', text: '就绪', w: im.naturalWidth, h: im.naturalHeight };
    }
    if (w.classList.contains('err')) return { code: 'err', text: '失败' };
    // 第一次失败后还有 1.2 秒的自动重试窗口：这段时间既不是「在下载」也不是「失败」，
    // 单列一种，否则读者看到的是「请求中」，而实际已经 404 了
    const s0 = st.get(i);
    if (s0 && s0.errAt) return { code: 'retry', text: '失败，重试中' };
    const src = im.getAttribute('src');
    if (!src) {
      // 没设 src：可能是留着等 IO，也可能是预取（不进 DOM）
      return { code: 'idle', text: st.has(i) && st.get(i).tries ? '预取中' : '未排队' };
    }
    const ms = waitMs(i);
    return { code: 'wait', text: '请求中', ms };
  }

  /* 浏览器自己记的这条资源。光看 duration 分不清「排队等连接」「链路慢」「带宽不够」，
   * 所以把时间轴拆开：
   *   queue    = requestStart - startTime   在连接池里等着
   *   ttfb     = responseStart - requestStart  发出到收到首字节（链路 + 服务端）
   *   transfer = responseEnd - responseStart   首字节到收完（带宽）
   * 再带上 nextHopProtocol：h1 同域最多 6 个并发，h2/h3 才谈得上并发。 */
  function timingOf(src) {
    if (!src || !performance.getEntriesByName) return null;
    const list = performance.getEntriesByName(src);
    const e = list[list.length - 1];
    if (!e) return null;
    const sub = (a, b) => (a && b ? Math.max(0, Math.round(a - b)) : 0);
    return {
      ms: Math.round(e.duration),
      size: e.transferSize,
      body: e.encodedBodySize,
      // transferSize 为 0 但有 body → 走的内存/磁盘缓存，没走网络
      cached: e.transferSize === 0 && e.encodedBodySize > 0,
      status: e.responseStatus,
      queue: sub(e.requestStart, e.startTime),
      ttfb: sub(e.responseStart, e.requestStart),
      transfer: sub(e.responseEnd, e.responseStart),
      proto: e.nextHopProtocol || '',
      // workerStart > 0 且早于 startTime 说明 Service Worker 插了一手
      worker: Math.round(e.workerStart || 0),
    };
  }

  function fmt(ms) {
    if (ms === undefined || ms === null) return '-';
    return ms >= 1000 ? (ms / 1000).toFixed(1) + 's' : ms + 'ms';
  }

  /** 走的哪条图片线路。A/B 时两份诊断最容易混淆的就是这个：数字看着差不多，
   *  一份是 Worker 代理、一份是直连图床，结论会完全反过来。 */
  const lineText = () => (imgLine() === DIRECT ? '直连' : '代理');

  /** 一句话结论。读者不该对着一堆数字自己推——说不出「慢在哪」就等于没测。 */
  function verdict() {
    const ts = [];     // 同源 /img 才有分段耗时
    const est = [];    // 跨域直连只有 src→出图的实测耗时
    let inflight = 0;
    for (let i = 0; i < wraps().length; i++) {
      const im = imgAt(i);
      if (!im) continue;
      if (im.getAttribute('src') && !(im.complete && im.naturalWidth > 0)) inflight++;
      const t = timingOf(im.src);
      if (!t || t.cached) continue;
      if (opaqueTiming(t)) {
        const ms = loadMs(i);
        if (ms > 0) est.push(ms);
        continue;
      }
      ts.push(t);
    }
    if (!ts.length && !est.length) return '还没有完成的网络请求（全是缓存或还没开始）';
    const medOf = (arr) => {
      const v = arr.slice().sort((a, b) => a - b);
      return v[Math.floor(v.length / 2)] || 0;
    };
    /* 直连图床跨域又不带 Timing-Allow-Origin，分段耗时全为 0——照直算会得出
     * 「直连 0ms」的假结论。这种情况只报 src→出图的实测中位，并明确标「估算」。 */
    if (!ts.length) {
      const m = medOf(est);
      return '跨域图床无分段耗时 · 估算 ' + est.length + ' 张 · src→出图中位 ' + fmt(m) +
        (m > 2000 ? '（偏慢）' : '');
    }
    const med = (k) => medOf(ts.map((t) => t[k] || 0));
    const q = med('queue');
    const ttfb = med('ttfb');
    const tr = med('transfer');
    const bytes = med('size') || med('body');
    const protos = [...new Set(ts.map((t) => t.proto).filter(Boolean))];
    const out = [];
    if (q > 500) out.push('排队 ' + fmt(q) + '（同时在飞 ' + inflight + ' 张）');
    if (ttfb > 1500) out.push('首字节 ' + fmt(ttfb));
    if (tr > 2000) {
      const sp = tr > 0 ? Math.round(bytes / (tr / 1000) / 1024) : 0;
      out.push('传输 ' + fmt(tr) + ' / ' + kb(bytes) + (sp ? ' ≈ ' + sp + 'K/s' : ''));
    }
    if (protos.some((p) => p.indexOf('http/1') === 0)) out.push('走 HTTP/1.1（同域最多 6 并发）');
    if (!out.length) {
      return '各段都正常 · 样本 ' + ts.length + ' 张 · 中位 ' + fmt(med('ms')) +
        (est.length ? ' · 另 ' + est.length + ' 张跨域估算' : '');
    }
    return '慢在 → ' + out.join(' · ');
  }

  function kb(n) {
    if (!n && n !== 0) return '-';
    return n >= 1024 ? (n / 1024).toFixed(1) + 'K' : n + 'B';
  }

  /** 当前视口顶部那一页的索引（0 起）。拿不到就退回 0 */
  function here() {
    const ws = wraps();
    const y = window.scrollY + 10;
    for (let i = 0; i < ws.length; i++) {
      const r = ws[i].getBoundingClientRect();
      if (r.bottom + window.scrollY > y) return i;
    }
    return Math.max(0, ws.length - 1);
  }

  /* ---------------- 面板 ---------------- */

  function rows() {
    const cur = here();
    const out = [];
    for (let i = 0; i < wraps().length; i++) {
      const s = stateOf(i);
      const ms = s.ms || (s.code === 'ok' ? 0 : waitMs(i));
      /* 只有三种进列表：失败、视口附近且慢、就是当前页本身。
       * 「后台预取中」不进——那是正常状态，列出来只会把真正的问题挤下去。 */
      const near = i >= cur - 1 && i <= cur + 3;
      const bad = s.code === 'err' || s.code === 'retry' || (near && s.code === 'wait' && ms > SLOW_SEC * 1000);
      if (!bad && i !== cur) continue;
      if (out.length >= 12) break;
      const rt = timingOf(imgAt(i) && imgAt(i).src);
      out.push({ i, s, ms, rt, cur: i === cur });
    }
    return out;
  }

  function counts() {
    let ok = 0, wait = 0, err = 0;
    for (let i = 0; i < wraps().length; i++) {
      const s = stateOf(i);
      if (s.code === 'ok') ok++;
      else if (s.code === 'err' || s.code === 'retry') err++; // 重试中也是失败，别在汇总里算成「在等」
      else if (s.code === 'wait') wait++;
    }
    return { ok, wait, err, total: wraps().length };
  }

  function rowHtml(r) {
    const { i, s, ms, rt, cur } = r;
    const n = i + 1;
    const sec = (ms / 1000).toFixed(1);
    const waiting = s.code === 'wait' || s.code === 'idle';
    let tail;
    const httpTxt = rt && rt.status && rt.status !== 200 ? '（HTTP ' + rt.status + '）' : '';
    if (s.code === 'err') {
      tail = '两次都失败' + httpTxt + ' · 点这一页可以手动重试';
    } else if (s.code === 'retry') {
      tail = '取图失败' + httpTxt + ' · 1.2 秒后自动重试一次';
    } else if (rt && opaqueTiming(rt)) {
      tail = '加载 ' + fmt(loadMs(i)) + '（跨域无分段耗时，按 src→出图估算）';
    } else if (rt) {
      tail = rt.cached
        ? '命中本地缓存 · ' + kb(rt.body)
        : '排队 ' + fmt(rt.queue) + ' · 首字节 ' + fmt(rt.ttfb) + ' · 传输 ' + fmt(rt.transfer) +
          ' · ' + (rt.proto || '?') + ' · ' + kb(rt.size) +
          (rt.status && rt.status !== 200 ? ' · HTTP ' + rt.status : '');
    } else if (s.code === 'wait') {
      tail = '还在下载，已等 ' + sec + 's';
    } else if (s.code === 'idle' && st.has(i) && st.get(i).tries) {
      // 后台预取用的是 new Image()，不进 DOM，所以 DOM 里这张还没 src——是正常的
      tail = '后台预取中（还没轮到进 DOM）';
    } else {
      tail = '还没轮到';
    }

    const pr = probes.get(i);
    const probeText = !pr
      ? ''
      : pr.error
        ? '上游：' + pr.error + (pr.ms ? ' · ' + pr.ms + 'ms' : '')
        : '上游 ' + pr.status + (pr.type ? ' ' + pr.type.split('/')[1].split(';')[0] : '') +
          ' · ' + pr.ms + 'ms' + (pr.edge && pr.edge.cached ? ' · 边缘已缓存' : ' · 边缘未缓存') +
          (pr.hotlink ? ' · 是防盗链占位图！' : '');
    const btn = pr ? '' : '<button class="mkdbg-p" data-i="' + i + '">探测上游</button>';

    return '<div class="mkdbg-r' + (cur ? ' cur' : '') + (s.code === 'err' ? ' bad' : '') + '">' +
      '<div class="l1"><span class="n">#' + n + (cur ? ' ●' : '') + '</span>' +
      '<span class="t">' + s.text + (waiting ? ' ' + sec + 's' : '') + '</span>' + btn + '</div>' +
      '<div class="l2">' + (probeText ? probeText + ' · ' : '') + tail + '</div>' +
      '</div>';
  }

  function render() {
    // 诊断面板自己出错绝不能连累阅读器：出错就把异常写在面板里，正文照常读
    try {
      renderInner();
    } catch (e) {
      panel.innerHTML = '<div class="mkdbg-h"><b>阅读器诊断</b><button class="mkdbg-x">✕</button></div>' +
        '<div class="mkdbg-b"><div class="mkdbg-empty">面板自身出错：' +
        String((e && e.message) || e) + '</div></div>';
    }
  }

  function renderInner() {
    const c = counts();
    const cur = here() + 1;
    const net = netType || '未知';
    const parts = rows().map(rowHtml).join('');
    panel.innerHTML =
      '<div class="mkdbg-h"><b>阅读器诊断</b>' +
      '<span class="mkdbg-s">' + net + ' · ' + lineText() + ' · 提前 ' + ahead + ' 页 · ' +
      cur + '/' + c.total + '</span>' +
      '<button class="mkdbg-x" title="关闭">✕</button></div>' +
      '<div class="mkdbg-sum">就绪 ' + c.ok + ' · 请求中 ' + c.wait + ' · 失败 ' + c.err +
      ' · 未排队 ' + (c.total - c.ok - c.wait - c.err) + '</div>' +
      '<div class="mkdbg-verdict">' + verdict() + '</div>' +
      '<div class="mkdbg-b">' +
      (parts || '<div class="mkdbg-empty">视口附近没有卡住的页</div>') +
      '<div class="mkdbg-evt">' + evtHtml() + '</div>' +
      '</div>' +
      '<div class="mkdbg-f"><button class="mkdbg-c">复制诊断</button>' +
      '<button class="mkdbg-c" data-act="probe-cur">探测当前页</button>' +
      '<span class="mkdbg-msg"></span></div>';
  }

  function evtHtml() {
    const list = events.slice(-12).reverse();
    if (!list.length) return '';
    return list.map((e) =>
      '<span class="at">' + (e.at / 1000).toFixed(1) + 's</span> #' + (e.i + 1) + ' ' + e.kind +
      (e.via ? '(' + e.via + ')' : '')
    ).join('<br>');
  }

  function queueRedraw() {
    if (redrawTimer) return;
    redrawTimer = setTimeout(() => { redrawTimer = 0; if (panel) render(); }, REDRAW_MS);
  }

  async function probe(i) {
    const im0 = imgAt(i);
    const src = (im0 && im0.src) || (im0 && im0.dataset.dsrc);
    const up = upstreamOf(src);
    if (!up) { probes.set(i, { error: '取不到上游地址' }); queueRedraw(); return; }
    probes.set(i, { error: '探测中…' });
    queueRedraw();
    try {
      const r = await fetch('/api/imgprobe?u=' + encodeURIComponent(up), { cache: 'no-store' });
      const d = await r.json();
      probes.set(i, r.ok ? d : { error: (d && d.error) || 'HTTP ' + r.status });
    } catch (e) {
      probes.set(i, { error: String((e && e.message) || e) });
    }
    queueRedraw();
  }

  /** 一段能直接贴进对话的 JSON */
  function snapshot() {
    const cur = here();
    const imgs = [];
    for (let i = 0; i < wraps().length; i++) {
      const s = stateOf(i);
      // 只带「有信息量」的：当前页附近 8 页 + 所有异常页
      const near = i >= cur - 4 && i <= cur + 8;
      if (!near && s.code === 'ok' && !st.has(i)) continue;
      const src = imgAt(i) && imgAt(i).src;
      imgs.push({
        n: i + 1,
        state: s.text,
        waitedMs: Math.round(waitMs(i)),
        // src→出图的实测耗时：跨域直连时 timing 全是 0，这一项才是真数据
        loadMs: loadMs(i),
        tries: (st.get(i) || {}).tries || 0,
        via: (st.get(i) || {}).kind || null,
        timing: timingOf(src),
        probe: probes.get(i) || null,
        upstream: upstreamOf(src || (imgAt(i) && imgAt(i).dataset.dsrc)),
      });
    }
    return {
      at: new Date().toISOString(),
      chapter: chapter || location.hash,
      page: cur + 1,
      total: wraps().length,
      net: netType || null,
      line: imgLine(),
      ahead,
      viewport: { w: innerWidth, h: innerHeight, dpr: devicePixelRatio },
      images: imgs,
      events: events.slice(-30),
    };
  }

  async function copy() {
    const text = JSON.stringify(snapshot(), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      flash('已复制到剪贴板');
    } catch {
      // 非安全上下文/被拒：退回到选中文本，用户自己复制
      flash('复制被拒，诊断已打印到控制台');
      console.log(text);
    }
  }

  function flash(msg) {
    const el = panel && panel.querySelector('.mkdbg-msg');
    if (!el) return;
    el.textContent = msg;
    setTimeout(() => { if (el.textContent === msg) el.textContent = ''; }, 2500);
  }

  function open() {
    if (panel) return;
    panel = document.createElement('div');
    panel.className = 'mkdbg';
    panel.addEventListener('click', (e) => {
      const t = e.target;
      if (t.classList.contains('mkdbg-x')) { close(); return; }
      if (t.classList.contains('mkdbg-p')) { probe(Number(t.dataset.i)); return; }
      if (t.classList.contains('mkdbg-c')) {
        if (t.dataset.act === 'probe-cur') probe(here());
        else copy();
      }
    });
    document.body.appendChild(panel);
    render();
  }

  function close() {
    if (redrawTimer) { clearTimeout(redrawTimer); redrawTimer = 0; }
    if (panel) { panel.remove(); panel = null; }
  }

  function toggle() {
    if (panel) close(); else open();
  }

  // Ctrl+Shift+D 随时切换（手机上用 ?dbg=1）
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
      e.preventDefault();
      toggle();
    }
  });

  return { note, waitMs, stateOf, open, close, toggle, isOpen: () => !!panel, snapshot };
}
