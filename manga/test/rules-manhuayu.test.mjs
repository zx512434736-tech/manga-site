import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES, parseManhuayuChapter, jsUnescape } from '../src/rules.js';
import { cleanChapters, makeNumberer } from '../src/chapters.js';

/* 漫画鱼的图清单是页面里那句 `var params = '<base64>'`，AES-128-CBC 解出来的 JSON。
 * 密钥和格式都是逆向出来的，源站一改（换密钥 / 改密文布局）整站就取不到图，
 * 而且现象是「图片清单是空的」，看不出是解密坏了。所以这里锁两份东西：
 *   1. 一份真实抓下来的 params（fixtures/manhuayu-9009-1.params）——格式变了立刻 FAIL
 *   2. 页面结构：目录里只有 <li> 是章节，「开始阅读」按钮不算第一章
 */
const here = dirname(fileURLToPath(import.meta.url));
const realParams = readFileSync(join(here, 'fixtures', 'manhuayu-9009-1.params'), 'utf8').trim();
const page = (raw) => `<script>var params = '${raw}';</script>`;

test('manhuayu 章节：真实密文能解出图清单', async () => {
  const out = await parseManhuayuChapter(page(realParams));
  assert.equal(out.images.length, 32);
  assert.match(out.images[0], /^https:\/\/six\.mhpic\.net\/.*\.webp$/);
  assert.equal(out.title, '第一条：生祀');
});

test('manhuayu 章节：JS 字符串转义先还原再解 base64', async () => {
  // 页面里 base64 的 + 写成 \u002b、/ 写成 \/；不还原会解出乱码
  assert.equal(jsUnescape('a\\u002b\\/b'), 'a+/b');
  assert.equal(jsUnescape('\\\\'), '\\');
  assert.equal(jsUnescape("\\'"), "'");
  assert.equal(jsUnescape('a\\tb'), 'a\tb');
});

test('manhuayu 章节：没有 params / 密文太短 → 报空而不是抛错', async () => {
  assert.deepEqual(await parseManhuayuChapter('<html>下架了</html>'), { images: [], title: '' });
  assert.deepEqual(await parseManhuayuChapter(page('YWJj')), { images: [], title: '' });
});

test('manhuayu 章节：密钥不对时静默报空（不抛 DOMException）', async () => {
  // 把密文最后一字节改掉，PKCS#7 校验必失败
  const broken = realParams.slice(0, -8) + 'AAAAAAAA';
  const out = await parseManhuayuChapter(page(broken));
  assert.equal(out.images.length, 0);
});

test('manhuayu 目录：只认 <li> 里的章节，「开始阅读」按钮不算', () => {
  const html = `
    <p>最新话：<a href="/9009/3.html">卷四 18 观山水</a></p>
    <a href="/9009/1.html" class="button is-primary j-read">开始阅读</a>
    <ul class="chapter-list">
      <li data-chapter_id="1">
        <i></i>
        <a href="/9009/1.html">第一条：生祀</a>
        <span>12-09</span>
      </li>
      <li data-chapter_id="2">
        <i></i>
        <a href="/9009/2.html">第二条：说道</a>
        <span>12-09</span>
      </li>
      <li data-chapter_id="3">
        <i></i>
        <a href="/9009/3.html">卷四 18 观山水</a>
        <span>12-09</span>
      </li>
    </ul>`;
  const re = RULES.manhuayu.comic.chapters({ comicId: '9009' });
  const hits = [...html.matchAll(re)].map((m) => ({ id: m[1], name: m[2] }));
  assert.deepEqual(hits.map((x) => x.id), ['1', '2', '3']);
  assert.equal(hits[0].name, '第一条：生祀');
});

test('manhuayu 目录：话号取地址里的序号，标题里的卷内编号不参与', () => {
  const entries = [
    { id: '1', name: '第一条：生祀' },
    { id: '300', name: '第二卷 169 意如磐石' },
    { id: '531', name: '卷四 18 观山水' },
  ];
  const chapters = cleanChapters(entries, 3, makeNumberer('seqNo', entries.map((e) => e.name)));
  assert.deepEqual(chapters.map((c) => c.no), [1, 300, 531]);
  assert.deepEqual(chapters.map((c) => c.id), ['1', '300', '531']);
});
