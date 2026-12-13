/**
 * 源站准入探测（/api/srcprobe）—— 从 Cloudflare 边缘实地打一个候选源
 *
 * 为什么需要它：`tools/probe-source.mjs` 走的是**本机出口**，而本机出口既被污染又常被限，
 * 「本机连不上」不能证明源站死了（12-06 漫士多/异次元那次是两边都连不上才算死）。
 * 这个端点跑在边缘，回答的是另一半问题：CF 出口能不能打开它、目录在不在 HTML 里、
 * 图链是不是明文、图床要不要 Referer/UA。
 *
 * 只读：只发 GET，不写 KV、不改缓存。走鉴权（和别的 /api 一样要令牌），
 * 所以不会变成公开的 SSRF 跳板；目标仍是任意 URL，因为它就是给「下次接新源」用的。
 *
 * 用法：
 *   /api/srcprobe?u=https://站点/book/123/
 *   /api/srcprobe?u=<详情页>&c=<章节页>   // 目录页里没链出章节地址时手动指定
 *
 * 章节判定（verdict.reason）分三种，后两种必须分清：
 *   ok                    找到章节链接（<li data-chapter> / href=…/chapter/… / <option value> 任一命中）
 *   unrecognized-structure 页面里明明有话号，但没有一处匹配已知形态 —— 是探测器不认识，
 *                         补一条选择器就能救，不是源站的问题
 *   no-chapter-content     真的没有话号 —— 才可能是 JS 渲染 / 已下架 / 单话作品
 *   把前者当后者，会把可用源判死（狗漫画 2397 话就是这么被误判成「目录由 JS 渲染」的）。
 */

import { UA, MOBILE_UA } from './ua.js';
import { fetchT, json } from './http.js';

const PROBE_TIMEOUT = 15000;

/* 只解码前 400KB：正则只需要这么多，响应也不用回传全文。
 * 但这个上限必须让人看得见——换成更大的页面，目录就可能落在截断之后。
 * 下方的 verdict 会把「被截断」如实报出来，别让它变成静默的假阴性。 */
const SCAN_BYTES = 400 * 1024;

const errText = (e) => (e && e.timeout ? 'timeout' : String((e && e.message) || e));

/* 403 到底是谁给的：CF 的 WAF 拦截页会在 cf-mitigated 上标 challenge，
 * 「Sorry, you have been blocked」是自定义规则，两个数字看着一样、处理方式完全不同。 */
const FINGERPRINT_HEADERS = ['cf-mitigated', 'cf-ray', 'cf-cache-status', 'server', 'content-type', 'location', 'set-cookie'];

/** 取一页：返回状态、耗时、字节数、落地地址、指纹响应头、前 400KB 文本（正则只需要这么多） */
async function grab(target, headers, ms = PROBE_TIMEOUT) {
  const t = Date.now();
  try {
    const r = await fetchT(target, { headers, redirect: 'follow' }, ms);
    const buf = await r.arrayBuffer();
    const bytes = buf.byteLength;
    const text = new TextDecoder('utf-8').decode(buf.slice(0, SCAN_BYTES));
    const fp = {};
    for (const k of FINGERPRINT_HEADERS) {
      const v = r.headers.get(k);
      if (v) fp[k] = k === 'set-cookie' ? '…' : v.slice(0, 120);
    }
    return {
      status: r.status,
      ms: Date.now() - t,
      bytes,
      final: r.url && r.url !== target ? r.url : undefined,
      server: r.headers.get('server') || '',
      ctype: r.headers.get('content-type') || '',
      headers: fp,
      snippet: r.status >= 400 ? text.replace(/\s+/g, ' ').slice(0, 300) : undefined,
      text,
    };
  } catch (e) {
    return { status: 0, ms: Date.now() - t, error: errText(e) };
  }
}

/** 抓 meta：property/content 两种属性顺序都要认（站点改版常把顺序换掉） */
function metaOf(text, key) {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const a = new RegExp(`<meta[^>]+(?:property|name)=["']${esc}["'][^>]*content=["']([^"']*)`, 'i').exec(text);
  if (a) return a[1];
  const b = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${esc}["']`, 'i').exec(text);
  return b ? b[1] : '';
}

const uniq = (arr) => [...new Set(arr)];

/* 「第12话 / 第 12 話 / 12话」都算话号。
 * 用它判断「这页里到底有没有目录文本」——这和「我们的正则认不认它的链接形态」
 * 是两件完全不同的事，混成一件就会把活源判死（狗漫画就是这么被误判下线的）。 */
const CHAPTER_TITLE = /第\s*\d+\s*[话話回集卷]|(?<![\d第])\d{1,4}\s*[话話]/;
const CHAPTER_TITLE_G = new RegExp(CHAPTER_TITLE.source, 'g');

/** 目录：老模板是 <li data-chapter>，新模板只有 href，还有把整份目录塞进
 *  <select><option value="…">第N話</option></select> 的（狗漫画 800 条就是这么藏的）。
 *  三种都数一遍——只认一种，遇到别的形态就会报「目录由 JS 渲染」，把可用源判死。 */
export function chaptersOf(html, base) {
  const withData = [...html.matchAll(/<li[^>]*data-chapter=["']([^"']+)["']/gi)].length;

  const hrefs = uniq([...html.matchAll(/href=["']([^"']*\/chapter\/[^"']+)["']/gi)].map((m) => m[1]));

  /* option 的判据是「文本里有话号」，不是「路径像章节」：各站路径形态完全不可预测
   * （/p/AbC123、/read/xxx、/c/12 …）。语言切换、排序之类的 option 文本没有话号，
   * 会被这条自然滤掉。 */
  const options = uniq(
    [...html.matchAll(/<option[^>]+value=["']([^"']{4,200})["'][^>]*>([^<]{0,80})</gi)]
      .filter((m) => CHAPTER_TITLE.test(m[2]))
      .map((m) => m[1])
  );

  const titles = [...html.matchAll(/<a[^>]+title=["']([^"']{1,80})["']/gi)].map((m) => m[1]);
  const abs = (h) => {
    try {
      return new URL(h, base).toString();
    } catch {
      return h;
    }
  };
  // option 排在前面：它通常是完整目录，而 href 常常只是「最新章节」那几条
  const all = [...options, ...hrefs];

  return {
    dataChapterNodes: withData,
    chapterHrefs: hrefs.length,
    optionChapters: options.length,
    chapterTitleMentions: (html.match(CHAPTER_TITLE_G) || []).length,
    firstHrefs: all.slice(0, 5).map(abs),
    firstTitles: titles.slice(0, 5),
  };
}

/** 找不到章节链接时，把「话号附近的地址」原样摘出来。
 *  这样下次接源能照着写选择器，而不是对着「JS 渲染」四个字干猜。 */
export function sampleNearChapterTitles(html, limit = 4) {
  const out = [];
  const re = new RegExp(CHAPTER_TITLE.source, 'g');
  let m;
  while ((m = re.exec(html)) !== null && out.length < limit) {
    const seg = html.slice(Math.max(0, m.index - 240), m.index + 80).replace(/\s+/g, ' ');
    /* 属性名不可预测（href / value / data-nav / data-src / onclick…），
     * 所以不猜名字，只挑「像地址」的属性值：绝对 URL，或带斜杠的路径。
     * 这条比死记属性名活得久，class 名之类不含斜杠的会被自然滤掉。 */
    const cands = [...seg.matchAll(/["']([^"'\s]{2,180})["']/g)]
      .map((x) => x[1])
      .filter((v) => /^https?:\/\//.test(v) || (v.includes('/') && !/\s/.test(v)));
    out.push({ title: m[0].trim(), link: (cands.pop() || '').slice(0, 160), around: seg.slice(-140) });
  }
  return out;
}

/** 目录判定：把「没有目录」拆成两种完全不同的情况。
 *  - unrecognized-structure：页面里明明有话号，只是我们的正则不认识它的链接形态。
 *    这是探测器覆盖率的问题，补一条选择器就能救，不是源站死了。
 *  - no-chapter-content：真的没有目录文本，才可能是 JS 渲染 / 已下架 / 单话作品。 */
export function chaptersVerdict(ch, htmlBytes, scannedBytes) {
  const links = ch.chapterHrefs + (ch.optionChapters || 0);
  if (links > 0) return { chaptersInHtml: true, linkCount: links, reason: 'ok' };

  const truncated = htmlBytes > scannedBytes;
  if (ch.chapterTitleMentions >= 6) {
    return {
      chaptersInHtml: false,
      reason: 'unrecognized-structure',
      hint:
        `页面里有 ${ch.chapterTitleMentions} 处话号，但没有一处匹配已知链接形态` +
        `（<li data-chapter> / href=…/chapter/… / <option value>）。` +
        `这是「探测器不认识」，不是「目录由 JS 渲染」——照 linkSamples 里的地址补选择器即可。`,
      linkSamples: ch.linkSamples || [],
      truncated,
    };
  }
  return {
    chaptersInHtml: false,
    reason: 'no-chapter-content',
    hint:
      (truncated ? `只扫了前 ${scannedBytes} 字节（页面共 ${htmlBytes}），其余未解析。` : '') +
      `页面 ${htmlBytes} 字节但没有话号：可能是单话作品、已下架，或目录确实由 JS 渲染。`,
    truncated,
  };
}

/* 明显不是正片的图：站点 logo、图标、懒加载占位、App 推广条、背景图。
 * 拿这些去试 Referer 会得出「不校验 Referer」这种反向结论——实际正片是校验的
 * （狗漫画：logo 四种组合都 200，/images/pages/ 无 Referer 直接 403）。 */
const JUNK_IMG = /logo|icon|avatar|placeholder|spacer|sprite|spinner|loading|download|install|qrcode|qr_|badge|banner|bg[-_.\/]|share|wechat|weibo/i;

/** 章节页的图：把 <img> 上所有可能的属性名都扫一遍（src / data-src / data-original / lazy）。
 *  非正片图排到最后，这样 imgVariants 拿到的是真正的页面图，不是 logo。 */
export function imagesOf(html) {
  const urls = [];
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    for (const a of tag.matchAll(/\b(?:src|data-src|data-original|data-lazy-src|data-echo)=["']([^"']+)["']/gi)) {
      const u = a[1].trim();
      if (/^https?:\/\//i.test(u) && /\.(?:webp|jpe?g|png|avif|gif)(?:\?|$)/i.test(u)) urls.push(u);
    }
  }
  const hosts = {};
  for (const u of urls) {
    try {
      const h = new URL(u).hostname;
      hosts[h] = (hosts[h] || 0) + 1;
    } catch {
      /* 忽略坏地址 */
    }
  }
  const clean = uniq(urls.filter((u) => !JUNK_IMG.test(u)));
  const junk = urls.filter((u) => JUNK_IMG.test(u));
  return { count: urls.length, hosts, first: clean.slice(0, 3), junkSkipped: junk.length };
}

/** 一张图试四种请求头组合：图床到底认 Referer 还是认 UA，或者两个都不认 */
async function imgVariants(u, referer) {
  const accept = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
  const cases = [
    ['ua+referer', { 'user-agent': UA, accept, referer }],
    ['ua-only', { 'user-agent': UA, accept }],
    ['referer-only', { accept, referer }],
    ['bare', { accept }],
  ];
  const one = async ([name, headers]) => {
    const t = Date.now();
    try {
      const r = await fetchT(u, { headers, redirect: 'follow' }, PROBE_TIMEOUT);
      const buf = await r.arrayBuffer();
      return {
        name,
        status: r.status,
        type: r.headers.get('content-type') || '',
        bytes: buf.byteLength,
        ms: Date.now() - t,
        final: r.url && r.url !== u ? r.url : undefined,
        mitigated: r.headers.get('cf-mitigated') || undefined,
      };
    } catch (e) {
      return { name, status: 0, ms: Date.now() - t, error: errText(e) };
    }
  };
  return Promise.all(cases.map(one));
}

/** 简单挡一下内网目标：边缘本来也连不通，但别让这个端点看起来像个通用代理 */
function looksPublic(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':') || h === 'localhost' || h.endsWith('.local')) return false;
    return true;
  } catch {
    return false;
  }
}

/* 关键词模式（?grep=男子汉）：只回答「这一页里有没有这本书 / 链到了哪个作品页」。
 * 用来横向筛一批候选站——每个站的搜索地址和结构都不一样，逐个写规则太贵，
 * 先看命中数和它链出去的详情页，再决定值不值得为它写解析。 */
function grepPage(page, kw) {
  const text = page.text || '';
  const hits = [];
  let at = text.indexOf(kw);
  const count = [];
  while (at !== -1) {
    count.push(at);
    if (hits.length < 6) hits.push(text.slice(Math.max(0, at - 90), at + kw.length + 40).replace(/\s+/g, ' '));
    at = text.indexOf(kw, at + kw.length);
  }
  const links = uniq([...text.matchAll(/href=["']([^"']*(?:comic|manga|book|chapter)[^"']*)["']/gi)].map((m) => m[1])).slice(0, 12);
  return { matched: count.length > 0, occurrences: count.length, samples: hits, links };
}

export async function sourceProbe(url) {
  const raw = url.searchParams.get('u');
  if (!raw) {
    return json({ error: 'missing_u', hint: '用法：/api/srcprobe?u=https://站点/book/123/' }, 400);
  }
  let target;
  try {
    target = new URL(raw);
  } catch {
    return json({ error: 'bad_url' }, 400);
  }
  if (!/^https?:$/.test(target.protocol) || !looksPublic(target.toString())) {
    return json({ error: 'bad_target' }, 400);
  }

  const origin = `${target.protocol}//${target.host}`;
  const browser = { 'user-agent': UA, accept: 'text/html,application/xhtml+xml', 'accept-language': 'zh-CN,zh;q=0.9' };

  // 1) 详情页：先按浏览器的样子打一次（本域 Referer，很多站只放行这个）
  const page = await grab(target.toString(), { ...browser, referer: origin + '/' });

  // 关键词模式：只回「命中与否 + 链到哪个作品页」，不跑后面那套目录/图链探测
  const kw = url.searchParams.get('grep');
  if (kw) {
    if (!page.text) {
      return json({
        target: target.toString(),
        page: { status: page.status, ms: page.ms, bytes: page.bytes, headers: page.headers, snippet: page.snippet, error: page.error },
        grep: { matched: false, occurrences: 0, samples: [], links: [] },
      });
    }
    return json({
      target: target.toString(),
      page: { status: page.status, ms: page.ms, bytes: page.bytes, final: page.final, server: page.server },
      grep: grepPage(page, kw),
    });
  }

  const out = {
    target: target.toString(),
    page: {
      status: page.status,
      ms: page.ms,
      bytes: page.bytes,
      server: page.server,
      ctype: page.ctype,
      final: page.final,
      headers: page.headers,
      snippet: page.snippet,
      error: page.error,
    },
  };

  /* 被打回时换三种身份再试：403/503 有可能是 UA 门槛，也有可能是「带 Referer 反而不行」。
   * 三连都打不开才叫「边缘不可达」，别一次就下结论。 */
  if (page.status !== 200) {
    const tries = [
      ['mobile-ua', { ...browser, 'user-agent': MOBILE_UA, referer: origin + '/' }],
      ['no-referer', { ...browser }],
      ['no-ua-no-ref', { accept: 'text/html' }],
    ];
    out.pageTries = [];
    for (const [name, headers] of tries) {
      const r = await grab(target.toString(), headers);
      out.pageTries.push({ name, status: r.status, bytes: r.bytes, ms: r.ms, headers: r.headers, snippet: r.snippet, error: r.error });
      if (r.status === 200 && !page.text) {
        Object.assign(page, r);
        break;
      }
    }
  }

  if (!page.text) {
    return json({
      ...out,
      verdict: {
        pageReachable: false,
        hint: '边缘拿不到详情页。看 pageTries 里的 cf-mitigated / snippet 区分是 WAF 拦、JS 挑战，还是源站真挂了。',
      },
    });
  }

  out.meta = {
    title: metaOf(page.text, 'og:title') || (/<title>([\s\S]*?)<\/title>/i.exec(page.text) || [])[1] || '',
    cover: metaOf(page.text, 'og:image'),
    author: metaOf(page.text, 'og:novel:author') || metaOf(page.text, 'og:novel:author:name'),
    status: metaOf(page.text, 'og:novel:status'),
    category: metaOf(page.text, 'og:novel:category'),
    descriptionLen: metaOf(page.text, 'og:description').length,
  };
  out.chapters = chaptersOf(page.text, target.toString());

  // 2) 章节页：页面没链出就用手动给的 ?c=
  const manual = url.searchParams.get('c');
  const chapterUrl = manual || (out.chapters.firstHrefs[0] || '');
  if (!chapterUrl) {
    /* 没找到任何链接：先判断「是真的没有」还是「我们认不出来」。
     * 认不出来的那种要把话号附近的原始地址摘出来，否则下次接源还是得重新猜一遍。 */
    if (!out.chapters.optionChapters) out.chapters.linkSamples = sampleNearChapterTitles(page.text);
    return json({ ...out, verdict: chaptersVerdict(out.chapters, page.bytes, SCAN_BYTES) });
  }

  const chapter = await grab(chapterUrl, { ...browser, referer: target.toString() });
  out.chapter = {
    url: chapterUrl,
    status: chapter.status,
    ms: chapter.ms,
    bytes: chapter.bytes,
    server: chapter.server,
    headers: chapter.headers,
    snippet: chapter.snippet,
    error: chapter.error,
    titleTag: (/<title>([\s\S]*?)<\/title>/i.exec(chapter.text || '') || [])[1] || '',
    imgTags: ((chapter.text || '').match(/<img\b/gi) || []).length,
  };
  if (!chapter.text) return json({ ...out, verdict: '章节页没拿到内容' });

  out.images = imagesOf(chapter.text);

  // 3) 图床脾气：拿第一张图跑四种请求头
  if (out.images.first.length) {
    out.imgProbe = await imgVariants(out.images.first[0], origin + '/');
  }

  // 4) 一句话结论（只按可观测事实说，不猜）
  const img = out.imgProbe || [];
  const ok = (n) => img.find((x) => x.name === n);
  const good = img.filter((x) => x.status === 200 && /^image\//i.test(x.type || ''));
  let refRule = '未测';
  if (good.length === 4) refRule = '不校验 Referer / UA（四种组合都能取）';
  else if (good.length === 0) refRule = '四种组合都取不到';
  else if (ok('bare') && ok('bare').status === 200) refRule = '不校验 Referer（裸请求就能取）';
  else if (ok('referer-only') && ok('referer-only').status === 200) refRule = '要 Referer，不校验 UA';

  out.verdict = {
    pageReachable: page.status === 200,
    chaptersInHtml:
      out.chapters.dataChapterNodes > 0 || out.chapters.chapterHrefs > 0 || out.chapters.optionChapters > 0,
    plainImageUrls: out.images.count > 0,
    imageHosts: Object.keys(out.images.hosts),
    refererRule: refRule,
  };
  return json(out);
}
