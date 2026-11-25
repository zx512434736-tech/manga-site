// 解析规则回归检查：用保存下来的源站页面跑一遍真实规则，源站改版时先在这里报警。
// 用法：node tools/check-rules.mjs
// 规则改了、或源站页面结构变了，重新抓一份 fixtures/<src>-recent.html 即可。
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES, parseSearchByRule } from '../src/rules.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixtures');

// 需要检查的源：规则名 → 页面类型
const CASES = [
  { rule: 'msd', file: 'msd-recent.html', min: 8 },
  { rule: 'ycymh', file: 'ycymh-recent.html', min: 8 },
  { rule: 'tuku', file: 'tuku-recent.html', min: 8 },
  { rule: 'wmh1234', file: 'wmh-recent.html', min: 8 },
  { rule: 'mangabz', file: 'mangabz-recent.html', min: 8 },
];

let failed = 0;

for (const c of CASES) {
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
    console.log(`FAIL ${c.rule}：${problems.join('；')}`);
    failed++;
  } else {
    console.log(`PASS ${c.rule}：${items.length} 条，示例「${items[0].title}」`);
  }
}

if (failed) {
  console.log(`\n${failed} 个源失败：源站可能改版了，检查 src/rules.js。`);
  process.exit(1);
}
console.log('\n全部通过。');
