// 同步文档的清洗 / 合并 / 比较。
// 这是唯一会写坏云端数据的地方，所以并集、墓碑、去重三条规则各有断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSyncTools, newerHist, shouldPersist, normRole, canPush, canPull, FAR_STALE_MS } from '../src/sync.js';

const { cleanSyncDoc, mergeSyncDocs, syncDocEqual } = makeSyncTools({
  isKnownSrc: (s) => s === 'wmh1234' || s === 'wmanhua',
  defaultSrc: 'wmh1234',
});

const book = (id, addedAt, extra) => ({
  id: String(id), src: 'wmh1234', title: '书' + id, author: '', cover: '',
  total: 100, addedAt, ...(extra || {}),
});
const clean = (doc) => ({ ...cleanSyncDoc(doc), at: 0 });
const keys = (doc) => doc.shelf.map((b) => b.src + ':' + b.id).sort();

test('cleanSyncDoc：丢弃未知源与非法 id', () => {
  const doc = cleanSyncDoc({
    shelf: [{ id: 'ok1', src: 'wmh1234' }, { id: 'x', src: 'nope' }, { id: '!!', src: 'wmh1234' }],
    hist: {},
    gone: {},
  });
  assert.deepEqual(keys(doc), ['wmh1234:ok1']);
});

test('cleanSyncDoc：缺少 src 时按默认源', () => {
  const doc = cleanSyncDoc({ shelf: [{ id: 'ok1' }], hist: {}, gone: {} });
  assert.equal(doc.shelf[0].src, 'wmh1234');
});

test('cleanSyncDoc：超长字段被截断、ratio 夹在 0~1', () => {
  const doc = cleanSyncDoc({
    shelf: [book('a1', 1, { title: 'T'.repeat(500), author: 'A'.repeat(300) })],
    hist: { 'wmh1234:a1': { chapterId: 'c', ts: 1, ratio: 9 } },
    gone: {},
  });
  assert.equal(doc.shelf[0].title.length, 200);
  assert.equal(doc.shelf[0].author.length, 120);
  assert.equal(doc.hist['wmh1234:a1'].ratio, 1);
});

test('cleanSyncDoc：书架 300 / 进度 2000 / 墓碑 500 上限', () => {
  const doc = cleanSyncDoc({
    shelf: Array.from({ length: 400 }, (_, i) => book('b' + i, i)),
    hist: Object.fromEntries(Array.from({ length: 2100 }, (_, i) => ['wmh1234:h' + i, { chapterId: 'c', ts: i }])),
    gone: Object.fromEntries(Array.from({ length: 600 }, (_, i) => ['wmh1234:g' + i, i])),
  });
  assert.equal(doc.shelf.length, 300);
  assert.equal(Object.keys(doc.hist).length, 2000);
  assert.equal(Object.keys(doc.gone).length, 500);
});

test('mergeSyncDocs：两台设备各自新增的书都保留（交换律）', () => {
  const pc = clean({ shelf: [book('a1', 100), book('pc1', 500)], hist: {}, gone: {} });
  const phone = clean({ shelf: [book('a1', 100), book('ph1', 600)], hist: {}, gone: {} });
  const m1 = clean(mergeSyncDocs(pc, phone));
  const m2 = clean(mergeSyncDocs(phone, pc));
  assert.deepEqual(keys(m1), ['wmh1234:a1', 'wmh1234:pc1', 'wmh1234:ph1']);
  assert.deepEqual(keys(m2), keys(m1));
});

test('mergeSyncDocs：旧书架推上来不会顶掉云端的新书', () => {
  const cloud = clean({ shelf: [book('a1', 100), book('pc1', 500)], hist: {}, gone: {} });
  const stale = clean({ shelf: [book('a1', 100)], hist: {}, gone: {} });
  assert.ok(keys(clean(mergeSyncDocs(cloud, stale))).includes('wmh1234:pc1'));
});

test('mergeSyncDocs：墓碑挡住旧书架复活', () => {
  const cloud = clean({ shelf: [book('a1', 100)], hist: {}, gone: { 'wmh1234:a1': 200 } });
  const stale = clean({ shelf: [book('a1', 100), book('b1', 300)], hist: {}, gone: {} });
  const m = clean(mergeSyncDocs(cloud, stale));
  assert.ok(!keys(m).includes('wmh1234:a1'));
  assert.ok(keys(m).includes('wmh1234:b1'));
});

test('mergeSyncDocs：删除后重新收藏（加入时间晚于墓碑）保留', () => {
  const cloud = clean({ shelf: [book('a1', 400)], hist: {}, gone: { 'wmh1234:a1': 200 } });
  assert.ok(keys(clean(mergeSyncDocs(cloud, null))).includes('wmh1234:a1'));
});

test('mergeSyncDocs：同一本书取 addedAt 新的那条', () => {
  const older = clean({ shelf: [book('a1', 100, { total: 50, title: '旧' })], hist: {}, gone: {} });
  const newer = clean({ shelf: [book('a1', 200, { total: 80, title: '新' })], hist: {}, gone: {} });
  const m = clean(mergeSyncDocs(older, newer));
  assert.equal(m.shelf[0].total, 80);
  assert.equal(m.shelf[0].title, '新');
  // 反向合并也一样
  assert.equal(clean(mergeSyncDocs(newer, older)).shelf[0].title, '新');
});

test('mergeSyncDocs：没有话号时阅读进度取 ts 新的', () => {
  const a = clean({ shelf: [], hist: { 'wmh1234:a1': { chapterId: 'c1', ts: 10 } }, gone: {} });
  const b = clean({ shelf: [], hist: { 'wmh1234:a1': { chapterId: 'c9', ts: 90 } }, gone: {} });
  assert.equal(mergeSyncDocs(a, b).hist['wmh1234:a1'].chapterId, 'c9');
  assert.equal(mergeSyncDocs(b, a).hist['wmh1234:a1'].chapterId, 'c9');
});

test('mergeSyncDocs：话号大的胜，ts 更旧也算（手机第 21 话不被电脑第 19 话顶掉）', () => {
  // 电脑切后台时 persist() 会把第 19 话的 ts 刷成现在，只看 ts 就会把 21 话覆盖
  const phone = clean({ shelf: [], hist: { 'wmh1234:a1': { chapterId: 'c21', no: 21, ts: 1000 } }, gone: {} });
  const pc = clean({ shelf: [], hist: { 'wmh1234:a1': { chapterId: 'c19', no: 19, ts: 9000 } }, gone: {} });
  assert.equal(mergeSyncDocs(phone, pc).hist['wmh1234:a1'].chapterId, 'c21');
  assert.equal(mergeSyncDocs(pc, phone).hist['wmh1234:a1'].chapterId, 'c21');
});

test('mergeSyncDocs：同一话里仍按 ts 取新的（章节内位置）', () => {
  const a = clean({ shelf: [], hist: { 'wmh1234:a1': { chapterId: 'c21', no: 21, ratio: 0.1, ts: 1000 } }, gone: {} });
  const b = clean({ shelf: [], hist: { 'wmh1234:a1': { chapterId: 'c21', no: 21, ratio: 0.6, ts: 2000 } }, gone: {} });
  assert.equal(mergeSyncDocs(a, b).hist['wmh1234:a1'].ratio, 0.6);
  assert.equal(mergeSyncDocs(b, a).hist['wmh1234:a1'].ratio, 0.6);
});

test('mergeSyncDocs：墓碑时间取大', () => {
  const a = clean({ shelf: [], hist: {}, gone: { 'wmh1234:x1': 500 } });
  const b = clean({ shelf: [], hist: {}, gone: { 'wmh1234:x1': 100 } });
  assert.equal(mergeSyncDocs(a, b).gone['wmh1234:x1'], 500);
  assert.equal(mergeSyncDocs(b, a).gone['wmh1234:x1'], 500);
});

test('mergeSyncDocs：自身合并幂等', () => {
  const doc = clean({
    shelf: [book('a1', 100), book('b1', 200)],
    hist: { 'wmh1234:a1': { chapterId: 'c1', ts: 5 } },
    gone: { 'wmh1234:x1': 9 },
  });
  assert.ok(syncDocEqual(doc, mergeSyncDocs(doc, doc)));
});

test('mergeSyncDocs：满 300 部时保留刚加进来的新书', () => {
  const cloud = clean({ shelf: Array.from({ length: 300 }, (_, i) => book('old' + i, 1000 + i)), hist: {}, gone: {} });
  const phone = clean({ shelf: [1, 2, 3, 4, 5].map((i) => book('new' + i, 9000 + i)), hist: {}, gone: {} });
  const m = clean(mergeSyncDocs(cloud, phone));
  assert.equal(m.shelf.length, 300);
  assert.equal(m.shelf.filter((b) => b.id.startsWith('new')).length, 5);
});

test('syncDocEqual：书架/进度顺序不同不算变化', () => {
  const d1 = clean({
    shelf: [book('a1', 1), book('b1', 2)],
    hist: { 'wmh1234:a1': { chapterId: 'c1', ts: 1 }, 'wmh1234:b1': { chapterId: 'c2', ts: 2 } },
    gone: { 'wmh1234:x1': 1 },
  });
  const d2 = clean({
    shelf: [book('b1', 2), book('a1', 1)],
    hist: { 'wmh1234:b1': { chapterId: 'c2', ts: 2 }, 'wmh1234:a1': { chapterId: 'c1', ts: 1 } },
    gone: { 'wmh1234:x1': 1 },
  });
  assert.ok(syncDocEqual(d1, d2));
});

test('syncDocEqual：字段真的变了才算变化', () => {
  const d1 = clean({ shelf: [book('a1', 1), book('b1', 2)], hist: {}, gone: {} });
  const d2 = clean({ shelf: [book('a1', 1), book('b1', 2, { total: 999 })], hist: {}, gone: {} });
  assert.ok(!syncDocEqual(d1, d2));
});
/* ---- 设备角色与 persist 去重（2026-12-10） ---- */

test('shouldPersist：同一话位置没动，不刷新 ts', () => {
  const cur = { chapterId: 'c21', ratio: 0.30, ts: 100 };
  // 恢复进度后的 scrollTo 落回原处：不该写
  assert.equal(shouldPersist(cur, { chapterId: 'c21', ratio: 0.3005 }), false);
  // 切后台 / 关页时位置一点没动：不该写
  assert.equal(shouldPersist(cur, { chapterId: 'c21', ratio: 0.30 }), false);
  // 同一话往后翻了几页：该写
  assert.equal(shouldPersist(cur, { chapterId: 'c21', ratio: 0.35 }), true);
  // 换了一话：该写
  assert.equal(shouldPersist(cur, { chapterId: 'c22', ratio: 0.30 }), true);
  // 没有旧记录（第一次读）：该写
  assert.equal(shouldPersist(undefined, { chapterId: 'c1', ratio: 0 }), true);
});

test('newerHist：话号优先，同话才比 ts', () => {
  const old = { chapterId: 'c19', no: 19, ratio: 0.1, ts: 900 };
  const far = { chapterId: 'c21', no: 21, ratio: 0.3, ts: 100 };
  assert.equal(newerHist(old, far).chapterId, 'c21');
  assert.equal(newerHist(far, old).chapterId, 'c21');
  // 同话：ts 大的胜（此时 ts 已不再被空转的 persist 刷新，可信）
  assert.equal(newerHist({ chapterId: 'c21', no: 21, ratio: 0.3, ts: 1 }, { chapterId: 'c21', no: 21, ratio: 0.6, ts: 2 }).ratio, 0.6);
});

test('设备角色：只读不推、不同步不拉', () => {
  assert.equal(normRole('PULL'), 'pull');
  assert.equal(normRole('乱写'), 'full');
  assert.equal(normRole(undefined), 'full');
  assert.equal(canPush('full'), true);
  assert.equal(canPush('pull'), false);
  assert.equal(canPush('off'), false);
  assert.equal(canPull('full'), true);
  assert.equal(canPull('pull'), true);
  assert.equal(canPull('off'), false);
});

test('进度只读设备推送（hist 为空）不会覆盖云端进度，书架照常并入', () => {
  const cloud = clean({ shelf: [book('a1', 1)], hist: { 'wmh1234:a1': { chapterId: 'c21', no: 21, ratio: 0.3, ts: 100 } }, gone: {} });
  const pc = clean({ shelf: [book('b1', 2)], hist: {}, gone: {} });
  const m = mergeSyncDocs(cloud, pc);
  assert.equal(m.hist['wmh1234:a1'].chapterId, 'c21');
  assert.equal(m.shelf.length, 2);
});

const T0 = 1700000000000;
const hist = (no, ts) => ({ chapterId: 'c' + no, no, ratio: 0.5, ts });

test('newerHist：更远的那一话放了一周以上，判它过期', () => {
  const far = hist(30, T0);
  const near = hist(21, T0 + FAR_STALE_MS + 60000);
  assert.equal(newerHist(far, near).chapterId, 'c21');
  assert.equal(newerHist(near, far).chapterId, 'c21');   // 两个方向必须一致
});

test('newerHist：一周以内仍按话号优先', () => {
  const far = hist(30, T0 + FAR_STALE_MS);
  const near = hist(21, T0);
  assert.equal(newerHist(far, near).chapterId, 'c30');
  assert.equal(newerHist(near, far).chapterId, 'c30');
});

test('newerHist：ts 缺失时不做过期判定，退化为话号优先', () => {
  assert.equal(newerHist({ chapterId: 'c30', no: 30, ts: 0 }, hist(21, Date.now())).chapterId, 'c30');
  assert.equal(newerHist(hist(30, Date.now()), { chapterId: 'c21', no: 21, ts: 0 }).chapterId, 'c30');
});

test('mergeSyncDocs：过期的更远记录不会钉住继续阅读', () => {
  const cloud = clean({ shelf: [book('a1', 1)], hist: { 'wmh1234:a1': hist(30, T0) }, gone: {} });
  const phone = clean({ shelf: [], hist: { 'wmh1234:a1': hist(21, T0 + FAR_STALE_MS * 2) }, gone: {} });
  const m = mergeSyncDocs(cloud, phone);
  assert.equal(m.hist['wmh1234:a1'].chapterId, 'c21');
  // 反过来合并也一样：不能因为谁先谁后而结果不同
  assert.equal(mergeSyncDocs(phone, cloud).hist['wmh1234:a1'].chapterId, 'c21');
});
