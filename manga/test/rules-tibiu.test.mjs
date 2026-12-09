import test from 'node:test';
import assert from 'node:assert/strict';
import { RULES, parseTibiuChapters, parseTibiuMeta, parseSearchByRule } from '../src/rules.js';

/* TIBIU 的两个解析面：
 *  1. 目录接口 /index.php/api/comic/chapter?mid=   → { code, data:[{id,name,…}] }
 *  2. 章节页里 <script id="comicReaderConfig" type="application/json"> 的 pages[].img
 * 这里锁住三条容易回退的行为：不按 id 排序、跨季接续编号、JSON 块坏掉时的兜底。 */

const api = (list) => JSON.stringify({ code: 1, data: list });
const ch = (id, name) => ({ id: String(id), name, pnum: '10', addtime: '2026-12-09', vip: 0 });

test('tibiu 目录：不按 id 排序，保持接口给的发布顺序', () => {
  // 实测倒挂：第66话 id 1445259 比第67话 id 1445256 大
  const got = parseTibiuChapters(
    api([ch(1445240, '第2季 第65话'), ch(1445259, '第2季 第66话'), ch(1445256, '第2季 第67话')])
  );
  assert.deepEqual(
    got.chapters.map((c) => c.name),
    ['第2季 第65话', '第2季 第66话', '第2季 第67话']
  );
});

test('tibiu 目录：第二季重新数话，话号接在第一季最大话号之后', () => {
  const got = parseTibiuChapters(
    api([ch(1, '第205话'), ch(2, '第206话 第一季完结'), ch(3, '第2季 第1话'), ch(4, '第2季 第2话')])
  );
  assert.deepEqual(
    got.chapters.map((c) => c.no),
    [205, 206, 207, 208]
  );
  assert.equal(got.count, 4);
});

test('tibiu 目录：接口哪天翻成新→旧，按首尾话号纠一次', () => {
  const got = parseTibiuChapters(api([ch(4, '第2季 第2话'), ch(3, '第2季 第1话'), ch(2, '第206话')]));
  assert.deepEqual(
    got.chapters.map((c) => c.name),
    ['第206话', '第2季 第1话', '第2季 第2话']
  );
});

test('tibiu 目录：无话号条目保留（no 为 null），不是丢掉', () => {
  const got = parseTibiuChapters(api([ch(1, '【免费】特别篇'), ch(2, '第1话')]));
  assert.equal(got.chapters.length, 2);
  assert.equal(got.chapters[0].no, null);
  assert.equal(got.chapters[1].no, 1);
});

test('tibiu 目录：不是 JSON 时返回空，不抛错', () => {
  assert.deepEqual(parseTibiuChapters('<html>被拦了</html>'), { chapters: [], count: 0 });
});

test('tibiu 元数据：从 detail 接口取 name / author / pic', () => {
  const got = parseTibiuMeta(
    JSON.stringify({
      code: 1,
      msg: 'Comic detail',
      data: {
        id: 53393,
        name: '男子汉',
        author: 'Ha Neulso/Ziangwei/Dogado',
        pic: 'https://s3-aws.tibiu.xyz/dax/manwa/comic/cover/30904.jpg',
        latest_chapter: '第2季 第80话',
      },
    })
  );
  assert.deepEqual(got, {
    title: '男子汉',
    author: 'Ha Neulso/Ziangwei/Dogado',
    cover: 'https://s3-aws.tibiu.xyz/dax/manwa/comic/cover/30904.jpg',
  });
});

test('tibiu 元数据：作品不存在（code 0）或非 JSON 时给空对象，不抛错', () => {
  assert.deepEqual(parseTibiuMeta(JSON.stringify({ code: 0, msg: 'Comic not found' })), {});
  assert.deepEqual(parseTibiuMeta('<html>被限流了</html>'), {});
});

const readerPage = (cfg) =>  `<html><body><div class="cr-body"></div>` +
  `<script id="comicReaderConfig" type="application/json">${JSON.stringify(cfg)}</script>` +
  `</body></html>`;

test('tibiu 章节：从 comicReaderConfig 取 pages[].img', async () => {
  const out = await RULES.tibiu.chapter.images({
    text: readerPage({
      mid: 53393,
      cid: 1462487,
      chapterName: '第2季 第80话',
      pages: [
        { id: 1, img: 'https://s3-aws.tibiu.xyz/dax/manwa/comic/chapter/30904/31540931/0001.webp' },
        { id: 2, img: 'https://s3-aws.tibiu.xyz/dax/manwa/comic/chapter/30904/31540931/0002.webp' },
      ],
    }),
  });
  assert.equal(out.title, '第2季 第80话');
  assert.deepEqual(out.images, [
    'https://s3-aws.tibiu.xyz/dax/manwa/comic/chapter/30904/31540931/0001.webp',
    'https://s3-aws.tibiu.xyz/dax/manwa/comic/chapter/30904/31540931/0002.webp',
  ]);
});

test('tibiu 章节：JSON 块坏掉时按 "img":"…" 兜底', async () => {
  const text = `<script id="comicReaderConfig" type="application/json">{"pages":[{"img":"https:\\/\\/s3-aws.tibiu.xyz\\/a\\/0001.webp"</script>`;
  const out = await RULES.tibiu.chapter.images({ text });
  assert.deepEqual(out.images, ['https://s3-aws.tibiu.xyz/a/0001.webp']);
});

test('tibiu 章节：一页都没有时给空数组（页面是别的模板）', async () => {
  const out = await RULES.tibiu.chapter.images({ text: '<html><body>404</body></html>' });
  assert.deepEqual(out.images, []);
});

/* ---------- 搜索 / 更新榜：JSON 接口版规则 ----------
 * 这两个能力 2026-12-10 晚才补上，是「换源到 TIBIU」「最近更新里有 TIBIU」的数据源。
 * 锁三件事：字段映射对不对、占位封面有没有被当封面、时间戳有没有按东八区显示。 */

const searchApi = (list) => JSON.stringify({ code: 1, msg: '漫画列表', data: list });

test('tibiu 搜索：按字段名取值，id 一律转成字符串', () => {
  const got = parseSearchByRule(
    searchApi([
      {
        id: 53393,
        name: '男子汉',
        author: 'Ha Neulso',
        pic: 'https://s3-aws.tibiu.xyz/dax/manwa/comic/cover/30904.jpg',
        chapter_name: '第2季 第80话',
        addtime: 1796810425,
      },
    ]),
    RULES.tibiu
  );
  assert.equal(got.length, 1);
  assert.equal(got[0].id, '53393');
  assert.equal(got[0].title, '男子汉');
  assert.equal(got[0].author, 'Ha Neulso');
  assert.equal(got[0].latest, '第2季 第80话');
  assert.equal(got[0].cover, 'https://s3-aws.tibiu.xyz/dax/manwa/comic/cover/30904.jpg');
  assert.match(got[0].time, /^\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('tibiu 搜索：pic 为空时退到 picxa，站点自己的 empty.png 不能当封面', () => {
  const got = parseSearchByRule(
    searchApi([
      {
        id: '1',
        name: 'A',
        pic: '',
        picxa: 'https://s3-aws.tibiu.xyz/cover/1.webp',
        picx: 'http://cache.tibiu.net/packs/mccms/empty.png',
      },
      { id: '2', name: 'B', pic: '', picxa: '', picx: 'http://cache.tibiu.net/packs/mccms/empty.png' },
    ]),
    RULES.tibiu
  );
  assert.equal(got[0].cover, 'https://s3-aws.tibiu.xyz/cover/1.webp');
  assert.equal(got[1].cover, '');
});

test('tibiu 更新榜：取 data.latest，最新话字段是 latest_chapter_name', () => {
  const got = parseSearchByRule(
    JSON.stringify({
      code: 1,
      data: {
        latest: [
          { id: 81484, name: '我珍贵的军营日记', author: '호각', pic: 'https://s3-aws.tibiu.xyz/x.webp', latest_chapter_name: '第10话', addtime: 1796810425 },
        ],
        ascension: [{ id: 472, name: '无根树', latest_chapter_name: '第105话' }],
      },
    }),
    { search: RULES.tibiu.recent }
  );
  assert.equal(got.length, 1, '只认 latest 段，不要把 ascension 也当成更新');
  assert.equal(got[0].title, '我珍贵的军营日记');
  assert.equal(got[0].latest, '第10话');
});

test('tibiu 搜索/更新榜：被限流（HTML）或 code 0 时返回空数组，不抛错', () => {
  assert.deepEqual(parseSearchByRule('<html>ECONNRESET</html>', RULES.tibiu), []);
  assert.deepEqual(parseSearchByRule(JSON.stringify({ code: 0, data: [] }), RULES.tibiu), []);
  assert.deepEqual(parseSearchByRule(JSON.stringify({ code: 1, data: {} }), RULES.tibiu), []);
});
