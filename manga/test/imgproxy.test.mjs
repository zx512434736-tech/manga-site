// 图片代理里「不需要网络就能判断」的部分：主机白名单、Referer 策略、类型判断、防盗链识别。
// 这几条都是安全边界，改错了线上表现为「图全挂」或「变成公开代理」，所以必须有测试兜着。
import test from 'node:test';
import assert from 'node:assert/strict';

import { SOURCES } from '../src/sources.js';
import { hostAllowed, refererFor, imgHeaders, imgTypeOk, hotlinkPlaceholder, imgPath } from '../src/imgproxy.js';

const U = (s) => new URL(s);
const env = {};

/* ---------------- 主机白名单 ---------------- */

test('hostAllowed：源站声明的图床（含子域）放行', () => {
  assert.equal(hostAllowed(U('https://wmanhua.com/a.jpg'), env), true);
  assert.equal(hostAllowed(U('https://img.wmanhua.com/a.jpg'), env), true);
  assert.equal(hostAllowed(U('https://wmh1234.wszwhg.net/a.jpg'), env), true);
  assert.equal(hostAllowed(U('https://a.b.wmanhua.com/a.jpg'), env), true);
});

test('hostAllowed：相似域名不能混进来（后缀匹配必须按点切）', () => {
  for (const bad of [
    'https://evilwmanhua.com/a.jpg', // 前缀拼接
    'https://wmanhua.com.evil.com/a.jpg', // 把白名单域名放在前面
    'https://wmanhua.co/a.jpg', // 少一位
    'https://notwmanhua.com/a.jpg',
    'https://wmanhua.com.cn/a.jpg',
  ]) {
    assert.equal(hostAllowed(U(bad), env), false, bad);
  }
});

test('hostAllowed：大小写不敏感', () => {
  assert.equal(hostAllowed(U('https://IMG.WManHua.com/a.jpg'), env), true);
});

test('hostAllowed：ALLOWED_IMG_HOSTS 里额外放行的主机也认，空项与空格不影响', () => {
  const e = { ALLOWED_IMG_HOSTS: ' cdn.example.com , ,img.example.org ' };
  assert.equal(hostAllowed(U('https://cdn.example.com/a.jpg'), e), true);
  assert.equal(hostAllowed(U('https://x.img.example.org/a.jpg'), e), true);
  assert.equal(hostAllowed(U('https://example.com/a.jpg'), e), false);
});

/* ---------------- Referer 策略 ---------------- */

test('refererFor：图床属于哪个源就用哪个源的 Referer', () => {
  for (const s of Object.values(SOURCES)) {
    const host = s.imgHosts[0];
    assert.equal(refererFor(U(`https://${host}/a.jpg`), env), s.referer ?? '', host);
    assert.equal(refererFor(U(`https://sub.${host}/a.jpg`), env), s.referer ?? '', 'sub.' + host);
  }
});

test('refererFor：不属于任何源的额外主机走环境变量兜底，没有就不带', () => {
  const e = { ALLOWED_IMG_HOSTS: 'cdn.example.com', IMG_REFERER: 'https://manga.example/' };
  assert.equal(refererFor(U('https://cdn.example.com/a.jpg'), e), 'https://manga.example/');
  assert.equal(refererFor(U('https://cdn.example.com/a.jpg'), { ALLOWED_IMG_HOSTS: 'cdn.example.com' }), '');
});

test('imgHeaders：默认带 Referer；withRef=false 时连键都不要有（不是空串）', () => {
  const t = U('https://wmanhua.com/a.jpg');
  const withRef = imgHeaders(t, env);
  assert.equal(withRef.referer, SOURCES.wmanhua.referer);
  assert.match(withRef.accept, /image\/webp/);
  assert.ok(withRef['user-agent']);

  const noRef = imgHeaders(t, env, false);
  assert.equal('referer' in noRef, false);
});

/* ---------------- 类型判断 ---------------- */

test('imgTypeOk：位图放行，SVG/HTML 一律拒', () => {
  for (const ok of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/apng', 'image/bmp']) {
    assert.equal(imgTypeOk(ok), true, ok);
  }
  // 部分 CDN 对 webp 只给这个
  assert.equal(imgTypeOk('application/octet-stream'), true);
  // 没有类型头也放行：有些图床就不给
  assert.equal(imgTypeOk(''), true);

  for (const bad of [
    'image/svg+xml', // 能带脚本，同源返回就是 XSS
    'text/html', // 图床错误页
    'application/json',
    'text/plain',
    'image/jpeg2',
  ]) {
    assert.equal(imgTypeOk(bad), false, bad);
  }
});

test('imgTypeOk：带 charset 的写法也认', () => {
  assert.equal(imgTypeOk('image/jpeg; charset=binary'), true);
});

/* ---------------- 防盗链占位图 ---------------- */

test('hotlinkPlaceholder：只认 /link/link.webp 这个落地地址', () => {
  assert.equal(hotlinkPlaceholder('https://wmanhua.com/link/link.webp'), true);
  assert.equal(hotlinkPlaceholder('https://wmanhua.com/link/link.webp?v=1'), true);
  assert.equal(hotlinkPlaceholder('https://wmanhua.com/a/link.webp'), false);
  assert.equal(hotlinkPlaceholder('https://wmanhua.com/link/link.png'), false);
  assert.equal(hotlinkPlaceholder('https://wmanhua.com/a.jpg'), false);
  assert.equal(hotlinkPlaceholder(undefined), false);
  assert.equal(hotlinkPlaceholder('不是一个地址'), false);
});

/* ---------------- 出站地址 ---------------- */

test('imgPath：地址要编码，且带图片缓存版本号', () => {
  const p = imgPath('https://wmanhua.com/a b.jpg?x=1&y=2');
  assert.ok(p.startsWith('/img?u='), p);
  assert.match(p, /&v=2$/);
  const u = new URL(p, 'https://manga.example');
  assert.equal(u.searchParams.get('u'), 'https://wmanhua.com/a b.jpg?x=1&y=2');
});
