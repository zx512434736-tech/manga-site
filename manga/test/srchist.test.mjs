import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarize, fmtDay } from '../src/web/srchist.js';

/* 形状照抄后端 readStats 的输出：日期(YYYYMMDD) → 源 → 能力 → 结果 → { n, last }。
 * last 是时间戳数字，不是字符串 —— 前端第一版就差点当成字符串直接显示。
 * 日期一律用字符串，和 Object.keys(history) 出来的一致（别用裸数字，那会掩盖类型差异）。 */
const BOARD = {
  '20261213': {
    wmh1234: {
      comic: { ok: { n: 3, last: 1000 } },
      chapter: { source_timeout: { n: 2, last: 2000 } },
    },
    wmanhua: { search: { ok: { n: 5, last: 3000 } } },
  },
  '20261212': {
    wmh1234: {
      chapter: { fallback: { n: 1, last: 4000 }, ok: { n: 4, last: 5000 } },
    },
  },
  '20261211': {},
};

test('summarize：ok 只累计次数，不进失败列表', () => {
  const out = summarize(BOARD, ['wmh1234'], ['20261213']);
  assert.equal(out.length, 1);
  assert.equal(out[0].key, 'wmh1234');
  assert.equal(out[0].rows.length, 1);
  assert.equal(out[0].rows[0].okN, 3, '当天只有 comic.ok 3 次');
  assert.deepEqual(out[0].rows[0].bad.map((b) => b.state), ['source_timeout']);
});

test('summarize：fallback 算失败（回源失败但用旧清单顶上了），不当成正常', () => {
  const out = summarize(BOARD, ['wmh1234'], ['20261212']);
  const row = out[0].rows[0];
  assert.equal(row.okN, 4);
  assert.deepEqual(row.bad, [{ op: 'chapter', state: 'fallback', n: 1, last: 4000 }]);
});

test('summarize：一天里没有记录就不占行（含「只有空壳 {}」的日子）', () => {
  const out = summarize(BOARD, ['wmh1234'], ['20261213', '20261212', '20261211']);
  assert.deepEqual(out[0].rows.map((r) => r.day), ['20261213', '20261212']);
});

test('summarize：没出现过失败的源给出空 rows，交给界面写「这 7 天没有回源失败」', () => {
  const out = summarize(BOARD, ['wmh1234', 'wmanhua'], ['20261213']);
  assert.equal(out.length, 2, '没记录的源也要占一块，否则界面没法说「它没坏」');
  const wm = out.find((x) => x.key === 'wmanhua');
  assert.deepEqual(wm.rows, [{ day: '20261213', okN: 5, bad: [] }]);
});

test('summarize：同一天多个失败按次数降序，次数相同按 op 名排（渲染顺序要稳定）', () => {
  const h = {
    '20261213': {
      wmh1234: {
        comic: { source_throttled: { n: 1, last: 1 } },
        search: { source_blocked: { n: 5, last: 2 } },
        recent: { source_down: { n: 1, last: 3 } },
      },
    },
  };
  const row = summarize(h, ['wmh1234'], ['20261213'])[0].rows[0];
  assert.deepEqual(row.bad.map((b) => b.n), [5, 1, 1]);
  assert.deepEqual(row.bad.map((b) => b.op), ['search', 'comic', 'recent']);
});

test('summarize：n=0 的空壳格子跳过，不能凭它认为「这天有回源」', () => {
  const h = { '20261213': { wmh1234: { comic: { ok: { n: 0, last: 0 } } } } };
  assert.deepEqual(summarize(h, ['wmh1234'], ['20261213'])[0].rows, []);
});

test('summarize：srcKeys 与 days 都为空时用账本自己的键，不会漏掉源', () => {
  const out = summarize(BOARD);
  assert.deepEqual(out.map((x) => x.key), ['wmh1234', 'wmanhua']);
});

test('fmtDay：YYYYMMDD → MM/DD，非 8 位原样返回', () => {
  assert.equal(fmtDay('20261213'), '12/13');
  assert.equal(fmtDay('20260101'), '01/01');
  assert.equal(fmtDay(''), '');
  assert.equal(fmtDay(null), '');
});
