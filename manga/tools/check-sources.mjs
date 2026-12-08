// 来源配置自洽检查：清单只有一份（src/sources.js），但「元数据填了、规则忘了写」
// 只会在用户点进去时才炸，而且报的是「源站没有这一部」这种误导性错误。
// 这里在提交前把三类问题拦住：
//   1. 又有人手写第二份清单（退回前后端不同步的老路）
//   2. 某个源缺规则 / 缺字段，或规则里的 kind 根本没有对应源（下线时忘删）
//   3. 清单没被打进页面（前端拿不到 label，界面会显示成裸 key）
//
// 用法：node tools/check-sources.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCES } from '../src/sources.js';
import { RULES } from '../src/rules.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;
const pass = (msg) => console.log(`PASS ${msg}`);
const fail = (msg) => {
  console.log(`FAIL ${msg}`);
  failed++;
};

/* ---------- 1. 单一真源：两个使用方必须 import，不能又写一份字面量 ---------- */

const CONSUMERS = [
  ['src/index.js', "'./sources.js'"],
  ['src/web/env.js', "'../sources.js'"],
];

for (const [file, spec] of CONSUMERS) {
  const text = readFileSync(join(root, file), 'utf8');
  // 只认「顶层又声明了一个 SOURCES 对象」，避免误伤注释里的字样
  if (/\b(?:const|let|var)\s+SOURCES\s*=\s*\{/.test(text)) {
    fail(`${file} 又手写了一份 SOURCES 字面量，应改为从 src/sources.js 导入`);
  } else if (!text.includes(`from ${spec}`)) {
    fail(`${file} 没有从 src/sources.js 导入来源清单`);
  } else {
    pass(`${file} 使用共享来源清单`);
  }
}

/* ---------- 2. 每个源都要有规则，且规则要能真的跑起来 ---------- */

const usedKinds = new Set();

for (const [key, s] of Object.entries(SOURCES)) {
  const problems = [];
  if (s.key !== key) problems.push(`key 字段「${s.key}」与对象键不一致`);
  if (!s.label) problems.push('缺 label');
  if (!/^https:\/\/[^/]+/.test(String(s.origin || ''))) problems.push(`origin 不是 https 地址（${s.origin}）`);
  if (typeof s.referer !== 'string') problems.push('缺 referer（不需要就写空串）');
  if (!Array.isArray(s.imgHosts) || !s.imgHosts.length) problems.push('imgHosts 为空，图片代理会全部拒掉');
  // 粘地址认源只按这张表逐个试，没填的源粘进来会被当关键词搜（搜出一堆不相干结果）
  if (!(s.urlMatch instanceof RegExp)) problems.push('缺 urlMatch（粘地址认源的正则）');

  const rule = RULES[s.kind] || RULES[s.key];
  if (!rule) {
    problems.push(`rules.js 里没有 kind="${s.kind}" 的规则`);
  } else {
    usedKinds.add(s.kind);
    usedKinds.add(s.key);
    const paths = rule.paths || {};
    if (typeof paths.comic !== 'function') problems.push('规则缺 paths.comic');
    if (typeof paths.chapter !== 'function') problems.push('规则缺 paths.chapter');
    if (s.searchable && typeof paths.search !== 'function') problems.push('声明可搜索但规则缺 paths.search');
    if (!rule.comic || !rule.comic.title) problems.push('规则缺 comic.title');
    // 目录要二次接口的源：钩子成对出现，只写一半会在运行时抛 TypeError
    const hasApi = typeof paths.chaptersApi === 'function';
    const hasHook = typeof rule.comic.parseApi === 'function';
    if (hasApi && !hasHook) problems.push('声明了 paths.chaptersApi 但缺 comic.parseApi 钩子');
    if (hasHook && !hasApi) problems.push('写了 comic.parseApi 钩子但没有 paths.chaptersApi，钩子不会被调用');
    const ch = rule.chapter || {};
    if (!ch.images && !ch.params) problems.push('规则缺 chapter.images / chapter.params，取图时会直接报错');
  }

  if (problems.length) fail(`${key}：${problems.join('；')}`);
  else pass(`${key}（${s.label}）配置完整`);
}

/* ---------- 3. 反向：规则里有、清单里没有的 kind ---------- */
// 下线一个源时最容易漏删规则。留着它不会立刻出问题，但会让 check-rules 继续
// 验证一个已经没人用的源，给人「一切正常」的错觉。

for (const kind of Object.keys(RULES)) {
  if (!usedKinds.has(kind)) fail(`rules.js 里的 "${kind}" 规则没有对应任何源（下线时忘删？）`);
}
if (!failed) pass('没有孤儿规则');

/* ---------- 4. 清单确实被打进了页面 ---------- */
// 前端拿不到 label 时界面会退回显示裸 key（wmh1234），这种降级不明显但很丑。

const html = readFileSync(join(root, 'src/page.html'), 'utf8');
const missing = Object.values(SOURCES).filter((s) => !html.includes(s.label));
if (missing.length) {
  fail(`page.html 里找不到这些源的 label：${missing.map((s) => s.label).join(' / ')}（跑 npm run build）`);
} else {
  pass(`页面里带上了 ${Object.keys(SOURCES).length} 个源的名称`);
}

if (failed) {
  console.log(`\n${failed} 项失败：来源清单与规则不一致，先修好再提交。`);
  process.exit(1);
}
console.log('\n全部通过。');
