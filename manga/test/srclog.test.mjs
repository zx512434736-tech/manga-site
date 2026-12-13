import test from 'node:test';
import assert from 'node:assert/strict';
import { dayOf, statKey, bumpSource, readStats, outcomesOf, TALLIED_PATHS } from '../src/srclog.js';

/* ---------- 假的 KV：只实现账本用到的 get / put / list ---------- */
function fakeKV() {
  const map = new Map();
  const puts = [];
  return {
    map,
    puts,
    async get(key, type) {
      if (!map.has(key)) return null;
      const raw = map.get(key);
      return type === 'json' ? JSON.parse(raw) : raw;
    },
    async put(key, value, opts) {
      puts.push({ key, opts });
      map.set(key, value);
    },
    async list({ prefix = '' } = {}) {
      const keys = [...map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  };
}

test('dayOf：按北京时间分桶（UTC 16:00 已经是次日）', () => {
  // 2026-12-13T15:59:00Z = 北京 23:59 → 13 号
  assert.equal(dayOf(Date.UTC(2026, 11, 13, 15, 59, 0)), '20261213');
  // 2026-12-13T16:00:00Z = 北京 14 日 00:00 → 14 号
  assert.equal(dayOf(Date.UTC(2026, 11, 13, 16, 0, 0)), '20261214');
  // 跨年
  assert.equal(dayOf(Date.UTC(2026, 11, 31, 16, 0, 0)), '20270101');
});

test('statKey：四个字段都在，且前缀可被 list 统一捞出来', () => {
  const k = statKey('20261213', 'wmh1234', 'chapter', 'source_blocked');
  assert.equal(k, 'stat:20261213:wmh1234:chapter:source_blocked');
  assert.ok(k.startsWith('stat:'));
  assert.deepEqual(k.split(':').slice(1), ['20261213', 'wmh1234', 'chapter', 'source_blocked']);
});

test('bumpSource：同格累加，保留 first、推进 last，TTL 60 天', async () => {
  const env = { FEED: fakeKV() };
  const a = await bumpSource(env, 'wmh1234', 'chapter', 'ok');
  assert.equal(a.n, 1);
  const b = await bumpSource(env, 'wmh1234', 'chapter', 'ok');
  assert.equal(b.n, 2);
  assert.equal(b.first, a.first, '首次时间不能被后一笔改写');
  assert.ok(b.last >= a.last);

  const [put] = env.FEED.puts;
  assert.equal(put.opts.expirationTtl, 60 * 24 * 3600);
  assert.equal(env.FEED.map.size, 1, '同一个格子只该有一个键');
});

test('bumpSource：不同源/能力/结果互不干扰；没绑 KV 时静默返回 null', async () => {
  const env = { FEED: fakeKV() };
  await bumpSource(env, 'wmh1234', 'chapter', 'ok');
  await bumpSource(env, 'wmanhua', 'chapter', 'ok');
  await bumpSource(env, 'wmh1234', 'comic', 'ok');
  await bumpSource(env, 'wmh1234', 'chapter', 'source_blocked');
  assert.equal(env.FEED.map.size, 4);

  assert.equal(await bumpSource({}, 'wmh1234', 'chapter', 'ok'), null);
  assert.equal(await bumpSource(null, 'wmh1234', 'chapter', 'ok'), null);
  assert.equal(await bumpSource(env, '', 'chapter', 'ok'), null, '没有源名不记账');
});

test('readStats：按「日期 → 源 → 能力 → 结果」聚合，窗口外的丢开', async () => {
  const env = { FEED: fakeKV() };
  const now = Date.UTC(2026, 11, 13, 4, 0, 0); // 北京 12:00，当日
  const today = dayOf(now);
  const old = dayOf(now - 10 * 86400 * 1000);

  await env.FEED.put(`${statKey(today, 'wmh1234', 'chapter', 'ok')}`, JSON.stringify({ n: 12, last: now }));
  await env.FEED.put(`${statKey(today, 'wmh1234', 'chapter', 'fallback')}`, JSON.stringify({ n: 2, last: now }));
  await env.FEED.put(`${statKey(today, 'wmh1234', 'search', 'source_throttled')}`, JSON.stringify({ n: 3, last: now }));
  await env.FEED.put(`${statKey(old, 'wmh1234', 'chapter', 'source_blocked')}`, JSON.stringify({ n: 9, last: 1 }));

  const week = await readStats(env, { days: 7, now });
  assert.deepEqual(week[today].wmh1234.chapter.ok, { n: 12, last: now });
  assert.equal(week[today].wmh1234.chapter.fallback.n, 2);
  assert.equal(week[today].wmh1234.search.source_throttled.n, 3);
  assert.equal(week[old], undefined, '7 天窗口外的不能出现');

  const twoWeeks = await readStats(env, { days: 14, now });
  assert.equal(twoWeeks[old].wmh1234.chapter.source_blocked.n, 9, '放宽窗口就能看到');
});

test('readStats：空 KV / 没绑 KV 返回空对象，不抛错', async () => {
  assert.deepEqual(await readStats({ FEED: fakeKV() }, { days: 7 }), {});
  assert.deepEqual(await readStats({}, { days: 7 }), {});
  assert.deepEqual(await readStats(null, { days: 7 }), {});
});

test('readStats：days 被夹在 1–30，坏值按 7 天', async () => {
  const env = { FEED: fakeKV() };
  const now = Date.UTC(2026, 11, 13, 4, 0, 0);
  const far = dayOf(now - 40 * 86400 * 1000);
  await env.FEED.put(statKey(far, 'wmh1234', 'chapter', 'ok'), JSON.stringify({ n: 1, last: now }));
  assert.deepEqual(await readStats(env, { days: 999, now }), {}, '超过 30 天的不还');
  assert.deepEqual(await readStats(env, { days: -3, now }), {}, '负数当 1 天，40 天前的仍然看不到');
});

/* ---------- 记账口径：哪些响应算「跟源站交换过」 ---------- */

const params = (s = '') => new URLSearchParams(s);

test('outcomesOf：目录/章节在缓存命中时一分不记', () => {
  assert.deepEqual(outcomesOf('/api/comic', params('src=wmh1234&id=1'), 'HIT', 200, { ok: true }), []);
  assert.deepEqual(outcomesOf('/api/comic', params('src=wmh1234&id=1'), 'STALE', 200, { ok: true }), []);
  assert.deepEqual(outcomesOf('/api/chapter', params('src=wmh1234&id=1'), 'KV', 200, { ok: true }), []);
  assert.deepEqual(outcomesOf('/api/chapter', params('src=wmh1234&id=1'), 'HIT', 200, { ok: true }), []);
});

test('outcomesOf：回源成功记 ok，失败记错误码', () => {
  assert.deepEqual(outcomesOf('/api/comic', params('src=wmh1234&id=1'), 'MISS', 200, { ok: true }), [
    { src: 'wmh1234', op: 'comic', state: 'ok' },
  ]);
  assert.deepEqual(outcomesOf('/api/chapter', params('src=wmanhua&id=9'), 'MISS', 200, { ok: true }), [
    { src: 'wmanhua', op: 'chapter', state: 'ok' },
  ]);
  assert.deepEqual(
    outcomesOf('/api/chapter', params('src=wmh1234&id=9'), 'MISS', 502, { error: 'source_blocked' }),
    [{ src: 'wmh1234', op: 'chapter', state: 'source_blocked' }]
  );
  assert.deepEqual(
    outcomesOf('/api/comic', params('src=wmh1234&id=9'), 'MISS', 502, { error: 'source_timeout' }),
    [{ src: 'wmh1234', op: 'comic', state: 'source_timeout' }]
  );
});

test('outcomesOf：KV-STALE 记 fallback（源站没给，但页面还能看）', () => {
  assert.deepEqual(outcomesOf('/api/chapter', params('src=wmh1234&id=9'), 'KV-STALE', 200, { ok: true }), [
    { src: 'wmh1234', op: 'chapter', state: 'fallback' },
  ]);
});

test('outcomesOf：下架/内部错误/参数错不进账本', () => {
  for (const err of ['dead_link', 'internal', 'bad_id', 'missing_q', 'not_readable']) {
    const got = outcomesOf('/api/comic', params('src=wmh1234&id=1'), 'MISS', 404, { error: err });
    assert.deepEqual(got, [], `${err} 不该被记成源站故障`);
  }
});

test('outcomesOf：搜索/更新榜逐源记账，坏的带错误码、好的记 ok', () => {
  const searchBody = {
    ok: true,
    groups: [
      { src: 'wmh1234', count: 3, error: undefined },
      { src: 'wmanhua', count: 0, error: 'source_throttled', hint: 'HTTP 429' },
    ],
  };
  assert.deepEqual(outcomesOf('/api/search', params('q=海贼'), '', 200, searchBody), [
    { src: 'wmh1234', op: 'search', state: 'ok' },
    { src: 'wmanhua', op: 'search', state: 'source_throttled' },
  ]);

  const recentBody = { groups: [{ src: 'wmh1234', error: undefined }, { src: 'wmanhua', error: 'source_down' }] };
  assert.deepEqual(outcomesOf('/api/recent', params(''), 'STALE', 200, recentBody), [
    { src: 'wmh1234', op: 'recent', state: 'ok' },
    { src: 'wmanhua', op: 'recent', state: 'source_down' },
  ]);
});

test('outcomesOf：批量更新逐本记账，dead 不算故障', () => {
  const body = {
    ok: true,
    list: [
      { src: 'wmh1234', id: '1', total: 20, maxNo: 20 },
      { src: 'wmh1234', id: '2', dead: true, total: 0 },
      { src: 'wmanhua', id: '3', error: 'source_unreachable' },
    ],
  };
  assert.deepEqual(outcomesOf('/api/updates', params('list=wmh1234:1'), '', 200, body), [
    { src: 'wmh1234', op: 'updates', state: 'ok' },
    { src: 'wmanhua', op: 'updates', state: 'source_unreachable' },
  ]);
});

test('outcomesOf：body 不是 JSON / 接口不在名单里都不会抛错', () => {
  assert.deepEqual(outcomesOf('/api/comic', params('src=wmh1234'), 'MISS', 500, null), []);
  assert.deepEqual(outcomesOf('/img', params('u=x'), '', 200, null), []);
  assert.deepEqual(outcomesOf('/api/sync', params(''), '', 200, { ok: true }), []);
  assert.ok(TALLIED_PATHS.includes('/api/chapter'));
  assert.ok(!TALLIED_PATHS.includes('/img'));
});

test('bumpSource + readStats 串起来：三次失败两次成功能读出比例', async () => {
  const env = { FEED: fakeKV() };
  for (const s of ['ok', 'ok', 'source_blocked', 'source_blocked', 'source_blocked']) {
    await bumpSource(env, 'wmh1234', 'chapter', s);
  }
  const day = dayOf();
  const got = (await readStats(env, { days: 1 }))[day].wmh1234.chapter;
  assert.equal(got.ok.n, 2);
  assert.equal(got.source_blocked.n, 3);
  assert.ok(got.source_blocked.last >= got.ok.last);
});
