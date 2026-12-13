// 路由层：拆分（2026-12-13）之前一个测试都没有 —— 403 / 401 / 429 / 404 / 410 / 304
// 全靠手开浏览器看。拆开之后每个域的 handler 都是「吃 (url, env, ctx)、吐 Response」的普通
// 函数，可以脱离 Worker 运行时直接断言。
//
// 这里只覆盖**判定后立刻返回、不碰网络**的分支：参数校验、未知路径、鉴权前的静态资源、
// 同步的读写与体积上限。真正回源的部分由 test/check-rules.mjs 的样例页回归覆盖。
//
// 缺的两个全局在下面补：caches（一律 miss）与 KV（内存版）。补到「够跑通路由判定」为止，
// 不模拟缓存语义 —— 缓存行为在 cache.test.mjs / chstore.test.mjs 里单独测。
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.caches = {
  default: {
    match: async () => null,
    put: async () => {},
  },
};

const kv = (init = {}) => {
  const m = new Map(Object.entries(init));
  return {
    async get(k, type) {
      const v = m.get(k);
      if (v === undefined) return null;
      return type === 'json' ? v : typeof v === 'string' ? v : JSON.stringify(v);
    },
    async put(k, v) {
      m.set(k, typeof v === 'string' ? JSON.parse(v) : v);
    },
    _m: m,
  };
};

const { handleReading } = await import('../src/routes/reading.js');
const { handleMedia } = await import('../src/routes/media.js');
const { handleDiscover } = await import('../src/routes/discover.js');
const { handleSync } = await import('../src/routes/sync.js');
const { handleOps } = await import('../src/routes/ops.js');

/** 调一个 handler，返回 { status, body, headers }；未命中返回 null */
async function call(handler, path, opts = {}) {
  const url = new URL(path, 'https://manga.test');
  const env = opts.env || {};
  const ctx = { waitUntil() {} };
  const request = opts.request || new Request(url, { method: opts.method || 'GET', body: opts.body });
  const res = await handler({ request, url, env, ctx });
  if (!res) return null; // 「不是我的路径」
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

/* ---------------- 读书：src 校验三兄弟 ---------------- */

test('未知路径回 404 + 路由清单，而不是谎报「源写错了」', async () => {
  const r = await call(handleReading, '/api/nope');
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'not_found');
  assert.ok(r.body.routes.includes('/api/search?q='), '404 里要带路由清单');
});

test('/api/comic 不带 src → missing_src（不是 bad_src）', async () => {
  const r = await call(handleReading, '/api/comic?id=50947');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'missing_src');
  assert.equal(r.body.path, '/api/comic');
});

test('src 写错 → bad_src，并把可用源列出来', async () => {
  for (const p of ['/api/comic?src=bogus&id=1', '/api/chapter?src=bogus&id=1']) {
    const r = await call(handleReading, p);
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'bad_src');
    assert.match(r.body.hint, /wmh1234/);
  }
});

test('src 对但 id 不合法 → bad_id（在回源之前就挡住）', async () => {
  const r = await call(handleReading, '/api/comic?src=wmh1234&id=%21%21');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'bad_id');
});

/* ---------------- 图片代理：只做判定，不发请求 ---------------- */

test('/img 不带 u → missing_u', async () => {
  const r = await call(handleMedia, '/img');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'missing_u');
});

test('/img 指向白名单外的主机 → 403 host_not_allowed（不是 404、不是透传）', async () => {
  const r = await call(handleMedia, '/img?u=' + encodeURIComponent('https://evil.example.com/a.jpg'));
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'host_not_allowed');
  assert.equal(r.body.host, 'evil.example.com');
});

/* ---------------- 找书：参数校验 ---------------- */

test('/api/search 不给 q → missing_q', async () => {
  const r = await call(handleDiscover, '/api/search?q=%20%20');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'missing_q');
});

test('/api/updates 的 list 一个都解析不出来 → bad_list（附带用法）', async () => {
  const r = await call(handleDiscover, '/api/updates?list=x');
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'bad_list');
  assert.match(r.body.hint, /list=/);
});

/* ---------------- 体检：没绑 KV / 没人用过也要能回 ---------------- */

test('/api/sources 无记录时按源列 unknown，不臆造故障', async () => {
  const r = await call(handleOps, '/api/sources');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.sources.length, 2, '当前两个源都应出现在清单里');
  for (const s of r.body.sources) {
    assert.ok(s.key && s.label, '每个源都要有 key / label');
    assert.deepEqual(Object.keys(s.ops).sort(), ['chapter', 'comic', 'recent', 'search']);
    assert.equal(s.state, 'unknown', '没人用过就是 unknown，不能算故障');
    assert.equal(s.detail, '');
  }
});

test('/api/health 没绑 KV 时如实报「快照过期」，worst 仍是 ok', async () => {
  const r = await call(handleOps, '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.worst, 'ok');
  assert.equal(r.body.feed.stale, true, '没有快照就是 stale，不能假装健康');
  assert.equal(r.body.feed.ageSec, null);
});

/* ---------------- 同步：读写、体积、并发保护 ---------------- */

test('/api/sync 没有 SITE_TOKEN → 500 sync_unavailable（不是静默成功）', async () => {
  const r = await call(handleSync, '/api/sync', { env: {} });
  assert.equal(r.status, 500);
  assert.equal(r.body.error, 'sync_unavailable');
});

test('/api/sync GET 空 KV → empty:true，前端据此走「首次使用」', async () => {
  const env = { SITE_TOKEN: 'tok', FEED: kv() };
  const r = await call(handleSync, '/api/sync', { env });
  assert.equal(r.status, 200);
  assert.equal(r.body.empty, true);
  assert.deepEqual(r.body.shelf, []);
  assert.deepEqual(r.body.hist, {});
});

test('/api/sync POST 坏 JSON → 400 bad_json，不写 KV', async () => {
  const env = { SITE_TOKEN: 'tok', FEED: kv() };
  const r = await call(handleSync, '/api/sync', { env, method: 'POST', body: '{' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'bad_json');
  assert.equal(env.FEED._m.size, 0, '解析失败不能留下半份数据');
});

test('/api/sync POST 超过 256KB → 413，别把 KV 写爆', async () => {
  const env = { SITE_TOKEN: 'tok', FEED: kv() };
  const r = await call(handleSync, '/api/sync', { env, method: 'POST', body: 'a'.repeat(256 * 1024 + 1) });
  assert.equal(r.status, 413);
  assert.equal(r.body.error, 'too_large');
});

test('/api/sync POST 正常合并 → written:true，并把合并结果带回去', async () => {
  const env = { SITE_TOKEN: 'tok', FEED: kv() };
  const doc = { at: 1000, shelf: [{ id: '50947', src: 'wmh1234', title: '海贼王' }], hist: {}, gone: {} };
  const r = await call(handleSync, '/api/sync', { env, method: 'POST', body: JSON.stringify(doc) });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.written, true);
  assert.equal(r.body.books, 1);
  assert.equal(r.body.doc.shelf[0].id, '50947');
});

test('每个 handler 只认自己的路径，不命中就返回 null', async () => {
  // dispatch 靠「返回 null」判断未命中，再交给下一个 handler。
  // 这条坏了的表现是「访问 A 却回 B 的数据」，比 404 难查得多。
  const env = { SITE_TOKEN: 'tok', FEED: kv() };
  const ctx = { waitUntil() {} };
  const at = (path) => ({ url: new URL(path, 'https://manga.test'), request: new Request('https://manga.test' + path), env, ctx });

  assert.equal(await handleSync(at('/api/recent')), null, 'handleSync 不认 /api/recent');
  assert.equal(await handleMedia(at('/api/search')), null, 'handleMedia 不认 /api/search');

  const comic = await handleReading(at('/api/comic'));
  assert.ok(comic instanceof Response, 'handleReading 认 /api/comic');
  assert.equal(comic.status, 400, '缺 src 时是 missing_src，不是 404');

  const hit = await handleSync(at('/api/sync'));
  assert.equal(hit.status, 200, '同一个 handler 对它自己的路径要正常回');
});
