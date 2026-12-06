// 解析规则回归检查：用仓库里的源站页面快照跑一遍真实规则。
//
// 以前用例表和阈值（min 8 / minChapters 500 / expectImages 50）都是手写的经验值，
// 加一个源要照着抄一份、还得试半天。现在快照和期望值都由 tools/capture.mjs 生成
// （tools/fixtures/baseline.json），这里只做比对：
//   - 期望值是「这份冻结快照应该解析出什么」，所以可以精确比对，不需要留余量
//   - 解析结果变了 = 规则坏了（源站改版或正则写错），直接 FAIL
//   - 快照文件缺失 = 基线里有、文件没了，也 FAIL（下线源要把两边一起删）
//
// 用法：node tools/check-rules.mjs
// 快照怎么更新：npm run capture -- <源key>，然后重跑这个。
import { readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCES } from '../src/sources.js';
import { RULES } from '../src/rules.js';
import { parseList, parseComic, parseChapter, parseChaptersApi } from './fixture-parse.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = join(root, 'tools', 'fixtures');
const baselineFile = join(fixtureDir, 'baseline.json');

let failed = 0;
const pass = (msg) => console.log(`PASS ${msg}`);
const fail = (msg) => {
  console.log(`FAIL ${msg}`);
  failed++;
};

/* ---------- 1. 冒烟：规则里的动态部分必须能在纯 Node 里跑通 ---------- */
// 之前 rules.js 引用了 index.js 的局部常量 MOBILE_UA，只有真调用才报 ReferenceError，
// 语法检查和快照解析都发现不了，界面上表现为「这个源搜索永远失败」。

for (const [key, src] of Object.entries(SOURCES)) {
  const rule = RULES[src.kind] || RULES[src.key];
  if (!rule) continue; // 缺规则由 check-sources 报，这里不重复

  const p = rule.paths || {};
  const probes = [
    ['comic', () => p.comic && p.comic('1')],
    ['chapter', () => p.chapter && p.chapter('2', '1')],
    ...(src.searchable ? [['search', () => p.search && p.search('测试')]] : []),
  ];

  for (const [name, fn] of probes) {
    try {
      const u = fn();
      if (typeof u !== 'string' || !u.startsWith('/')) throw new Error(`拼出了 ${JSON.stringify(u)}`);
      pass(`${key} paths.${name}  → ${u}`);
    } catch (e) {
      fail(`${key} paths.${name}：${e.message}`);
    }
  }
}

/* ---------- 2. 快照回归 ---------- */

let baseline = {};
try {
  baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
} catch {
  fail(`读不到 baseline.json，先跑 npm run capture -- <源key>`);
}

for (const [file, exp] of Object.entries(baseline)) {
  const p = join(fixtureDir, file);
  if (!existsSync(p)) {
    fail(`${file}：基线里有这条，但快照文件不存在（下线源记得把基线一起删）`);
    continue;
  }
  const rule = RULES[exp.rule];
  if (!rule) {
    fail(`${file}：rules.js 里没有 "${exp.rule}" 规则`);
    continue;
  }
  if (!exp.expect) {
    fail(`${file}：基线里没有期望值，跑 npm run capture -- ${exp.rule} 生成`);
    continue;
  }

  const raw = await readFile(p, 'utf8');
  const e = exp.expect;
  const problems = [];

  if (exp.type === 'recent' || exp.type === 'search') {
    const label = exp.type === 'recent' ? '更新榜' : '搜索页';
    const r = parseList(raw, rule, exp.type, exp.scope);
    if (r.missing) {
      problems.push(`规则里没有 ${exp.type} 节点`);
    } else {
      if (r.items.length !== e.count) problems.push(`解析出 ${r.items.length} 条，基线是 ${e.count} 条`);
      const noId = r.items.filter((x) => !x.id).length;
      const noTitle = r.items.filter((x) => !x.title).length;
      if (noId) problems.push(`${noId} 条缺 id`);
      if (noTitle) problems.push(`${noTitle} 条缺 title`);
      const noCover = r.items.filter((x) => !x.cover).length;
      if (noCover > Math.max(1, Math.floor(r.items.length * 0.2))) {
        problems.push(`${noCover}/${r.items.length} 条缺封面`);
      }
      // 配对检查：条数正常但 id 整体错位（href 在切点之前，按 class 切卡会切到上一条）
      if (!r.pairs) problems.push('id 与标题错位（切卡片的位置不对）');
      if (e.sample && r.items[0] && r.items[0].title !== e.sample) {
        problems.push(`首条变成「${r.items[0].title}」，基线是「${e.sample}」`);
      }
    }
    if (problems.length) fail(`${label} ${file}：${problems.join('；')}`);
    else pass(`${label} ${file}：${r.items.length} 条，首条「${r.items[0] && r.items[0].title}」`);
    continue;
  }

  if (exp.type === 'comic') {
    const r = parseComic(raw, rule, exp.comicId);
    if (!r.title) problems.push('取不到标题');
    if (!r.cover) problems.push('取不到封面');
    if (r.chapters < 0) problems.push('章节正则抛错');
    else if (r.chapters !== e.chapters) problems.push(`抓到 ${r.chapters} 话，基线是 ${e.chapters} 话`);
    if (e.title && r.title !== e.title) problems.push(`标题变成「${r.title}」，基线是「${e.title}」`);
    if (problems.length) fail(`详情页 ${file}：${problems.join('；')}`);
    else pass(`详情页 ${file}：「${r.title}」${r.chapters} 话`);
    continue;
  }

  if (exp.type === 'chapter') {
    const r = await parseChapter(raw, rule);
    if (r.err) problems.push(`图片钩子抛错：${r.err}`);
    if (!e.network) {
      if (r.images.length !== e.images) problems.push(`拼出 ${r.images.length} 张，基线是 ${e.images} 张`);
      if (e.first && r.images[0] !== e.first) problems.push(`首张变成 ${r.images[0]}`);
    }
    if (problems.length) fail(`章节页 ${file}：${problems.join('；')}`);
    else pass(`章节页 ${file}${e.network ? '（跳转壳，只验钩子）' : `：${r.images.length} 张`}`);
    continue;
  }

  if (exp.type === 'chaptersApi') {
    const r = parseChaptersApi(raw);
    if (r.count !== e.count) problems.push(`接口返回 ${r.count} 话，基线是 ${e.count} 话`);
    if (r.chapters.length !== e.chapters) problems.push(`过滤后剩 ${r.chapters.length} 话，基线是 ${e.chapters} 话`);
    // 顺序必须是旧→新，否则阅读器会把「最新话」当成第 1 话
    const first = r.chapters[0] || {};
    const last = r.chapters[r.chapters.length - 1] || {};
    if (!(first.id && last.id) || Number(first.id) > Number(last.id)) problems.push('章节顺序不是旧→新');
    if (e.first && first.name !== e.first) problems.push(`首话变成「${first.name}」`);
    if (e.last && last.name !== e.last) problems.push(`末话变成「${last.name}」`);
    const noNo = r.chapters.filter((x) => x.no == null).length;
    if (noNo !== e.noNo) problems.push(`无话号条目 ${noNo} 条，基线是 ${e.noNo} 条`);
    const junk = r.chapters.filter((x) => /公告|通知|休更|休刊|停更|请假/.test(x.name));
    if (junk.length) problems.push(`还有 ${junk.length} 条公告没被过滤（例如「${junk[0].name}」）`);
    if (problems.length) fail(`目录接口 ${file}：${problems.join('；')}`);
    else pass(`目录接口 ${file}：${r.count} 话，首「${first.name}」末「${last.name}」`);
    continue;
  }

  fail(`${file}：不认识的类型 "${exp.type}"`);
}

/* ---------- 3. 反向：快照在、基线里没有 ---------- */
// 抓了新快照却忘了写进基线，这份快照就永远不会被回归——静默失效比报错更糟。

try {
  const files = await readdir(fixtureDir);
  const orphans = files.filter(
    (f) => /\.(html|json)$/.test(f) && f !== 'baseline.json' && !baseline[f]
  );
  for (const f of orphans) fail(`${f} 没有对应的基线条目，这份快照不会被回归（跑 npm run capture -- --baseline 或删掉）`);
} catch {}

if (failed) {
  console.log(`\n${failed} 项失败。如果确认是源站改版：改 rules.js 后跑`);
  console.log('  npm run capture -- <源key>   重新抓快照并更新基线');
  process.exit(1);
}
console.log('\n全部通过。');
