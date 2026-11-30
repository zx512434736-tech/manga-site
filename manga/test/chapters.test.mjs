// 章节号解析与目录清洗的单测。
// 这些函数同时被三个源共用，改一处影响全部目录，所以每条规则都锁一个断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cnToNum, chapNo, cleanChapters, makeNumberer } from '../src/chapters.js';
import { RULES } from '../src/rules.js';

test('cnToNum：阿拉伯数字原样返回', () => {
  assert.equal(cnToNum('123'), 123);
  assert.equal(cnToNum('0'), 0);
});

test('cnToNum：中文数字', () => {
  assert.equal(cnToNum('十'), 10);
  assert.equal(cnToNum('十二'), 12);
  assert.equal(cnToNum('二十'), 20);
  assert.equal(cnToNum('九十九'), 99);
  assert.equal(cnToNum('一百二十三'), 123);
  assert.equal(cnToNum('两百'), 200);
  assert.equal(cnToNum('三千'), 3000);
});

test('cnToNum：纯「零」返回 null（0 话等于没有话号）', () => {
  assert.equal(cnToNum('零'), null);
});

test('chapNo：第N话/章/回/期/节/卷', () => {
  assert.equal(chapNo('第1话'), 1);
  assert.equal(chapNo('第 12 章'), 12);
  assert.equal(chapNo('第9回 特别篇'), 9);
  assert.equal(chapNo('第1卷'), 1);
});

test('chapNo：小数话号（第71.5话）不能丢', () => {
  assert.equal(chapNo('第71.5话'), 71.5);
});

test('chapNo：中文话号', () => {
  assert.equal(chapNo('第一百二十三话'), 123);
  assert.equal(chapNo('第两百话'), 200);
  assert.equal(chapNo('第三千话'), 3000);
});

test('chapNo：番外排在正文之后（9000 + N）', () => {
  assert.equal(chapNo('番外1'), 9001);
  assert.equal(chapNo('番外十'), 9010);
  assert.equal(chapNo('番外'), null);
});

test('chapNo：只有数字前缀的标题', () => {
  assert.equal(chapNo('12 标题'), 12);
  assert.equal(chapNo('12.标题'), 12);
});

test('chapNo：序章当成第 0 话，完结当成最后一话', () => {
  assert.equal(chapNo('序章'), 0);
  assert.equal(chapNo('楔子'), 0);
  assert.equal(chapNo('完结'), 99999);
  assert.equal(chapNo('大结局'), 99999);
  assert.equal(chapNo('終章'), 99999);
});

test('chapNo：公告类不算话号', () => {
  assert.equal(chapNo('公告：本周停更'), null);
  assert.equal(chapNo('第零话'), null);
});

test('cleanChapters：重复上传合并成一条，alt 最多 3 个 id', () => {
  const out = cleanChapters([
    { id: 'a1', name: '第1话 开始' },
    { id: 'a2', name: '第1话 开始' },
    { id: 'a3', name: '第1话 开始' },
    { id: 'a4', name: '第1话 开始' },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'a1');
  assert.deepEqual(out[0].alt, ['a2', 'a3']); // 主 id + 2 个候选 = 最多 3 份
  assert.equal(out[0].no, 1);
});

test('cleanChapters：同话号但副标题完全不同 → 两条都保留', () => {
  const out = cleanChapters([
    { id: 'b1', name: '第5话 甲' },
    { id: 'b2', name: '第5话 乙' },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((c) => c.no), [5, 5]);
});

test('cleanChapters：一条只是「第9话」，另一条带副标题 → 同一话', () => {
  const out = cleanChapters([
    { id: 'f1', name: '第9话' },
    { id: 'f2', name: '第9话 将会遇见的人们（第一季完结）' },
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].alt, ['f2']);
});

test('cleanChapters：HTML 实体不算不同标题', () => {
  const out = cleanChapters([
    { id: 'e1', name: '第3话 A&#92;B' },
    { id: 'e2', name: '第3话 A\\B' },
  ]);
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].alt, ['e2']);
});

test('cleanChapters：没有话号的条目插在所属话之后，不丢内容', () => {
  const out = cleanChapters([
    { id: 'c1', name: '第1话' },
    { id: 'c2', name: '后记' },
    { id: 'c3', name: '第2话' },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['c1', 'c2', 'c3']);
  assert.equal(out[1].no, null);
});

test('cleanChapters：出现在最前面的无号条目排最前（通常是预告）', () => {
  const out = cleanChapters([
    { id: 'd1', name: '预告' },
    { id: 'd2', name: '第1话' },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['d1', 'd2']);
  assert.equal(out[0].no, null);
});

test('cleanChapters：按话号升序输出', () => {
  const out = cleanChapters([
    { id: 'x3', name: '第3话' },
    { id: 'x1', name: '第1话' },
    { id: 'x2', name: '第2话' },
  ]);
  assert.deepEqual(out.map((c) => c.no), [1, 2, 3]);
});

test('makeNumberer：不传 kind 时就是 chapNo', () => {
  assert.equal(makeNumberer(undefined, []), chapNo);
  assert.equal(makeNumberer('other', [])('第5话'), 5);
});

test('makeNumberer：异次元卷号换算成全局话号', () => {
  const names = [
    '第411话 第三卷 95 君王们的下落', // 锚点：卷3 的 95 对应全局 411
    '卷三 177 标题',                  // 316 偏移 → 493
    '卷三 178 标题',                  // 494
    '第99话 独立',                    // 直接给话号
    '番外1',                          // 不是卷号，也不带第N话 → null
  ];
  const no = makeNumberer('ycymhVol', names);
  assert.equal(no(names[0]), 411);
  assert.equal(no(names[1]), 493);
  assert.equal(no(names[2]), 494);
  assert.equal(no(names[3]), 99);
  assert.equal(no(names[4]), null);
});

test('makeNumberer：公告类条目在异次元也要过滤', () => {
  const no = makeNumberer('ycymhVol', ['第100话 正文', '公告：本周停更']);
  assert.equal(no('公告：本周停更'), null);
});

test('cleanChapters 配 ycymh 的 numberer：换算后按全局话号排序', () => {
  const names = ['卷三 177 标题', '第411话 第三卷 95 君王们的下落'];
  const no = makeNumberer('ycymhVol', names);
  const out = cleanChapters([{ id: 'g1', name: names[0] }, { id: 'g2', name: names[1] }], 3, no);
  assert.deepEqual(out.map((c) => c.no), [411, 493]);
});

test('真实目录 fixture：清洗后话号单调不减、alt 不超过上限', () => {
  const html = readFileSync(new URL('../tools/fixtures/msd-comic.html', import.meta.url), 'utf8');
  const r = RULES.msd.comic;
  const re = new RegExp(
    typeof r.chapters === 'function' ? r.chapters({ comicId: 'x' }).source : r.chapters.source,
    'g'
  );
  const entries = [];
  const seen = new Set();
  for (const m of html.matchAll(re)) {
    if (!m[1] || seen.has(m[1])) continue;
    seen.add(m[1]);
    entries.push({ id: m[1], name: String(m[2] || '').trim() });
  }
  const out = cleanChapters(r.pageOrder === 'asc' ? entries : entries.slice().reverse());
  assert.ok(out.length > 400, `清洗后应有 400 话以上，实际 ${out.length}`);
  assert.ok(out.every((c) => c.alt.length <= 2));
  let last = -Infinity;
  for (const c of out) {
    if (c.no == null) continue;
    assert.ok(c.no >= last, `话号倒退：${last} → ${c.no}`);
    last = c.no;
  }
});