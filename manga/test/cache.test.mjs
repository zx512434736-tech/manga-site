// 缓存读写与 SWR 判定。用假的 Cache Storage，不依赖真实 Worker。
import test from 'node:test';
import assert from 'node:assert/strict';

class FakeCache {
  constructor() {
    this.map = new Map();
  }
  async match(req) {
    return this.map.get(req.url);
  }
  async put(req, res) {
    const text = await res.text();
    this.map.set(req.url, new Response(text, { status: res.status, headers: res.headers }));
  }
}

const store = new FakeCache();
globalThis.caches = { default: store };

// 动态 import：上面要先装好 caches
const { cacheGet, cachePut, refreshLater, STALE_TTL } = await import('../src/cache.js');

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
const flush = async () => {
  while (pending.length) await pending.shift();
};
const key = (u) => new Request(`https://manga-cache.internal/${u}`);

test('未命中返回 null', async () => {
  assert.equal(await cacheGet(key('miss-1'), 600), null);
});

test('写入后命中：x-cache=HIT、浏览器侧 no-store', async () => {
  const ck = key('comic-1');
  cachePut(ck, new Response('{"ok":true}', { status: 200 }), 600, ctx, STALE_TTL);
  await flush();
  const hit = await cacheGet(ck, 600);
  assert.ok(hit);
  assert.equal(hit.stale, false);
  assert.equal(hit.res.headers.get('x-cache'), 'HIT');
  assert.equal(hit.res.headers.get('cache-control'), 'no-store');
  assert.equal(await hit.res.text(), '{"ok":true}');
});

test('写入的条目带 x-cached-at，max-age = ttl + 保留窗口', async () => {
  const ck = key('comic-2');
  cachePut(ck, new Response('{}', { status: 200 }), 600, ctx, STALE_TTL);
  await flush();
  const stored = store.map.get(ck.url);
  assert.ok(Number(stored.headers.get('x-cached-at')) > 0);
  assert.equal(stored.headers.get('cache-control'), `public, max-age=${600 + STALE_TTL}`);
});

test('没有 staleWindow 的条目（章节）仍然是 max-age=ttl', async () => {
  const ck = key('chapter-1');
  cachePut(ck, new Response('{}', { status: 200 }), 1800, ctx);
  await flush();
  assert.equal(store.map.get(ck.url).headers.get('cache-control'), 'public, max-age=1800');
});

test('过了 ttl 但还在保留窗口内 → stale=true，仍然能返回旧响应', async () => {
  const ck = key('comic-stale');
  store.map.set(
    ck.url,
    new Response('{"old":true}', {
      headers: { 'x-cached-at': String(Date.now() - 1200 * 1000), 'cache-control': 'public, max-age=99999' },
    })
  );
  const hit = await cacheGet(ck, 600);
  assert.equal(hit.stale, true);
  assert.equal(hit.res.headers.get('x-cache'), 'STALE');
  assert.equal(await hit.res.text(), '{"old":true}');
});

test('没有 x-cached-at 的旧条目按新鲜处理（等它自然过期）', async () => {
  const ck = key('comic-legacy');
  store.map.set(ck.url, new Response('{}', { headers: { 'cache-control': 'public, max-age=600' } }));
  assert.equal((await cacheGet(ck, 600)).stale, false);
});

test('refreshLater：同一个键并发只刷一次', async () => {
  const ck = key('comic-dedupe');
  let calls = 0;
  const load = async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 5));
    return new Response('{"fresh":1}', { status: 200 });
  };
  refreshLater(ck, load, 600, ctx);
  refreshLater(ck, load, 600, ctx);
  await flush();
  assert.equal(calls, 1);
  const hit = await cacheGet(ck, 600);
  assert.equal(await hit.res.text(), '{"fresh":1}');
});

test('refreshLater：回源失败不覆盖旧缓存', async () => {
  const ck = key('comic-fail');
  cachePut(ck, new Response('{"old":1}', { status: 200 }), 600, ctx, STALE_TTL);
  await flush();
  refreshLater(ck, async () => new Response('{"err":1}', { status: 502 }), 600, ctx);
  await flush();
  const hit = await cacheGet(ck, 600);
  assert.equal(await hit.res.text(), '{"old":1}');
});

test('refreshLater：没有 waitUntil 时安静跳过', () => {
  assert.doesNotThrow(() => refreshLater(key('no-ctx'), async () => new Response('{}'), 600, null));
});