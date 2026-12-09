// 源站解析规则：源站页面结构一变，基本只改这里。
// 缓存版本号由本文件生成的哈希决定（index.js 的 cacheTag），改完规则不需要再手动升 v1/v2。
//
// 注意：本文件是独立模块，不要引用 index.js 里的局部常量（曾因此踩坑：MOBILE_UA 取不到）。
// 需要共用常量请从 ua.js 之类的小模块 import。
import { wmhNo, seasonNo } from './chapters.js';
// 移动端 UA 放 ua.js：rules.js 是独立模块，不能引用 index.js 里的局部常量
import { MOBILE_UA } from './ua.js';

export const RULES = {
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
      // 这本书第一季排到 206 话，第二季又从第 1 话数；不接偏移会把整季当重传并掉
      numberer: 'seasonNo',
      latest: 'last-chapter',
    },
    chapter: {
      // 这里不放 title/params：跳转页没有图片信息，全靠下面的钩子再取一次阅读页
      images: async ({ text, get }) => {
        /* 跳转壳里那句 location.replace 是唯一入口。以前只认双引号 + replace，
         * 源站把写法换成单引号或 location.href= 就会「静默零图」——
         * 用户看到的是「图片清单是空的」，看不出是规则没匹配上。 */
        const jump =
          pick(text, /location\.(?:replace|href\s*=)\s*[=(]\s*['"]([^'"]+)['"]/) ||
          pick(text, /(https:\/\/reader\.hqread\.cc\/r\/[A-Za-z0-9_-]+)/);
        if (!jump) return [];
        const url = unesc(jump);
        const ref = 'https://m.wmh1234.com/';
        let title = '';
        let images = [];
        let lastErr = null;
        const t0 = Date.now();
        /* 阅读页是第二次跳转，最容易卡在源站限流上。策略：
         *  - 首次 12 秒、重试 6 秒；整段由上层再套 16 秒硬上限（见 index.js 的 race）
         *  - 只在「很快就失败」时重试（挑战页/空壳通常 1 秒内返回）；
         *    已经超时的不要重试，重试只会把 12 秒拖成 24 秒
         *  - 三次都失败且原因在源站 → 把错误抛上去，让上层报「取不到」而不是「清单是空的」 */
        for (let i = 0; i < 3; i++) {
          let reader = '';
          try {
            reader = await get(url, ref, i === 2 ? { 'user-agent': MOBILE_UA } : undefined, i ? 6000 : 12000);
            lastErr = null;
          } catch (e) {
            lastErr = e;
            if ((e && e.timeout) || Date.now() - t0 > 8000) break;
            continue;
          }
          if (!title) {
            title = unesc(pick(reader, /<title>([\s\S]*?)<\/title>/).split(/\s+-\s+/)[0].split('_')[0]);
          }
          images = [
            ...String(reader).matchAll(
              // 图片路径从 /images/comic/ 改成了 /kantu/，按域名+扩展名匹配，避免再被路径变动打穿
              /data-src="(https:\/\/wmh1234\.wszwhg\.net\/[^"]+\.(?:webp|jpe?g|png)(?:\?[^"]*)?)"/g
            ),
          ].map((m) => unesc(m[1]));
          // 兜底：有的模板把正片也写成 src（但只认 /kantu/，别把 /images/o/ 的封面当第一页）
          if (!images.length) {
            images = [
              ...String(reader).matchAll(
                /src="(https:\/\/wmh1234\.wszwhg\.net\/kantu\/[^"]+\.(?:webp|jpe?g|png)(?:\?[^"]*)?)"/g
              ),
            ].map((m) => unesc(m[1]));
          }
          if (images.length) break;
          if (Date.now() - t0 > 6000) break; // 慢了就别再试第二轮
        }
        if (!images.length && lastErr) throw lastErr;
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
  /* ---------- 包子漫画（kukuc）已于 2026-12-06 下线 ----------
   * 规则本身没问题（明文图链、无水印、图床永久有效），但源站把「最新章节」锁在自家
   * App 里：网页端只回一张二维码推广图，因此这个源必然比源站慢一话，当不了主力源。
   * 想恢复：src/sources.js 补元数据、这里补规则（前端会自动跟着，清单只有一份），
   * git 历史里有完整版本。
   */
  /* ---------- W漫画：目录只嵌最新 12 话，全量得走 POST /comic/<id> 拿 JSON ---------- */
  wmanhua: {
    paths: {
      comic: (id) => `/comic/${id}.html`,
      // 章节地址是 /chapter/<漫画id>-<章节id>.html，前端要把 comic 带过来
      chapter: (id, comicId) => `/chapter/${comicId}-${id}.html`,
      search: (q) => `/search?query=${encodeURIComponent(q)}`,
      // 首页那块「最近更新」只有 12 条但带最新话；/new 有 24 条却没有章节名，取前者
      recent: '/',
      // 全量目录：POST 无 body，返回 { data: { chapters: [{ id, chapterName }] } }
      chaptersApi: (id) => `/comic/${id}`,
    },
    comic: {
      title: /<h1[^>]*>([^<]+)<\/h1>/,
      author: /<b>作者：<\/b>([^<]*)/,
      // 封面不在 <img> 上，是 style="background-image:url('…/mh/<hash>/cover.webp')"
      cover: /background-image:url\('(https?:\/\/image\d*\.wmanhua\.com\/mh\/[a-f0-9]+\/cover\.(?:webp|jpg|jpeg|png))'\)/,
      // 页面上嵌的这 12 条只是最新一截，用来确认目录区还在；
      // 真正给阅读器的章节由下面 parseApi 的结果覆盖（index.js 的 parseComicViaApi）
      chapters: (ctx) =>
        new RegExp(`<a href="/chapter/${escapeRe(ctx.comicId)}-(\\d+)\\.html">([^<]*)</a>`, 'g'),
      pageOrder: 'desc',
      numberer: 'wmhNo',
      /* 有了 paths.chaptersApi 就必须给 parseApi：index.js 用它把接口原文解析成
       * { chapters, count }。加同类源只需要写这条钩子，不用动 index.js。 */
      parseApi: parseWmanhuaChapters,
      apiMethod: 'POST',
    },
    chapter: {
      // 页面 <title> 是「作品名 章节名 - W漫画」，titleFromDoc 会截到第一段
      title: /<h1[^>]*>([^<]+)<\/h1>/,
      titleFromDoc: true,
      // 图片地址是明文拼的：var imgBaseUrl = '…/mh/<hash>/' + ('<章节uuid>' || '章节名') + '/'
      // 第 i 张 = imgBaseUrl + i + '.webp'，totalPages 就是总页数
      images: async ({ text }) => {
        const pages = Number(pick(text, /var totalPages\s*=\s*parseInt\('(\d+)'\)/));
        // 两个字符串都要抓：uuid 可能为空，源站自己会退回用章节名当目录
        const m = /var imgBaseUrl\s*=\s*'([^']+)'\s*\+\s*\('([^']*)'\s*(?:\|\|\s*'([^']*)')?\)/.exec(text);
        if (!m || !pages) return [];
        // m[1] 已经以 / 结尾。老章节（预告、设定图、前几十话）没有 uuid，源站那句
        // ('' || '048 玄甲六杰') 会走右边分支；实测按章节名拼的地址是能取到图的，
        // 以前一律报空，等于把这些章节判成不可读。
        const dir = m[2] || m[3];
        if (!dir) return [];
        const base = `${m[1]}${m[2] ? dir : encodeURIComponent(dir)}/`;
        return Array.from({ length: pages }, (_, i) => `${base}${i + 1}.webp`);
      },
    },
    search: {
      // 切在 <a 之前（零宽前瞻）：href 在 class 之前，按 class 切会把 href 切进上一块
      item: /(?=<a class="book" href="\/comic\/)/,
      require: /<h3>/,
      id: /href="\/comic\/(\d+)\.html"/,
      cover: /background-image:url\('([^']+)'\)/,
      coverMust: /\.(webp|jpg|jpeg|png)/i,
      title: /<h3>([^<]+)<\/h3>/,
      // 搜索页卡片上没有「最新话」，只有封面 div 的 data-title
      latest: /data-title="([^"]*)"/,
    },
    recent: {
      item: /<article class="comic-update">/,
      require: /comic-latest-chapter/,
      id: /<a class="comic-cover" href="\/comic\/(\d+)\.html"/,
      cover: /<img src="([^"]+)"/,
      coverMust: /\.(webp|jpg|jpeg|png)/i,
      title: /<h3><a href="\/comic\/\d+\.html">([^<]+)<\/a><\/h3>/,
      author: /class="comic-meta">([^<]*)</,
      latest: /class="comic-latest-chapter"[^>]*>([^<]*)</,
      // 首页给的是 ISO 时间（2026-12-06T19:20:39+08:00），显示部分已经是「12-06 19:20」
      time: /<time datetime="[^"]*">([^<]*)</,
    },
  },
  /* ---------- TIBIU：目录和元数据都走 GET JSON，章节图在页面内埋的 JSON 里 ----------
   * 详情页 /comic/<mid> 是 113KB 的 JS 壳，正文全靠接口，而且抽测 6 次里有 1 次直接
   * ECONNRESET；同一个信息的接口版（detail）只有 1KB、5 次全稳。所以 paths.comic 直接指到
   * 接口，用 comic.parseMeta 取标题/作者/封面，省掉那个又大又不稳的 HTML。
   * 章节页 /chapter/<mid>/<cid> 把整话图片清单写在
   *   <script id="comicReaderConfig" type="application/json">…</script>
   * 里，直接 JSON.parse，不用正则逐条抠。
   * 图床 s3-aws.tibiu.xyz 是明文（漫蛙那套 AES 它转存时已经解掉了），无防盗链。
   * title / cover 两条正则是对接口原文的兜底：parseMeta 抛错时还能从 JSON 里抠出字段。
   */
  tibiu: {
    paths: {
      // 元数据接口，不是网页：返回 { code:1, data:{ name, author, pic, … } }
      comic: (id) => `/index.php/api/comic/detail?mid=${encodeURIComponent(id)}`,
      // 章节地址必须带漫画 mid，前端请求 /api/chapter 时要传 &comic=
      chapter: (id, comicId) => `/chapter/${encodeURIComponent(comicId)}/${encodeURIComponent(id)}`,
      // GET，返回 { code: 1, data: [{ id, name, pnum, addtime, vip }] }，旧→新
      chaptersApi: (id) => `/index.php/api/comic/chapter?mid=${encodeURIComponent(id)}`,
      // 搜索：GET JSON { code:1, data:[{ id, name, pic, author, chapter_name, addtime }] }
      // 每页固定 10 条，命中按热度和正文相关性排，不保证同名条目在第一屏
      search: (q) => `/index.php/api/data/search?key=${encodeURIComponent(q)}&page=1`,
      // 更新榜：首页数据接口里的 data.latest 就是首页那块「最近更新」（12 条，带最新话和时间）
      recent: '/index.php/api/homepagedata',
    },
    comic: {
      title: /"name"\s*:\s*"([^"]*)"/,
      author: /"author"\s*:\s*"([^"]*)"/,
      cover: /"pic"\s*:\s*"([^"]*)"/,
      // 目录只从接口来：这里显式写 null，避免哪天返回体里出现别的链接就被当成目录
      chapters: null,
      pageOrder: 'asc',
      parseMeta: parseTibiuMeta,
      parseApi: parseTibiuChapters,
      apiMethod: 'GET',
    },
    chapter: {
      images: async ({ text }) => {
        const m = /<script[^>]*\bid="comicReaderConfig"[^>]*>([\s\S]*?)<\/script>/.exec(String(text));
        let cfg = null;
        if (m) {
          try {
            cfg = JSON.parse(m[1]);
          } catch {
            cfg = null;
          }
        }
        let images = ((cfg && cfg.pages) || [])
          .map((p) => String((p && p.img) || ''))
          .filter((u) => /^https?:\/\//.test(u));
        // 兜底：JSON 块被改版或截断时，退回按 "img":"…" 逐条抠
        if (!images.length) {
          images = [...String(text).matchAll(/"img"\s*:\s*"([^"]+\.(?:webp|jpe?g|png)[^"]*)"/g)].map(
            (x) => unesc(x[1]).replace(/\\\//g, '/')
          );
        }
        return { images, title: (cfg && cfg.chapterName) || '' };
      },
    },
    /* 这两个是「JSON 接口版」规则：不给 item 切块正则，只声明字段名。
     * 看 TIBIU 与其他源的区别：别家搜索结果是一堆 <article>，要按 item 切；
     * 它直接回 JSON 数组，逐字段取值即可（解析在 parseSearchJson）。
     * coverAlt：pic 偶尔为空，接口里还有 picxa/picx 两个备用字段，按顺序兜底。 */
    search: {
      json: {
        list: 'data',
        id: 'id',
        title: 'name',
        author: 'author',
        cover: 'pic',
        coverAlt: ['picxa', 'picx'],
        latest: 'chapter_name',
        time: 'addtime',
      },
    },
    recent: {
      json: {
        list: 'data.latest',
        id: 'id',
        title: 'name',
        author: 'author',
        cover: 'pic',
        coverAlt: ['picxa', 'picx'],
        latest: 'latest_chapter_name',
        time: 'addtime',
      },
    },
  },

};

/* ---------- 规则解析用到的纯函数（导出给 tools/check-rules.mjs 复用） ---------- */

/**
 * W漫画的目录接口（POST /comic/<id>）解析。
 * 返回 { chapters, count }；chapters 已按站点顺序（旧→新）排好，no 由 wmhNo 算。
 * 单独拎出来是为了能在 check-rules 里对着 JSON fixture 跑，不用把 index.js 拖进测试。
 *
 * 站点会把「休更公告」「加更通知」这类占位条目混进目录（实测 444 话里 15 条）。
 * 只剔除**没有话号**的通知类条目——有话号的章节里带「活动」二字也不能动。
 */
const WM_JUNK = /公告|通知|休更|休刊|停更|请假|致歉|感言|活动|抽奖|提案通过/;

export function parseWmanhuaChapters(jsonText) {
  let j = null;
  try {
    j = JSON.parse(jsonText);
  } catch {
    return { chapters: [], count: 0 };
  }
  const list = (j && j.data && j.data.chapters) || [];
  const entries = list
    .map((c) => ({
      id: String((c && c.id) || ''),
      name: String((c && c.chapterName) || '').trim(),
      n: Number((c && c.id) || 0),
    }))
    .filter((e) => e.id)
    // 接口目前就是旧→新；排序是防止哪天改成新的在前把阅读顺序整个翻过来
    .sort((a, b) => a.n - b.n);
  const chapters = entries
    .map((e) => ({ id: e.id, alt: [], name: e.name, no: wmhNo(e.name) }))
    .filter((c) => !(c.no == null && WM_JUNK.test(c.name)));
  return { chapters, count: entries.length };
}

/**
 * TIBIU 的目录接口（GET /index.php/api/comic/chapter?mid=<id>）解析。
 * 返回 { chapters, count }；chapters 已按站点顺序（旧→新）排好。
 *
 * 三条必须要做的事：
 *  1. **不要按 id 排序**。接口返回的顺序是发布顺序，但 id 并非严格递增
 *     （实测 286 话里有 3 处「第66话 id 1445259 → 第67话 id 1445256」这种倒挂，
 *     按 id 排会把 67 话插到 66 话前面）。只在整体是「新→旧」时按话号方向翻转一次。
 *  2. 话号用 seasonNo：《男子汉》第一季数到 206，第二季从第 1 话重新数。
 *  3. 无话号条目（如「【免费】特别篇」）保留，no 为 null，由前端按位置排。
 */
export function parseTibiuChapters(jsonText) {
  let j = null;
  try {
    j = JSON.parse(jsonText);
  } catch {
    return { chapters: [], count: 0 };
  }
  const list = (j && j.data) || [];
  const entries = list
    .map((c) => ({
      id: String((c && c.id) || ''),
      name: String((c && c.name) || '').trim(),
    }))
    .filter((e) => e.id);
  const numberer = seasonNo(entries.map((e) => e.name));
  const nos = entries.map((e) => numberer(e.name)).filter((n) => typeof n === 'number');
  // 接口目前是旧→新；哪天翻成新→旧，按首尾话号的方向纠一次
  if (nos.length > 1 && nos[0] > nos[nos.length - 1]) entries.reverse();
  const chapters = entries.map((e) => ({ id: e.id, alt: [], name: e.name, no: numberer(e.name) }));
  return { chapters, count: entries.length };
}

/**
 * TIBIU 的作品元数据接口（GET /index.php/api/comic/detail?mid=<id>）解析。
 * 只取列表页要用的三项；简介/标签之类前端用不到，别往响应里塞。
 * 接口对「作品不存在」也回 200（code 0），所以这里不报错，交给上层按「0 章」判异常。
 */
export function parseTibiuMeta(jsonText) {
  let j = null;
  try {
    j = JSON.parse(jsonText);
  } catch {
    return {};
  }
  const d = (j && j.data) || null;
  if (!d || typeof d !== 'object') return {};
  return {
    title: unesc(String(d.name || '').trim()),
    author: unesc(String(d.author || '').trim()),
    cover: String(d.pic || '').trim(),
  };
}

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

/** 点号路径取值：'data.latest' → j.data.latest；中途断掉就返回 undefined */
function pathGet(obj, path) {
  return String(path)
    .split('.')
    .reduce((a, k) => (a == null ? a : a[k]), obj);
}

/** 秒级时间戳 → 「12-09 18:41」（按东八区，和源站显示一致）。
 *  已经是人话字符串的原样返回，别把「3分钟前」这种字段改坏。 */
function fmtStamp(v) {
  if (v == null || v === '') return '';
  if (typeof v === 'string' && /\D/.test(v)) return v;
  const n = Number(v);
  if (!n) return '';
  const d = new Date((n > 1e12 ? n : n * 1000) + 8 * 3600 * 1000);
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * JSON 接口版的结果解析（TIBIU 这类源）。
 *
 * 和 HTML 版的目标一致：产出 { id, title, author, latest, time?, cover }，
 * 只是取值方式从「正则抠 HTML」换成「按字段名读对象」。
 *
 * 几个坑：
 *  - 封面首选 pic，空的时候退回 coverAlt 里的备用字段；站点自己的
 *    /empty.png 占位图不能当封面（不在图片代理白名单里，前端会 403），按空处理。
 *  - latest 各家写法不同（TIBIU 搜索给 chapter_name，更新榜给 latest_chapter_name），
 *    由规则指定字段名，这里不猜。
 *  - 顺序保持接口原序：源站的排序（热度/相关度）比我们二次排更靠谱。
 */
function parseSearchJson(text, j) {
  let root = null;
  try {
    root = JSON.parse(text);
  } catch {
    return [];
  }
  const list = pathGet(root, j.list);
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    if (j.filter && !j.filter(it)) continue;
    const id = String(it[j.id] == null ? '' : it[j.id]).trim();
    if (!id || seen.has(id)) continue;
    let cover = '';
    for (const k of [j.cover, ...(j.coverAlt || [])]) {
      const v = k ? String(it[k] || '').trim() : '';
      if (v && !/\/empty\.png$/i.test(v)) {
        cover = v;
        break;
      }
    }
    seen.add(id);
    out.push({
      id,
      title: unesc(String(it[j.title] || '')),
      author: unesc(String((j.author && it[j.author]) || '')),
      latest: unesc(String((j.latest && it[j.latest]) || '')),
      ...(j.time ? { time: fmtStamp(it[j.time]) } : {}),
      cover,
    });
  }
  return out;
}

/** 规则驱动的搜索结果解析：先按 item 切卡片，再在卡片里逐字段取值。
 *  「JSON 接口版」的源（写了 search.json）走另一条路，见 parseSearchJson。 */
export function parseSearchByRule(text, rule) {
  const s = rule.search || {};
  if (s.json) return parseSearchJson(text, s.json);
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