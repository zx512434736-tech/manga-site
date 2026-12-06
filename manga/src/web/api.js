/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


import { APP, APP_EPOCH, epochReady, SOURCES } from './env.js';
import { esc, sortChapters } from './text.js';

  const comicCache = new Map();
  /* 内存缓存的写入时间。以前是永久有效：改完解析规则后，只要这个标签页没整页刷新，
   * 同一本书永远返回第一次的旧目录（男子汉少了一整季就是这么来的）。 */
  const comicStamp = new Map();
  const COMIC_MEM_TTL = 5 * 60 * 1000;

  const rememberComic = (ck, data) => {
    comicCache.set(ck, data);
    comicStamp.set(ck, Date.now());
  };
  // 刚核对出有新话的书：下次打开目录要绕过边缘缓存，否则角标显示 +2、目录还是 10 分钟前的旧话数
  const staleComic = new Set();

  async function api(path) {
    await epochReady; // 版本变了就先清完旧缓存，别让这次请求又吃到上一版目录
    const res = await fetch(path, { headers: { accept: 'application/json' } });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(data.hint || data.detail || data.error || ('HTTP ' + res.status));
      err.code = data.error; err.status = res.status;
      throw err;
    }
    return data;
  }

  async function apiPost(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(data.hint || data.detail || data.error || ('HTTP ' + res.status));
      err.code = data.error; err.status = res.status;
      throw err;
    }
    return data;
  }

  /** fresh=true 会连服务端那层 10 分钟边缘缓存一起跳过（?fresh=1），
   *  用于「刚查到有新话」这种必须看到最新目录的场景。平时别带，否则每次进目录都要等源站。 */
  async function getComic(id, src, fresh) {
    const ck = src + ':' + id;
    if (!fresh && comicCache.has(ck) && Date.now() - (comicStamp.get(ck) || 0) < COMIC_MEM_TTL) {
      return comicCache.get(ck);
    }
    await epochReady;
    const url = '/api/comic?id=' + encodeURIComponent(id) + '&src=' + src + (fresh ? '&fresh=1' : '');
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(data.hint || data.detail || data.error || ('HTTP ' + res.status));
      err.code = data.error; err.status = res.status;
      throw err;
    }
    /* 缓存里这份是上一版解析出来的（响应带解析指纹）：绕过 SW 和边缘缓存重取一次。
     * 只在「刚部署完、SW 还没换」这一小段时间会命中，平时一次都不用。 */
    if (!fresh && data.v && data.v !== APP_EPOCH) return getComic(id, src, true);
    rememberComic(ck, data);
    /* Service Worker 命中过期缓存时会打 x-sw: stale，并只在后台刷新——
     * 于是「这次」看到的还是旧目录。改过解析规则的那阵子会被放大成「一直少一整季」，
     * 所以这里补一次回源（fresh=1 连边缘缓存一起跳过），拿到就替换掉旧结果。 */
    if (!fresh && res.headers.get('x-sw') === 'stale') {
      const retry = await fetch(url + '&fresh=1', { headers: { accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (retry && retry.ok) {
        rememberComic(ck, retry);
        return retry;
      }
    }
    return data;
  }

  /** 章节接口地址。放在这里而不是 reader.js：目录页也要用同一个地址去预取，
   *  两边拼串不一致的话 SW 缓存键对不上，预取就白做了。 */
  function chapterUrl(src, comicId, chapterId, alt) {
    let u = '/api/chapter?id=' + encodeURIComponent(chapterId) + '&src=' + src +
      '&comic=' + encodeURIComponent(comicId);
    // 同章号有重复上传时把备选副本一起带上（目录合并时记在 alt 里）。
    if (alt && alt.length) u += '&alt=' + encodeURIComponent(alt.join(','));
    return u;
  }

  /** 把几张图拉进浏览器缓存（/img 带 immutable 长缓存，进阅读器时 <img src> 直接命中），
   *  顺手解码，省掉滚到那一页时的主线程解码卡顿。清单本身进的是 SW 缓存。
   *  ratio 是阅读进度：没有进度就取开头两页（手机首屏大约露一页半）；
   *  有进度就按比例估落点页，取它前后各一张——占位比例本身有一成半误差，留点余量。 */
  function warmChapter(images, ratio) {
    const list = images || [];
    if (!list.length) return;
    let pick;
    if (!(ratio > 0.05)) {
      pick = list.slice(0, 2);
    } else {
      const at = Math.min(list.length - 1, Math.max(0, Math.round((list.length - 1) * ratio)));
      pick = list.slice(Math.max(0, at - 1), at + 2);
    }
    pick.forEach((s) => {
      if (!s) return;
      const im = new Image();
      im.decoding = 'async';
      im.src = s;
      if (im.decode) im.decode().catch(() => {});
    });
  }

  const normalize = (c) => {
    const s = c.src || 'msd'; // 'msd' 只是老条目的历史标记，已下线的源查不到 label，由调用方显示兜底
    const def = SOURCES[s] || {};
    return {
      id: c.comicId || c.id,
      src: s,
      label: c.label || def.label || s,
      readable: c.readable !== false,
      origin: c.origin || def.origin || '',
      title: c.title || '',
      author: c.author || '',
      cover: c.cover || '',
      latest: c.latest || '',
      series: c.series || '',
      total: c.total || (c.chapters ? c.chapters.length : 0),
      // 源站列表顺序不可信，统一按话号排；下游「最新一话」「倒序目录」都依赖它
      chapters: sortChapters(c.chapters || []),
    };
  };

  // 源站出问题时后端会回这几个码，这里翻译成「是怎么回事、该怎么办」
  const ERR_TIP = {
    source_blocked: '这个源对本站的出口做了限制，短期内只能换源或等它放松。',
    source_throttled: '纯限流，过几分钟刷新一下就好。',
    source_timeout: '源站响应太慢（超过 12 秒没回话），过会儿再试或换个源。',
    source_down: '源站自己的问题，等它恢复。',
    source_unreachable: '连不上，可能是源站宕机了。',
    source_changed: '源站改版了，需要更新解析规则——跟我说一声，我去改。',
    source_failed: '源站返回了预期外的状态码，多半是它在拦本站或临时故障，换源或稍后再试。',
    dead_link: '这一部在源站已经没了（下架或换了地址）。',
    bad_src: '这个源不存在——多半是地址里的 src 参数写错了。',
    no_images: '这一话的图片清单是空的，源站数据问题。',
  };
  const errTip = (code) => ERR_TIP[code] || '等会儿重试，或换一个源。';

  const OP_CN = { comic: '目录', chapter: '阅读', search: '搜索', recent: '更新榜' };
  const FAIL_CN = {
    source_blocked: '被源站拦了',
    source_throttled: '被限流',
    source_timeout: '响应超时',
    source_down: '源站出故障',
    source_unreachable: '连不上',
    source_changed: '页面结构变了',
    source_failed: '上游异常',
    recent_empty: '暂时取不到',
    recent_failed: '暂时取不到',
  };

  /** 书架顶部的源状态条：只在真有故障时出现，异步查、不阻塞渲染 */
  async function loadSourceWarn() {
    let data;
    try { data = await api('/api/sources'); } catch { return; }
    const box = document.getElementById('srcwarn');
    if (!box) return; // 等接口这段时间已经切到别的页面了
    const lines = [];
    for (const s of data.sources || []) {
      const bad = Object.entries(s.ops || {}).filter(([, st]) => /^source_/.test(String(st)));
      if (!bad.length) continue;
      const parts = bad.map(([op, st]) => OP_CN[op] + FAIL_CN[st]);
      lines.push(`${s.label}：${parts.join('、')}`);
    }
    if (!lines.length) { box.hidden = true; return; }
    box.hidden = false;
    box.className = 'srcwarn';
    box.innerHTML =
      lines.map((t) => `<div>${esc(t)}</div>`).join('') +
      '<span class="dim">这是最近一次请求的结果，源站恢复后会自动消失。</span>';
  }

export { comicCache, comicStamp, COMIC_MEM_TTL, rememberComic, staleComic, api, apiPost, getComic, normalize, chapterUrl, warmChapter, ERR_TIP, errTip, OP_CN, FAIL_CN, loadSourceWarn };
