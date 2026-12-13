import test from 'node:test';
import assert from 'node:assert/strict';
import { chaptersOf, chaptersVerdict, sampleNearChapterTitles, imagesOf } from '../src/srcprobe.js';

const BASE = 'https://dogemanga.com/m/gt9rgUMw';

/* 狗漫画的真实形态：整份目录塞在 <select><option value="…">第N話</option></select> 里。
 * 当年只认 <li data-chapter> 和 href=/chapter/，2397 话被判定成「目录由 JS 渲染」——
 * 这不是源站的问题，是探测器覆盖率的问题。 */
const OPTION_HTML = `<html><body>
<select class="site-selector">
  <option selected disabled>選擇回數</option>
  <option value="https://dogemanga.com/p/PSRPw3Hi">第1201話 舒莉</option>
  <option value="https://dogemanga.com/p/nS0WHEjM">1200話 莉莉的信</option>
  <option value="https://dogemanga.com/?l=zh">中文</option>
  <option value="https://dogemanga.com/?l=en">English</option>
</select></body></html>`;

test('option 形态的目录能被认出来，语言切换不会混进来', () => {
  const ch = chaptersOf(OPTION_HTML, BASE);
  assert.equal(ch.optionChapters, 2);
  assert.equal(ch.chapterHrefs, 0);
  assert.match(ch.firstHrefs[0], /\/p\/PSRPw3Hi$/);
  assert.ok(ch.chapterTitleMentions >= 2);
});

test('认出来就算有目录，不该再报「JS 渲染」', () => {
  const ch = chaptersOf(OPTION_HTML, BASE);
  const v = chaptersVerdict(ch, OPTION_HTML.length, 400 * 1024);
  assert.equal(v.chaptersInHtml, true);
  assert.equal(v.reason, 'ok');
});

test('有 20 处话号但链接形态不认识 → unrecognized-structure，并给出样本', () => {
  const items = Array.from(
    { length: 20 },
    (_, i) => `<div class="ch" data-nav="/read/${1000 + i}">第${1000 + i}话 标题</div>`
  ).join('\n');
  const html = `<html><body>${items}</body></html>`;
  const ch = chaptersOf(html, BASE);
  ch.linkSamples = sampleNearChapterTitles(html);

  assert.equal(ch.chapterHrefs, 0);
  assert.equal(ch.optionChapters, 0);
  assert.ok(ch.chapterTitleMentions >= 20);

  const v = chaptersVerdict(ch, html.length, 400 * 1024);
  assert.equal(v.reason, 'unrecognized-structure');
  assert.equal(v.chaptersInHtml, false);
  assert.ok(v.linkSamples.length > 0);
  assert.match(v.linkSamples[0].link, /\/read\//);
});

test('真的没有话号 → no-chapter-content，不能怪成「结构不认识」', () => {
  const html = '<html><body><div id="app"></div><script src="/app.js"></script></body></html>';
  const ch = chaptersOf(html, BASE);
  const v = chaptersVerdict(ch, html.length, 400 * 1024);
  assert.equal(v.reason, 'no-chapter-content');
  assert.equal(v.truncated, false);
});

test('页面超过扫描上限时如实报 truncated，不静默丢章节', () => {
  const html = '<html><body><div id="app"></div></body></html>';
  const ch = chaptersOf(html, BASE);
  const v = chaptersVerdict(ch, 988693, 400 * 1024);
  assert.equal(v.truncated, true);
  assert.match(v.hint, /只扫了前/);
});

test('原有两种形态不回归：<li data-chapter> 与 href=/chapter/', () => {
  const li = '<ul><li data-chapter="12"><a href="/book/1/12.html">第12话</a></li></ul>';
  assert.equal(chaptersOf(li, BASE).dataChapterNodes, 1);

  const href = '<a href="/book/1/chapter/12">第12话</a>';
  const b = chaptersOf(href, BASE);
  assert.equal(b.chapterHrefs, 1);
  assert.match(b.firstHrefs[0], /\/book\/1\/chapter\/12$/);
});

/* 探测器拿第一张图去试 Referer。如果第一张是 logo，会得出「不校验 Referer」，
 * 接进去才发现正片 403——狗漫画就是这个坑（logo 四种组合都 200，正片无 Referer 403）。 */
test('logo/推广图不会被当成正片，正片排在最前', () => {
  const html = `
    <img src="https://dogemanga.com/logo-32x32.png">
    <img src="https://static-tw.baozimh.com/bzmhapp-data/pics/install_app_bar_baozimhappx.jpg">
    <img class="site-reader__one-per-page-image" src="https://dogemanga.com/images/pages/PSRPw3Hi.jpg">
  `;
  const im = imagesOf(html);
  assert.equal(im.count, 3);
  assert.equal(im.junkSkipped, 2);
  assert.match(im.first[0], /\/images\/pages\/PSRPw3Hi\.jpg$/);
});

test('整页只有推广图时不给假的正片地址', () => {
  const html = '<img src="https://x.com/logo.png"><img src="https://x.com/download_bg.png">';
  const im = imagesOf(html);
  assert.equal(im.first.length, 0);
  assert.equal(im.junkSkipped, 2);
});
