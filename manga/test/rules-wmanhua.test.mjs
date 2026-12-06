import test from 'node:test';
import assert from 'node:assert/strict';
import { RULES } from '../src/rules.js';

/* W漫画的章节图片地址是页面里明文拼出来的：
 *   var imgBaseUrl = '…/mh/<hash>/' + ('<uuid>' || '<章节名>') + '/'
 * 早期章节（预告、设定图、前几十话）没有 uuid，源站自己走 `||` 右边用章节名当目录。
 * 这里锁住两条分支，免得哪天又退回「uuid 为空就报空」。 */
const images = (html) => RULES.wmanhua.chapter.images({ text: html });

const page = (pages, base, uuid, name) =>
  `var totalPages = parseInt('${pages}');\nvar imgBaseUrl = '${base}' + ('${uuid}' || '${name}') + '/';`;

test('wmanhua 章节：有 uuid 时用 uuid 拼目录', async () => {
  const out = await images(page(3, 'https://image4.wmanhua.com/mh/abc/', '3de2798a-a0fe', '413 幽冥晋域'));
  assert.deepEqual(out, [
    'https://image4.wmanhua.com/mh/abc/3de2798a-a0fe/1.webp',
    'https://image4.wmanhua.com/mh/abc/3de2798a-a0fe/2.webp',
    'https://image4.wmanhua.com/mh/abc/3de2798a-a0fe/3.webp',
  ]);
});

test('wmanhua 章节：uuid 为空时退回章节名，空格要编码', async () => {
  const out = await images(page(2, 'https://image4.wmanhua.com/mh/abc/', '', '048 玄甲六杰'));
  assert.deepEqual(out, [
    'https://image4.wmanhua.com/mh/abc/048%20%E7%8E%84%E7%94%B2%E5%85%AD%E6%9D%B0/1.webp',
    'https://image4.wmanhua.com/mh/abc/048%20%E7%8E%84%E7%94%B2%E5%85%AD%E6%9D%B0/2.webp',
  ]);
});

test('wmanhua 章节：中文章节名也能编码', async () => {
  const [first] = await images(page(1, 'https://image4.wmanhua.com/mh/abc/', '', '预告'));
  assert.equal(first, 'https://image4.wmanhua.com/mh/abc/%E9%A2%84%E5%91%8A/1.webp');
});

test('wmanhua 章节：uuid 和章节名都空 → 报空，不拼错地址', async () => {
  assert.deepEqual(await images(page(5, 'https://image4.wmanhua.com/mh/abc/', '', '')), []);
});

test('wmanhua 章节：没有 totalPages → 报空', async () => {
  const html = `var imgBaseUrl = 'https://image4.wmanhua.com/mh/abc/' + ('uuid' || '名字') + '/';`;
  assert.deepEqual(await images(html), []);
});

test('wmanhua 章节：页面里没有 imgBaseUrl → 报空', async () => {
  assert.deepEqual(await images("var totalPages = parseInt('9');"), []);
});
