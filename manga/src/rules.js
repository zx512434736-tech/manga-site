// 源站解析规则：源站页面结构一变，基本只改这里。
// 缓存版本号由本文件生成的哈希决定（index.js 的 cacheTag），改完规则不需要再手动升 v1/v2。
//
// 注意：本文件是独立模块，不要引用 index.js 里的局部常量（曾因此踩坑：MOBILE_UA 取不到）。
// 需要共用常量请从 ua.js 之类的小模块 import。
import { MOBILE_UA } from './ua.js';

export const RULES = {
  msd: {
    paths: {
      comic: (id) => `/comic/${id}`,
      chapter: (id) => `/chapter/${id}.html`,
      search: (q) => `/search?key=${encodeURIComponent(q)}`,
      recent: '/custom/update',
    },
    comic: {
      title: /<p class="title">([^<]+)<\/p>/,
      author: /作者：([^<]+)/,
      cover: /https?:\/\/[^"'\s]*baipiaoguai\.org[^"'\s]*\.(?:jpg|jpeg|png|webp)/,
      chapters: /href="\/chapter\/([A-Za-z0-9]+)\.html">([^<]+)<\/a>/,
      pageOrder: 'desc',
      // 源站会把重传的话（标题标点从 ? 变成 _/全角冒号）追加到目录顶部，
      // id 不同导致只按 id 去重去不掉；按话号合并成一条才能避免重复和错位
      merge: true,
      numberer: 'chapNo',
      // 合并后按话号升序，最后一话即最新话（源站的 subtitle 会指向重传的旧话）
      latest: 'last-chapter',
    },
    chapter: {
      title: /<span id="title"[^>]*>([^<]*)<\/span>/,
      // 漫士多是 `var params = '…'`，异次元是 `var tpl_path = '…', params = '…'`，同一条正则都命中
      params: /(?:^|[\s,;])params\s*=\s*'((?:[^'\\]|\\.)*)'/,
      titleFromDoc: true,
      prev: '上一章',
      next: '下一章',
    },
    search: {
      item: /<li[^>]*>/,
      require: /class="title"/,
      id: /\/comic\/([A-Za-z0-9]+)/,
      cover: /<img src="(https?:\/\/[^"]+)"/,
      coverMust: /\.(jpg|jpeg|png|webp)/i,
      title: /class="title">([^<]+)</,
      author: /class="bottom">\s*([^<]*)/,
      latest: /class="subtitle">([^<]*)/,
    },
    // 站点的「最新更新」列表页（/custom/update）和搜索结果同一个模板
    recent: {
      item: /<li[^>]*>/,
      require: /<p class="title">/,
      id: /\/comic\/([A-Za-z0-9]+)/,
      cover: /<img src="(https?:\/\/[^"]+)"/,
      title: /<p class="title">([^<]+)</,
      latest: /<p class="subtitle">([^<]+)</,
    },
  },

  // 异次元同族模板（搜索从 CF 出口被限流，走 relay；目录/章节/更新榜直连正常）
  ycymh: {
    paths: {
      comic: (id) => `/comic/${id}`,
      chapter: (id, comicId) => `/chapter/${comicId}/${id}.html`,
      search: (q) => `/search?key=${encodeURIComponent(q)}`,
      recent: '/custom/update',
      // 站内搜索只认 POST + 移动端 UA：同样的 key 用 GET 或桌面 UA 一律空列表
      searchInit: (q) => ({
        method: 'POST',
        body: new URLSearchParams({ key: q, search: '' }).toString(),
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': MOBILE_UA,
        },
      }),
    },
    comic: {
      title: /<h4>([^<]+)<\/h4>/,
      author: /作者：<\/span>([^<]*)/,
      authorCut: /\s+图：/,
      cover: /<div class="img">\s*<img src="([^"]+)"/,
      chapters: (ctx) =>
        new RegExp(
          `<a href="/chapter/${escapeRe(ctx.comicId)}/(\\d{4,12})\\.html">([^<]*)</a>`,
          'g'
        ),
      pageOrder: 'asc',
      merge: true,
      numberer: 'ycymhVol',
      latest: 'last-chapter',
    },
    chapter: {
      title: /<span id="title"[^>]*>([^<]*)<\/span>/,
      params: /(?:^|[\s,;])params\s*=\s*'((?:[^'\\]|\\.)*)'/,
      titleFromDoc: true,
      prev: '上一章',
      next: '下一章',
    },
    search: {
      item: /<li[^>]*>/,
      // 卡片内层是 class="vbox_t"；不能用 class="vbox"（切分时 li 开标签已被吃掉）
      require: /class="vbox_t"/,
      id: /href="\/comic\/(\d+)"/,
      // 源站模板有个 bug：封面地址被反引号包着（src="`https://…jpg`"），要把两头都剔掉
      cover: /src="`?(https?:\/\/[^`"]+)/,
      coverMust: /\.(jpg|jpeg|png|webp)/i,
      title: /title="([^"]+)"/,
      latest: /<span>\s*([^<]*)/,
    },
    // 「最近更新」列表页（/custom/update）与搜索结果同模板，只是卡片更多
    recent: {
      item: /<li[^>]*>/,
      require: /class="vbox_t"/,
      id: /href="\/comic\/(\d+)"/,
      cover: /src="`?(https?:\/\/[^`"]+)/,
      coverMust: /\.(jpg|jpeg|png|webp)/i,
      title: /title="([^"]+)"/,
      latest: /<span>\s*([^<]*)/,
    },
  },

  /* ---------- 图库：章节页直接给图片直链（图床要 Referer） ---------- */
  tuku: {
    paths: {
      comic: (id) => `/manga-${id}/`,
      chapter: (id) => `/chapter${id}/`,
      search: (q) => `/search?title=${encodeURIComponent(q)}&language=1&f=2`,
      recent: '/update/',
    },
    comic: {
      title: /<h1 class="text-30[^"]*">\s*([^<]+?)\s*<\/h1>/,
      author: /作者：<\/span><a[^>]*>([^<]+)</,
      cover: /https?:\/\/[^"'\s]*cover\d*\.tuku\.cc[^"'\s]*\.(?:jpg|jpeg|png|webp)/,
      chapters:
        /<a class="block manga-chapter-item[^"]*" href="\/chapter(\d+)\/"[^>]*>\s*<p[^>]*>\s*<span class="i-b">([^<]*)<\/span>/g,
      // 目录是「第1卷…第12卷、第1话…第501话」旧→新，别再 reverse
      pageOrder: 'asc',
      merge: false,
      numberer: 'chapNo',
      latest: 'last-chapter',
    },
    chapter: {
      // 侧栏「全部章节」列表里也有一堆 /chapterN/ 链接，别抓成第一话；
      // 面包屑里带 title 的那条才是当前话
      title: /<a class="ellipsis text-black"[^>]*title="([^"]+)"[^>]*href="\/chapter\d+\/"/,
      images: ({ text }) =>
        [...String(text).matchAll(/data-original="(https?:\/\/[^"']+\.(?:jpg|jpeg|png|webp)[^"]*)"/g)].map(
          (m) => unesc(m[1])
        ),
    },
    search: {
      item: /<div class="swiper-card-item/,
      require: /href="\/manga-\d+\/"/,
      id: /href="\/manga-(\d+)\/"/,
      cover: /src="(https?:\/\/[^"]*cover\d*\.tuku\.cc[^"]*)"/,
      coverMust: /\.(jpg|jpeg|png|webp)/i,
      title: /title="([^"]+)"/,
      latest: /<a class="text-markedness[^>]*>([^<]+)</,
    },
    // /update/ 是「今天 / 昨天 / 日期」分组的更新列表，卡片还带「X分钟前更新」
    recent: {
      item: /<div class="swiper-card-item/,
      require: /card-item-title/,
      id: /href="\/manga-(\d+)\/"/,
      cover: /data-original="(https?:\/\/[^"]+)"/,
      title: /class="card-item-title[^"]*"[^>]*title="([^"]+)"/,
      latest: /class="text-markedness[^>]*>([^<]+)</,
      time: /class="card-item-chapter[^>]*>([^<]+)</,
    },
  },

  /* ---------- 漫画1234：章节页是 JS 跳转壳，图片在 reader.hqread.cc 阅读页 ---------- */
  wmh1234: {
    paths: {
      comic: (id) => `/comic/${id}.html`,
      // 章节地址必须带漫画 id，所以前端请求 /api/chapter 时要传 &comic=
      chapter: (id, comicId) => `/comic/${comicId}/${id}.html`,
      search: (q) => `/search?key=${encodeURIComponent(q)}`,
      recent: '/custom/update',
    },
    comic: {
      title: /<h2 id="mintWorkTitle">([^<]+)<\/h2>/,
      author: /<h2 id="mintWorkTitle">[^<]*<\/h2><p>([^<]+)<\/p>/,
      cover: /https?:\/\/[^"'\s]*wmh1234\.wszwhg\.net[^"'\s]*\.(?:webp|jpg|jpeg|png)[^"'\s]*/,
      // 只认带 data-chapter-id 的目录项，排除「开始阅读」按钮那条链接
      chapters: (ctx) =>
        new RegExp(
          `<a href="/comic/${escapeRe(ctx.comicId)}/(\\d+)\\.html" data-chapter-id="\\d+">([^<]*)</a>`,
          'g'
        ),
      pageOrder: 'desc',
      // 源站会整段重传（比如 55~71 话出现第二遍，标题只剩「第55话」），按话号合并
      merge: true,
      latest: 'last-chapter',
    },
    chapter: {
      // 这里不放 title/params：跳转页没有图片信息，全靠下面的钩子再取一次阅读页
      images: async ({ text, get }) => {
        const jump = pick(text, /location\.replace\("([^"]+)"/);
        if (!jump) return [];
        const reader = await get(unesc(jump), 'https://m.wmh1234.com/');
        const title = unesc(
          pick(reader, /<title>([\s\S]*?)<\/title>/).split(/\s+-\s+/)[0].split('_')[0]
        );
        const images = [
          ...String(reader).matchAll(
            // 图片路径从 /images/comic/ 改成了 /kantu/，按域名+扩展名匹配，避免再被路径变动打穿
            /data-src="(https:\/\/wmh1234\.wszwhg\.net\/[^"]+\.(?:webp|jpe?g|png)(?:\?[^"]*)?)"/g
          ),
        ].map((m) => unesc(m[1]));
        return { images, title };
      },
    },
    search: {
      item: /<article class="comic-card">/,
      require: /comic-card__title/,
      id: /href="\/comic\/(\d+)\.html"/,
      cover: /data-src="(https?:\/\/[^"]+\.(?:webp|jpg|jpeg|png)[^"]*)"/,
      coverMust: /\.(webp|jpg|jpeg|png)/i,
      title: /<h3 class="comic-card__title">([^<]+)</,
      latest: /<span class="comic-card__chapter">([^<]+)</,
    },
    // /custom/update 和搜索结果同一套 comic-card，直接复用字段正则
    recent: {
      item: /<article class="comic-card">/,
      require: /comic-card__title/,
      id: /href="\/comic\/(\d+)\.html"/,
      cover: /data-src="(https?:\/\/[^"]+)"/,
      title: /<h3 class="comic-card__title">([^<]+)</,
      latest: /<span class="comic-card__chapter">([^<]+)</,
    },
  },

  /* ---------- MangaBZ：图片清单在 chapterimage.ashx，逐页解 packer ---------- */
  mangabz: {
    paths: {
      comic: (id) => `/${id}/`,
      chapter: (id) => `/${id}/`,
      search: (q) => `/search?title=${encodeURIComponent(q)}`,
      // 漫画列表按「更新時間」排序（-0-0-2），第一页就是最近更新的 12 部
      recent: '/manga-list-0-0-2/',
    },
    comic: {
      title: /<p class="detail-info-title">\s*([^<]+?)\s*<\/p>/,
      cover: /src="(https:\/\/cover\.mangabz\.com\/[^"]+)"/,
      chapters: /href="\/(m\d+)\/"[^>]*class="detail-list-form-item[^"]*"[^>]*>\s*([^<]+?)\s*<span>/g,
      // 这个站的目录很怪：开头 6 条是「最新/試看版」置顶，后面才是完整倒序列表，
      // 而且两套编号并存（1151 和 1199）。按章号排序会把 1199 排到最后，反而不对，
      // 所以不 merge、不重排，照页面顺序来；最后一话正好是置顶区的 1151。
      pageOrder: 'desc',
      merge: false,
      latest: 'last-chapter',
    },
    chapter: {
      images: async ({ text, get }) => {
        const mid = pick(text, /MANGABZ_MID=(\d+)/);
        const cid = pick(text, /MANGABZ_CID=(\d+)/);
        const cnt = Number(pick(text, /MANGABZ_IMAGE_COUNT=(\d+)/)) || 0;
        const sign = pick(text, /MANGABZ_VIEWSIGN="([^"]+)"/);
        const dt = pick(text, /MANGABZ_VIEWSIGN_DT="([^"]+)"/);
        if (!mid || !cid || !cnt || !sign || !dt) return [];
        const page = `https://www.mangabz.com/m${cid}/`;
        const apis = [];
        for (let p = 1; p <= Math.min(cnt, 40); p++) {
          apis.push(
            `https://www.mangabz.com/chapterimage.ashx?cid=${cid}&page=${p}&key=` +
              `&_cid=${cid}&_mid=${mid}&_dt=${encodeURIComponent(dt)}&_sign=${sign}`
          );
        }
        // 一话十几页，分小批发，别一次性打过去触发源站限流
        const bodies = [];
        for (let i = 0; i < apis.length; i += 6) {
          bodies.push(...(await Promise.all(apis.slice(i, i + 6).map((u) => get(u, page)))));
        }
        // 不返回 title：章节页 <title> 是「作品名_第N話_…」，前端回退到目录里的话名更准
        return { images: bodies.map(mbzImageUrl).filter(Boolean) };
      },
    },
    search: {
      item: /<div class="mh-item">/,
      require: /mh-cover/,
      id: /href="\/(\d+bz)\/"/,
      cover: /src="(https:\/\/cover\.mangabz\.com\/[^"]+)"/,
      coverMust: /\.(jpg|jpeg|png|webp)/i,
      title: /title="([^"]+)"/,
      latest: /<p class="chapter">[\s\S]*?<a[^>]*>([^<]+)</,
    },
    // 按更新时间排序的列表页；这里的「最新话」文字会把作品名也拼进去，后面统一裁掉
    recent: {
      item: /<div class="mh-item">/,
      require: /mh-cover/,
      id: /href="\/(\d+bz)\/"/,
      cover: /src="(https:\/\/cover\.mangabz\.com\/[^"]+)"/,
      title: /<a href="[^"]+" title="([^"]+)"/,
      latest: /<p class="chapter">[\s\S]*?<a[^>]*>([^<]+)</,
    },
  },
};

/* ---------- 规则解析用到的纯函数（导出给 tools/check-rules.mjs 复用） ---------- */

export const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function unesc(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&hellip;/g, '…')
    // &amp; 放最后：源站标题里有 &amp;#40; 这种二次转义，得先还原成 &#40; 再按数字实体解
    .replace(/&amp;/g, '&')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .trim();
}

/** 取一段文本里第一个匹配：有捕获组取第 1 组，没有就取整段 */
export function pick(text, re) {
  if (!re) return '';
  const m = String(text).match(re);
  if (!m) return '';
  return String(m[1] !== undefined ? m[1] : m[0]).trim();
}

/** 规则驱动的搜索结果解析：先按 item 切卡片，再在卡片里逐字段取值 */
export function parseSearchByRule(text, rule) {
  const s = rule.search || {};
  const out = [];
  if (!s.item) return out;
  const seen = new Set();
  for (const chunk of text.split(s.item).slice(1)) {
    if (s.require && !s.require.test(chunk)) continue;
    const id = pick(chunk, s.id);
    if (!id || seen.has(id)) continue;
    const cover = pick(chunk, s.cover);
    if (s.coverMust && !s.coverMust.test(cover)) continue;
    seen.add(id);
    out.push({
      id,
      title: unesc(pick(chunk, s.title)),
      author: unesc(pick(chunk, s.author)),
      latest: unesc(pick(chunk, s.latest)),
      // 只有更新榜有「X分钟前更新」，搜索结果不带这个字段
      ...(s.time ? { time: unesc(pick(chunk, s.time)) } : {}),
      cover: unesc(cover),
    });
  }
  return out;
}