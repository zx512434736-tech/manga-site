// 解析规则回归检查：用保存下来的源站页面跑一遍真实规则，源站改版时先在这里报警。
// 用法：node tools/check-rules.mjs
//
// 覆盖三层，越往下越容易坏：
//   1. 冒烟：规则里的动态部分（paths / searchInit）能在纯 Node 里跑通
//   2. 列表页：搜索同模板的「最近更新」卡片
//   3. 详情页 + 章节页：标题、章数、加密参数——源站改版通常先从这两层烂掉
//
// fixture 怎么更新：见 tools/fixtures/README.md
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES, parseSearchByRule, parseWmanhuaChapters } from '../src/rules.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures');

// 列表页：规则名 → 页面类型
// pairCheck：额外校验「每条 id 与它自己的标题在同一张卡片里」——只数条数/看字段非空
// 抓不到 id 整体错位（历史上栽过一次：条数正常，但点进去全是隔壁的漫画）
const RECENT_CASES = [
  { rule: 'wmh1234', file: 'wmh-recent.html', min: 8, pairCheck: true },
  // W漫画首页那块「最近更新」固定 12 条，掉到 8 以下基本就是改版了。
  // scope 限定在「最近更新」区块：「热门漫画」「本周排行」也用 class="comic-cover"，
  // 不限定的话全文档扫 id 会从热门区开始，配对检查必然误报
  { rule: 'wmanhua', file: 'wmanhua-recent.html', min: 8, pairCheck: true, scope: /<h2 id="latest-title">[\s\S]*/ },
];

// 详情页：minChapters 取「实际值的一半左右」，源站正常波动不会误报，改版才会掉下来
const COMIC_CASES = [
  { rule: 'wmh1234', file: 'wmh1234-comic.html', comicId: '8942', minChapters: 500 },
  // W漫画的详情页只嵌最新 12 话，真正的目录走接口（见下面 2d 的 JSON 用例）
  { rule: 'wmanhua', file: 'wmanhua-comic.html', comicId: '623', minChapters: 8 },
];

// 章节页：要能取到标题和「图片清单的来源」（取图钩子）
const CHAPTER_CASES = [
  // W漫画的取图钩子是纯字符串拼接（不联网），可以直接跑一遍数张数
  { rule: 'wmanhua', file: 'wmanhua-chapter.html', expectImages: 50 },
];

let failed = 0;

/* ---------- 小的解析工具（跟 index.js 的 parseComicByRule 保持同样的取法）---------- */

const toGlobal = (re) => new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');

/** 有捕获组取第 1 组，没有就取整段（与 index.js 的 pick 同义） */
function pickOne(text, re) {
  if (!re) return '';
  const m = String(text).match(re);
  if (!m) return '';
  return unescLight(m[1] != null ? m[1] : m[0]).trim();
}

function unescLight(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&');
}

// 冒烟：规则里的「动态部分」必须在纯 Node 环境能跑通。
// 之前 rules.js 引用了 index.js 的局部常量 MOBILE_UA，只有真调用才报 ReferenceError，
// 语法检查和 fixture 解析都发现不了，界面上表现为「这个源搜索永远失败」。
const SMOKE = [
  ['W漫画章节路径', () => {
    const u = RULES.wmanhua.paths.chapter('1058025', '623');
    if (u !== '/chapter/623-1058025.html') throw new Error('章节路径拼成了 ' + u);
  }],
  ['漫画1234 章节路径（要带漫画 id）', () => {
    const u = RULES.wmh1234.paths.chapter('123', '8942');
    if (u !== '/comic/8942/123.html') throw new Error('章节路径拼成了 ' + u);
  }],
];

for (const [label, fn] of SMOKE) {
  try {
    fn();
    console.log(`PASS ${label}`);
  } catch (e) {
    console.log(`FAIL ${label}：${e.message}`);
    failed++;
  }
}

/* ---------- 1. 列表页 ---------- */

for (const c of RECENT_CASES) {
  const file = path.join(fixtureDir, c.file);
  if (!existsSync(file)) {
    console.log(`SKIP ${c.file}（没有 fixture）`);
    continue;
  }
  const html = await readFile(file, 'utf8');
  const rule = RULES[c.rule];
  if (!rule || !rule.recent) {
    console.log(`FAIL ${c.rule}：规则里没有 recent 节点`);
    failed++;
    continue;
  }
  const items = parseSearchByRule(html, { search: rule.recent });
  const noId = items.filter((x) => !x.id);
  const noTitle = items.filter((x) => !x.title);
  // 源站偶尔有「空封面」的条目（图就是 empty.png 占位），所以封面只要求绝大多数有
  const noCover = items.filter((x) => !x.cover);
  const problems = [];
  if (items.length < c.min) problems.push(`只解析出 ${items.length} 条（期望 ≥ ${c.min}）`);
  if (noId.length) problems.push(`${noId.length} 条缺 id`);
  if (noTitle.length) problems.push(`${noTitle.length} 条缺 title`);
  if (noCover.length > Math.max(1, Math.floor(items.length * 0.2))) {
    problems.push(`${noCover.length}/${items.length} 条缺封面`);
  }
  // 配对检查：解析出来的 id 顺序必须和「按 id 正则扫出来的文档顺序」一致。
  // 曾经踩过：卡片是 <a href="/manga/x" class="slicarda">，href 在切点之前，按 class 切卡
  // 会把 href 切到上一块 —— 条数看着正常、点进去全是隔壁的漫画（id 整体错位成下一条）。
  // 只数条数、看字段是否为空是抓不到这种错的。
  if (c.pairCheck) {
    // 只扫本区块：有的站（W漫画）在列表区之外也用同样的 class，全文档扫会从别处开始
    const body = c.scope ? (html.match(c.scope) || [html])[0] : html;
    const g = new RegExp(rule.recent.id.source, rule.recent.id.flags.includes('g') ? rule.recent.id.flags : 'g');
    // 同一张卡片里 id 可能出现两次（链接 + 图片包裹），按解析器同样的规则去重
    const truth = [...new Set([...body.matchAll(g)].map((m) => m[1]))];
    const off = items.findIndex((it, i) => it.id !== truth[i]);
    if (off >= 0) {
      problems.push(
        `第 ${off + 1} 条的 id 错位：解析出「${items[off].id}」，页面顺序应为「${truth[off] || '（无）'}」`
      );
    }
  }
  if (problems.length) {
    console.log(`FAIL ${c.rule} 列表页：${problems.join('；')}`);
    failed++;
  } else {
    console.log(`PASS ${c.rule} 列表页：${items.length} 条，示例「${items[0].title}」`);
  }
}

/* ---------- 2. 详情页（标题 + 章数） ---------- */

for (const c of COMIC_CASES) {
  const file = path.join(fixtureDir, c.file);
  if (!existsSync(file)) {
    console.log(`SKIP ${c.file}（没有 fixture）`);
    continue;
  }
  const html = await readFile(file, 'utf8');
  const rule = RULES[c.rule];
  const r = (rule && rule.comic) || {};

  const title = pickOne(html, r.title);
  const cover = pickOne(html, r.cover);
  let count = 0;
  try {
    const linkRe = typeof r.chapters === 'function' ? r.chapters({ comicId: c.comicId, id: c.comicId }) : r.chapters;
    if (linkRe) count = [...html.matchAll(toGlobal(linkRe))].length;
  } catch (e) {
    count = -1;
  }

  const problems = [];
  if (!title) problems.push('取不到标题');
  if (!cover) problems.push('取不到封面');
  if (count < 0) problems.push('章节正则抛错');
  else if (count < c.minChapters) problems.push(`只抓到 ${count} 话（期望 ≥ ${c.minChapters}）`);

  if (problems.length) {
    console.log(`FAIL ${c.rule} 详情页：${problems.join('；')}`);
    failed++;
  } else {
    console.log(`PASS ${c.rule} 详情页：「${title}」${count} 话`);
  }
}

/* ---------- 2c. 搜索页：能出结果，且 id / 封面都取得到 ---------- */

const SEARCH_CASES = [
  { rule: 'wmanhua', file: 'wmanhua-search.html', min: 20 },
];

for (const c of SEARCH_CASES) {
  const file = path.join(fixtureDir, c.file);
  if (!existsSync(file)) {
    console.log(`SKIP ${c.file}（没有 fixture）`);
    continue;
  }
  const html = await readFile(file, 'utf8');
  const items = parseSearchByRule(html, { search: RULES[c.rule].search });
  const bad = [];
  if (items.length < c.min) bad.push(`只解析出 ${items.length} 条（期望 ≥ ${c.min}）`);
  const noCover = (items[0] && !items[0].cover) ? 1 : 0;
  if (noCover) bad.push('首条没有封面');
  if (bad.length) {
    console.log(`FAIL ${c.rule} 搜索页：${bad.join('；')}`);
    failed++;
  } else {
    console.log(`PASS ${c.rule} 搜索页：${items.length} 条，示例「${items[0].title}」`);
  }
}

/* ---------- 2d. 目录接口（只有 W漫画走这条：POST /comic/<id> 返回 JSON） ---------- */

const CHAPTER_API_CASES = [
  { rule: 'wmanhua', file: 'wmanhua-chapters.json', comicId: '623', minChapters: 400 },
];

for (const c of CHAPTER_API_CASES) {
  const file = path.join(fixtureDir, c.file);
  if (!existsSync(file)) {
    console.log(`SKIP ${c.file}（没有 fixture）`);
    continue;
  }
  const raw = await readFile(file, 'utf8');
  const got = parseWmanhuaChapters(raw);
  const problems = [];
  if (got.count < c.minChapters) problems.push(`只解析出 ${got.count} 话（期望 ≥ ${c.minChapters}）`);
  // 顺序必须是旧→新，否则阅读器会把「最新话」当成第 1 话
  const first = got.chapters[0] || {};
  const last = got.chapters[got.chapters.length - 1] || {};
  if (!(first.id && last.id) || Number(first.id) > Number(last.id)) {
    problems.push('章节顺序不是旧→新（首条 id 大于末条）');
  }
  // 每条都要有话号，否则续读定位会整本丢失；只允许预告/设定图/小剧场/番外这类没号的真内容
  const noNo = got.chapters.filter((x) => x.no == null).length;
  if (noNo > 20) problems.push(`${noNo} 条没有话号（期望 ≤ 20，只允许预告/设定图/番外这类）`);
  // 通知类占位条目（休更公告、加更通知）应该已经被过滤掉
  const junk = got.chapters.filter((x) => /公告|通知|休更|休刊|停更|请假/.test(x.name));
  if (junk.length) problems.push(`还有 ${junk.length} 条公告没被过滤（例如「${junk[0].name}」）`);
  if (problems.length) {
    console.log(`FAIL ${c.rule} 目录接口：${problems.join('；')}`);
    failed++;
  } else {
    console.log(`PASS ${c.rule} 目录接口：${got.count} 话，首「${first.name}」末「${last.name}」`);
  }
}

/* ---------- 3. 章节页（标题 + 取图来源） ---------- */

for (const c of CHAPTER_CASES) {
  const file = path.join(fixtureDir, c.file);
  if (!existsSync(file)) {
    console.log(`SKIP ${c.file}（没有 fixture）`);
    continue;
  }
  const html = await readFile(file, 'utf8');
  const rule = RULES[c.rule] || {};
  const ch = rule.chapter || {};

  const problems = [];
  if (!ch.title && !ch.titleFromDoc) problems.push('规则里没有 title / titleFromDoc');
  // 走 AES 参数的源：必须能抓到 params，这是取图的唯一入口
  if (ch.params) {
    const raw = html.match(ch.params);
    if (!raw || !raw[1] || raw[1].length < 100) problems.push('取不到图片清单的加密参数');
  } else if (typeof ch.images !== 'function') {
    problems.push('既没有 params 也没有 images 钩子');
  }

  // 钩子能在纯 Node 里跑（不联网的那种）就真跑一遍：只看「钩子存在」抓不到拼图逻辑坏掉
  if (c.expectImages && typeof ch.images === 'function') {
    try {
      const got = await ch.images({ text: html, get: async () => '' });
      const list = Array.isArray(got) ? got : (got && got.images) || [];
      if (list.length < c.expectImages) {
        problems.push(`图片钩子只拼出 ${list.length} 张（期望 ≥ ${c.expectImages}）`);
      } else if (!/^https:\/\/image\d*\.wmanhua\.com\/mh\/[a-f0-9]+\/[^/]+\/1\.webp$/.test(list[0])) {
        problems.push(`首张地址形状不对：${list[0]}`);
      }
    } catch (e) {
      problems.push('图片钩子抛错：' + e.message);
    }
  }

  if (problems.length) {
    console.log(`FAIL ${c.rule} 章节页：${problems.join('；')}`);
    failed++;
  } else {
    console.log(`PASS ${c.rule} 章节页`);
  }
}

if (failed) {
  console.log(`\n${failed} 项失败：源站可能改版了，检查 src/rules.js。`);
  process.exit(1);
}
console.log('\n全部通过。');