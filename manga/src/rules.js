// 源站解析规则：源站页面结构一变，基本只改这里。
// 缓存版本号由本文件生成的哈希决定（index.js 的 cacheTag），改完规则不需要再手动升 v1/v2。
//
// 注意：本文件是独立模块，不要引用 index.js 里的局部常量（曾因此踩坑：MOBILE_UA 取不到）。
// 需要共用常量请从 ua.js 之类的小模块 import。
import { wmhNo } from './chapters.js';
// 移动端 UA 放 ua.js：rules.js 是独立模块，不能引用 index.js 里的局部常量
import { MOBILE_UA } from './ua.js';

/* ---------- 漫画鱼：章节图清单是 AES-128-CBC 密文 ----------
 * 章节页里只有一句 `var params = '<base64>'`，解密函数藏在混淆过的 cms-*.js 里。
 * 2026-12-07 逆向结论：
 *   - 密钥固定 16 字节 ASCII，全站共用，不随作品/章节/域名变
 *   - base64 解出来的前 16 字节是 IV，后面才是密文（页面那句 AES.decrypt 把整段都
 *     当密文喂进去，第一块解出来是垃圾，靠 IV 对齐才让后面每块都对；我们直接切干净）
 *   - AES-128-CBC + PKCS#7，明文是 JSON，图址在 chapter_images 里，明文 https 地址
 * 走 WebCrypto，不用把 48KB 的 crypto-js 拖进 Worker（那才是真正接不进来的原因）。 */
const MY_KEY = new TextEncoder().encode('5V&RoR%Jf@pJPydF');

/** 页面里那串是 JS 字符串字面量：`\u002b`、`\/` 这类转义必须先还原，否则 base64 解出来是错的 */
export function jsUnescape(s) {
  return String(s).replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (m, e) => {
    if (e.length === 5 && e[0] === 'u') return String.fromCharCode(parseInt(e.slice(1), 16));
    if (e.length === 3 && e[0] === 'x') return String.fromCharCode(parseInt(e.slice(1), 16));
    return e === 'n' ? '\n' : e === 'r' ? '\r' : e === 't' ? '\t' : e;
  });
}

/**
 * 漫画鱼章节页 → { images, title }。
 * 密钥/格式一变就整站取不到图，所以这条路径有专门的回归用例（test/rules-manhuayu.test.mjs
 * 里存了一份真实 params）。解不开就当没有图，让上层报「清单是空的」而不是抛个看不懂的
 * DOMException。
 */
export async function parseManhuayuChapter(text) {
  const m = /var\s+params\s*=\s*'((?:[^'\\]|\\.)*)'/.exec(String(text));
  if (!m) return { images: [], title: '' };
  let bin;
  try {
    bin = atob(jsUnescape(m[1]));
  } catch {
    return { images: [], title: '' }; // 不是 base64（下架页/占位页）
  }
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  // IV(16) + 密文；太短说明这句 params 不是图清单（比如下架页的占位）
  if (buf.length < 32) return { images: [], title: '' };
  let plain;
  try {
    const key = await crypto.subtle.importKey('raw', MY_KEY, 'AES-CBC', false, ['decrypt']);
    plain = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: buf.subarray(0, 16) }, key, buf.subarray(16));
  } catch {
    return { images: [], title: '' };
  }
  let j = null;
  try {
    j = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return { images: [], title: '' };
  }
  // 有的章节走本地图（chapter_local_images），chapter_images 为空时退过去
  const list = (j.chapter_images && j.chapter_images.length ? j.chapter_images : j.chapter_local_images) || [];
  return {
    images: list.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u)),
    title: String(j.chapter_title || ''),
  };
}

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
      // 真正给阅读器的章节由 index.js 的 parseWmanhuaComic 用 chaptersApi 覆盖
      chapters: (ctx) =>
        new RegExp(`<a href="/chapter/${escapeRe(ctx.comicId)}-(\\d+)\\.html">([^<]*)</a>`, 'g'),
      pageOrder: 'desc',
      numberer: 'wmhNo',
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
  /* ---------- 漫画鱼：图清单是 AES 密文（见文件顶部 parseManhuayuChapter） ---------- */
  manhuayu: {
    paths: {
      // 作品页就是 /<id>，章节页是 /<id>/<序号>.html
      comic: (id) => `/${id}`,
      chapter: (id, comicId) => `/${comicId}/${id}.html`,
      search: (q) => `/search?q=${encodeURIComponent(q)}`,
      // 首页「最近更新」只有 10 条且不带最新话，/update 有 30 条、卡片结构一样
      recent: '/update',
    },
    comic: {
      title: /<h1 class="name">([^<]+)<\/h1>/,
      // 「GK工坊 图：Blacksad黑猫」——作者和画师挤在同一个 div 里，图标后面才是文字
      author: /<div class="comic_hot"><i[^>]*><\/i>([^<]*)</,
      // 封面是背景图：<div class="comic_cover" style="background-image: url('…/cover/9009.webp')">
      cover: /class="comic_cover" style="background-image: url\('([^']+)'\)/,
      // 只认目录里的 <li>：页面顶部「开始阅读」按钮也指向 /<id>/1.html，
      // 按 <a> 通抓会把它当成第一章（名字还叫「开始阅读」）
      chapters: (ctx) =>
        new RegExp(
          `<li data-chapter_id="\\d+">\\s*<i></i>\\s*<a href="/${escapeRe(ctx.comicId)}/(\\d+)\\.html">([^<]*)</a>`,
          'g'
        ),
      // 目录本身是旧→新，别再翻一遍
      pageOrder: 'asc',
      // 标题是「卷四 18 观山水」「第一条：生祀」，算不出跨卷话号；地址里的数字才是全局序号
      numberer: 'seqNo',
      latest: 'last-chapter',
    },
    chapter: {
      images: ({ text }) => parseManhuayuChapter(text),
    },
    search: {
      item: /<div class="cell comic-item">/,
      require: /class="field-info"/,
      id: /<a href="\/(\d+)">/,
      // 封面是懒加载：真地址在 data-original 上，src 里没有
      cover: /data-original="([^"]+)"/,
      coverMust: /\.(webp|jpg|jpeg|png)/i,
      title: /<h3 class="title">([^<]+)<\/h3>/,
      latest: /<div class="txt">\s*([^<]*?)\s*<\/div>/,
    },
    // /update 和搜索页同一套 comic-item 卡片，直接复用字段正则
    recent: {
      item: /<div class="cell comic-item">/,
      require: /class="field-info"/,
      id: /<a href="\/(\d+)">/,
      cover: /data-original="([^"]+)"/,
      coverMust: /\.(webp|jpg|jpeg|png)/i,
      title: /<h3 class="title">([^<]+)<\/h3>/,
      latest: /<div class="txt">\s*([^<]*?)\s*<\/div>/,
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