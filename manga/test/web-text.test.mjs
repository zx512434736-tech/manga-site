import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortChapters, noFromName } from '../src/web/text.js';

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
