/**
 * 快照解析口径 —— capture.mjs（生成基线）和 check-rules.mjs（比对基线）共用。
 *
 * 单独抽出来的原因：如果两边各写一套取法，基线数字和校验数字可能口径不同，
 * 会出现「刚抓完就跑不过」或者「规则已经坏了但数字对得上」两种假象。
 * 这里只做纯解析，不联网、不读文件。
 */
import { parseSearchByRule, parseWmanhuaChapters } from '../src/rules.js';

const toGlobal = (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');

export function unescLight(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');
}

/** 有捕获组取第 1 组，没有就取整段（与 index.js 的 pick 同义） */
export function pickOne(text, re) {
  if (!re) return '';
  const m = String(text).match(re);
  if (!m) return '';
  return unescLight(m[1] != null ? m[1] : m[0]).trim();
}

/**
 * 列表页（更新榜 / 搜索页）。
 * pairs 是「每条 id 与它自己的标题在同一张卡片里」的校验——只数条数抓不到
 * id 整体错位（历史上栽过：条数正常，点进去全是隔壁的漫画）。
 * scope 用来把校验限定在列表区块内：有的站在别处也用同样的 class。
 */
export function parseList(html, rule, type, scope) {
  const s = type === 'recent' ? rule && rule.recent : rule && rule.search;
  if (!s || !s.item) return { items: [], pairs: true, missing: true };

  const items = parseSearchByRule(html, { search: s });
  let pairs = true;
  if (scope) {
    const body = (String(html).match(new RegExp(scope, 's')) || [html])[0];
    const truth = [...new Set([...body.matchAll(toGlobal(s.id))].map((m) => m[1]))];
    pairs = items.every((it, i) => it.id === truth[i]);
  }
  return { items, pairs, missing: false };
}

/** 详情页：标题、封面、章节链接数、第一条章节 id（供抓章节页用） */
export function parseComic(html, rule, comicId) {
  const r = (rule && rule.comic) || {};
  const title = pickOne(html, r.title);
  const cover = pickOne(html, r.cover);
  let chapters = -1;
  let firstChapterId = '';
  try {
    const linkRe = typeof r.chapters === 'function' ? r.chapters({ comicId, id: comicId }) : r.chapters;
    if (linkRe) {
      const hits = [...String(html).matchAll(toGlobal(linkRe))];
      chapters = hits.length;
      // 页面默认新→旧（pageOrder 默认 desc），第一条是最新一话；
      // 抓哪一话都能验证规则，用第一条即可
      firstChapterId = (hits[0] && hits[0][1]) || '';
    }
  } catch {
    chapters = -1;
  }
  return { title, cover, chapters, firstChapterId };
}

/**
 * 章节页：跑图片钩子。
 * network=true 表示钩子真的去请求了页面（跳转壳那种），离线没法验数量，
 * 只验证「钩子存在且不抛错」。纯字符串拼接的规则可以验到具体张数。
 */
export async function parseChapter(html, rule) {
  const ch = (rule && rule.chapter) || {};
  let network = false;
  const get = async () => {
    network = true;
    return '';
  };
  let images = [];
  let err = '';
  try {
    if (typeof ch.images === 'function') {
      const got = await ch.images({ text: html, get });
      images = Array.isArray(got) ? got : (got && got.images) || [];
    }
  } catch (e) {
    err = String((e && e.message) || e);
  }
  return { images, network, err, title: pickOne(html, ch.title) };
}

/** 目录接口（JSON） */
export function parseChaptersApi(text) {
  return parseWmanhuaChapters(text);
}
