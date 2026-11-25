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
import { RULES, parseSearchByRule } from '../src/rules.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures');

// 列表页：规则名 → 页面类型
const RECENT_CASES = [
  { rule: 'msd', file: 'msd-recent.html', min: 8 },
  { rule: 'ycymh', file: 'ycymh-recent.html', min: 8 },
  { rule: 'wmh1234', file: 'wmh-recent.html', min: 8 },
];

// 详情页：minChapters 取「实际值的一半左右」，源站正常波动不会误报，改版才会掉下来
const COMIC_CASES = [
  { rule: 'msd', file: 'msd-comic.html', comicId: 'exdV9DBRk1', minChapters: 300 },
  { rule: 'ycymh', file: 'ycymh-comic.html', comicId: '418861', minChapters: 100 },
  { rule: 'wmh1234', file: 'wmh1234-comic.html', comicId: '8942', minChapters: 500 },
];

// 章节页：要能取到标题和「图片清单的来源」（AES 参数 / 直链 / 钩子）
const CHAPTER_CASES = [
  { rule: 'msd', file: 'msd-chapter.html' },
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
  ['ycymh 搜索参数', () => {
    const r = RULES.ycymh.paths.searchInit('测试');
    if (!r || r.method !== 'POST') throw new Error('searchInit 没返回 POST 参数');
    const ua = (r.headers || {})['user-agent'] || '';
    if (!/Mobile/i.test(ua)) throw new Error('searchInit 的 UA 不是移动端');
  }],
  ['msd 搜索路径', () => {
    if (!/^\/search\?key=/.test(RULES.msd.paths.search('海贼'))) throw new Error('search 路径异常');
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