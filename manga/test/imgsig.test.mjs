// 图床签名时效（st/e）。这条是 12-12「早上八点后整站黑图」事故的回归测试：
// 签名过期 → 图床 410，剥掉签名 → 200。判定和剥离必须只有一处实现（src/imgsig.js），
// 出口、代理、前端直连都调它，所以这里把边界一次测全。
import test from 'node:test';
import assert from 'node:assert/strict';

import { sigExpiryMs, stripSig, healSig } from '../src/imgsig.js';
import { proxyImage } from '../src/imgproxy.js';

const BASE = 'https://wmh1234.wszwhg.net/kantu/50343/3705943/b676db8ff2382ba403402f7f5a5e05a0.jpg';
const SIG = '?st=b3dc9c03706c62802ddaa565c017d61a&e=1797033600'; // 2026-12-12T00:00:00Z
const PAST = BASE + SIG;
// 与 PAST 同一时刻之后 6 小时（事故现场的 at 就是这个量级）
const AFTER = Date.UTC(2026, 11, 12, 6, 18, 0);
const BEFORE = Date.UTC(2026, 11, 11, 22, 0, 0);

/* ---------------- sigExpiryMs ---------------- */

test('sigExpiryMs：把 e 当 unix 秒还给毫秒', () => {
  assert.equal(sigExpiryMs(PAST), 1797033600 * 1000);
});

test('sigExpiryMs：不是这套签名的一律返回 0', () => {
  assert.equal(sigExpiryMs(BASE), 0, '没有签名');
  assert.equal(sigExpiryMs(BASE + '?st=abc'), 0, '只有 st 没有 e');
  assert.equal(sigExpiryMs(BASE + '?e=1797033600'), 0, '只有 e 没有 st');
  assert.equal(sigExpiryMs(BASE + '?st=abc&e=abc'), 0, 'e 不是数字');
  assert.equal(sigExpiryMs(BASE + '?st=abc&e=123'), 0, 'e 位数不够像 unix 秒');
  assert.equal(sigExpiryMs('/img?u=' + encodeURIComponent(PAST)), 0, '相对地址');
  assert.equal(sigExpiryMs('data:image/png;base64,AAAA'), 0, 'data URL');
  assert.equal(sigExpiryMs(''), 0);
  assert.equal(sigExpiryMs(null), 0);
  assert.equal(sigExpiryMs(undefined), 0);
});

/* ---------------- stripSig ---------------- */

test('stripSig：只去掉 st/e，其它查询参数原样保留', () => {
  const u = BASE + '?st=abc123&e=1797033600&w=1200';
  const out = new URL(stripSig(u));
  assert.equal(out.searchParams.has('st'), false);
  assert.equal(out.searchParams.has('e'), false);
  assert.equal(out.searchParams.get('w'), '1200');
  assert.equal(out.pathname, new URL(BASE).pathname);
});

test('stripSig：没有签名 / 解析不了的原样返回（保持引用不变，调用方可以 === 判等）', () => {
  assert.equal(stripSig(BASE), BASE);
  assert.equal(stripSig(BASE + '?w=1'), BASE + '?w=1');
  assert.equal(stripSig('/img?u=x'), '/img?u=x');
  assert.equal(stripSig(''), '');
  assert.equal(stripSig(null), null);
});

test('stripSig：webp 也在同一套签名下', () => {
  const u = 'https://wmh1234.wszwhg.net/kantu/50343/3705943/0ca403ce8540426c199eccb76300d7e1.webp' +
    '?st=6291848ba476427e6ceddae412223f9a&e=1797033600';
  assert.equal(stripSig(u), u.split('?')[0]);
});

/* ---------------- healSig ---------------- */

test('healSig：签名还有效时原样返回（不擅自丢源站的防盗链意图）', () => {
  assert.equal(healSig(PAST, BEFORE), PAST);
});

test('healSig：签名已过期就剥掉（事故现场：过期 6 小时）', () => {
  assert.equal(healSig(PAST, AFTER), BASE);
});

test('healSig：留 60 秒时钟余量，边界前不剥、边界后剥', () => {
  const exp = 1797033600 * 1000;
  assert.equal(healSig(PAST, exp - 61 * 1000), PAST, '还剩 61 秒 → 不动');
  assert.equal(healSig(PAST, exp - 30 * 1000), BASE, '只剩 30 秒 → 剥（可能已过去的时钟偏差）');
  assert.equal(healSig(PAST, exp + 1000), BASE);
});

test('healSig：没有签名、非 http 地址都不动', () => {
  assert.equal(healSig(BASE, AFTER), BASE);
  assert.equal(healSig('blob:https://x/1', AFTER), 'blob:https://x/1');
  assert.equal(healSig('', AFTER), '');
});

/* ---------------- 代理接线：过期签名不进网络 ---------------- */

test('proxyImage：过期签名在发请求前就被剥掉，缓存键也落在裸地址上', async () => {
  const seen = [];
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  globalThis.fetch = async (input) => {
    seen.push(String(input));
    return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
      status: 200,
      headers: { 'content-type': 'image/jpeg' },
    });
  };
  globalThis.caches = { default: { match: async () => undefined, put: async () => {} } };
  try {
    const req = new Request('https://manga.test/img');
    const url = new URL('https://manga.test/img?u=' + encodeURIComponent(PAST) + '&v=2');
    const res = await proxyImage(url, req, {}, null);
    assert.equal(res.status, 200);
  } finally {
    globalThis.fetch = origFetch;
    if (origCaches === undefined) delete globalThis.caches;
    else globalThis.caches = origCaches;
  }
  assert.equal(seen.length, 1, '只该回源一次，不该先撞 410 再重试');
  assert.equal(seen[0].includes('st='), false, '带签名发出去了：' + seen[0]);
  assert.equal(seen[0], BASE);
});
