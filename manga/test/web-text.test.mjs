import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortChapters, noFromName, unitOf, unitDetail, chNo, jumpTarget } from '../src/web/text.js';

test('sortChapters：按话号排，源站把一话塞在末尾也能归位', () => {
  // 漫画1234 的真实情况：目录末尾多出一条「第97话 第二季首话」
  const list = [
    { id: 'a', name: '第1话', no: 1 },
    { id: 'b', name: '第147话', no: 147 },
    { id: 'c', name: '第97话', no: 97 },
    { id: 'd', name: '第97话 第二季首话', no: 97 },
  ];
  assert.deepEqual(sortChapters(list).map((c) => c.name), [
    '第1话',
    '第97话',
    '第97话 第二季首话',
    '第147话',
  ]);
});

test('sortChapters：没有话号的条目跟着它前面那一话，不扔到最前也不丢', () => {
  const list = [
    { id: 'p', name: '预告', no: null },
    { id: 's', name: '设定图', no: null },
    { id: 'a', name: '第48话', no: 48 },
    { id: 'x', name: '番外 后记', no: null },
    { id: 'b', name: '第49话', no: 49 },
  ];
  assert.deepEqual(sortChapters(list).map((c) => c.name), [
    '预告',
    '设定图',
    '第48话',
    '番外 后记',
    '第49话',
  ]);
});

test('sortChapters：缺 no 字段时按名字解析，排完是幂等的', () => {
  const list = [
    { id: 'b', name: '第2话' },
    { id: 'a', name: '第1话' },
  ];
  const once = sortChapters(list);
  assert.deepEqual(once.map((c) => c.name), ['第1话', '第2话']);
  assert.deepEqual(sortChapters(once).map((c) => c.name), ['第1话', '第2话']);
  assert.equal(noFromName('第97话 第二季首话'), 97);
});

/* ---------------- 目录计数口径（卷 / 话 / 项） ---------------- */

test('unitOf：连载制目录按「话」', () => {
  // 线上真实：星甲魂将传，444 条里两条无号 + 442 条「NNN话」
  const chs = [{ name: '预告' }, { name: '001话 最后一战' }, { name: '413 幽冥晋域' }];
  assert.equal(unitOf(chs), '话');
});

test('unitOf：整卷打包的目录按「卷」', () => {
  assert.equal(unitOf([{ name: '1卷' }, { name: '2卷' }, { name: '405卷' }]), '卷');
});

test('unitOf：简体繁体卷册都认', () => {
  assert.equal(unitOf([{ name: '第1卷' }, { name: '第2卷' }]), '卷');
  assert.equal(unitOf([{ name: '第1冊' }, { name: '第2冊' }]), '卷');
  assert.equal(unitOf([{ name: '第一話' }, { name: '第二話' }]), '话');
});

test('unitOf：卷和话混在一起算「项」，并给出构成', () => {
  // 线上真实：W漫画《海贼王》前 105 条「1卷…105卷」，后 300 条「901话…1200话」
  const chs = [];
  for (let i = 1; i <= 105; i++) chs.push({ name: i + '卷' });
  for (let i = 901; i <= 1200; i++) chs.push({ name: i + '话' });
  assert.equal(unitOf(chs), '项');
  assert.equal(unitDetail(chs), '105 卷 + 300 话');
  assert.equal(chs.length, 405);
});

test('unitDetail：单一目录不给构成说明', () => {
  assert.equal(unitDetail([{ name: '1卷' }, { name: '2卷' }, { name: '3卷' }]), '');
  assert.equal(unitDetail([{ name: '第1话' }]), '');
});

test('unitOf：零星几条不算混合（番外/设定图不该把口径带偏）', () => {
  const chs = [{ name: '预告' }, { name: '001话' }, { name: '002话' }, { name: '002话 番外' }];
  assert.equal(unitOf(chs), '话');
  assert.equal(unitDetail(chs), '');
});

test('unitOf：一条都对不上按「话」，不写成「0 卷」', () => {
  assert.equal(unitOf([{ name: '预告' }, { name: '设定图' }]), '话');
  assert.equal(unitOf([]), '话');
  assert.equal(unitOf(undefined), '话');
  assert.equal(unitOf([{}]), '话');
});

/* ---------------- 跳到第 N 话 ---------------- */

test('chNo：源站给了 no 就用 no', () => {
  assert.equal(chNo({ no: 42, name: '第43话 标题' }), 42);
  assert.equal(chNo({ no: 0, name: '序章' }), 0);
});

test('chNo：没 no 时从名字里取，卷制目录也认得出数字', () => {
  assert.equal(chNo({ no: null, name: '第1200话 大秘宝' }), 1200);
  assert.equal(chNo({ no: null, name: '105卷' }), 105);
  assert.equal(chNo({ no: undefined, name: '番外 2 篇' }), 9002);
  assert.equal(chNo({ name: '预告' }), null);
  assert.equal(chNo(), null);
});

test('jumpTarget：话号恰好存在就落到那一话', () => {
  const chs = [{ id: 'a', no: 1, name: '第1话' }, { id: 'b', no: 2, name: '第2话' }, { id: 'c', no: 3, name: '第3话' }];
  assert.equal(jumpTarget(chs, 2).id, 'b');
  assert.equal(jumpTarget(chs, '3').id, 'c');
});

test('jumpTarget：跳到一个不存在的号，落到比它大的最近一话', () => {
  const chs = [{ id: 'a', no: 1, name: '第1话' }, { id: 'c', no: 7, name: '第7话' }, { id: 'd', no: 9, name: '第9话' }];
  assert.equal(jumpTarget(chs, 5).id, 'c');
  assert.equal(jumpTarget(chs, 8).id, 'd');
});

test('jumpTarget：混合目录里 105 卷之后是 901 话，跳 200 落到 901 话', () => {
  const chs = [];
  for (let i = 1; i <= 105; i++) chs.push({ id: 'v' + i, no: null, name: i + '卷' });
  for (let i = 901; i <= 910; i++) chs.push({ id: 'c' + i, no: null, name: i + '话' });
  assert.equal(jumpTarget(chs, 60).name, '60卷');
  assert.equal(jumpTarget(chs, 200).name, '901话');
});

test('jumpTarget：超过最后一话或输入无意义时返回 null', () => {
  const chs = [{ id: 'a', no: 1, name: '第1话' }, { id: 'b', no: 2, name: '第2话' }];
  assert.equal(jumpTarget(chs, 99), null);
  assert.equal(jumpTarget(chs, 0), null);
  assert.equal(jumpTarget(chs, ''), null);
  assert.equal(jumpTarget(chs, 'abc'), null);
  assert.equal(jumpTarget([], 1), null);
});
