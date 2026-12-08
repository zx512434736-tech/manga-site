// 粘地址认源的单测。
// 这段逻辑决定「用户粘一串地址进来，是打开那本书，还是拿 id 去全网搜出一堆不相干结果」，
// 错一次体验就很差（源站换域名、地址少个 .html 都算）。
// 最后一条是「可插拔」的保证：新加的源如果 urlMatch 写错，这条会直接红。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTarget } from '../src/web/addr.js';
import { SOURCES } from '../src/sources.js';
import { RULES } from '../src/rules.js';

test('parseTarget：漫画1234 的地址（带不带 .html 都认）', () => {
  assert.deepEqual(parseTarget('https://m.wmh1234.com/comic/50947.html'), { src: 'wmh1234', id: '50947' });
  assert.deepEqual(parseTarget('https://www.wmh1234.com/comic/50947'), { src: 'wmh1234', id: '50947' });
  // 带尾巴（查询串/锚点）也要认出来
  assert.deepEqual(parseTarget('  https://m.wmh1234.com/comic/50947.html?from=share#top '), {
    src: 'wmh1234',
    id: '50947',
  });
});

test('parseTarget：W漫画的地址', () => {
  assert.deepEqual(parseTarget('https://www.wmanhua.com/comic/623.html'), { src: 'wmanhua', id: '623' });
  assert.deepEqual(parseTarget('www.wmanhua.com/comic/623'), { src: 'wmanhua', id: '623' });
});

test('parseTarget：已下线源的地址要认出来，但不能当关键词搜', () => {
  assert.deepEqual(parseTarget('https://www.kukuc.co/comic/bianjingbo'), { src: 'kukuc', id: 'bianjingbo' });
  assert.deepEqual(parseTarget('https://baozimh123.com/comic/abc_-9'), { src: 'kukuc', id: 'abc_-9' });
});

test('parseTarget：陌生站的 /comic/ 地址只取 id，不猜源', () => {
  assert.deepEqual(parseTarget('https://mihumh.com/comic/856767971029061'), {
    src: '',
    id: '856767971029061',
  });
});

test('parseTarget：裸 id 与普通搜索词', () => {
  assert.deepEqual(parseTarget('856767971029061'), { src: '', id: '856767971029061' });
  // 中文书名里不会只有字母数字，必须落回「当关键词搜」
  assert.equal(parseTarget('边境伯家的十阶恶少'), null);
  assert.equal(parseTarget('one piece'), null);
  assert.equal(parseTarget(''), null);
  assert.equal(parseTarget(null), null);
});

test('可插拔保证：每个源都能把自己 origin 拼出的地址认回去', () => {
  for (const [key, src] of Object.entries(SOURCES)) {
    const rule = RULES[src.kind] || RULES[key];
    assert.ok(rule, `${key} 缺规则`);
    assert.ok(rule.paths && typeof rule.paths.comic === 'function', `${key} 缺 paths.comic`);
    assert.ok(src.urlMatch instanceof RegExp, `${key} 缺 urlMatch，粘地址会认不出`);
    const url = src.origin + rule.paths.comic('12345');
    assert.deepEqual(parseTarget(url), { src: key, id: '12345' }, `${key} 的地址认不回自己：${url}`);
  }
});
