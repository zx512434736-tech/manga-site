import test from 'node:test';
import assert from 'node:assert/strict';
import { chStoreKey, packChapter, unpackChapter, CH_STORE_TTL } from '../src/chstore.js';

test('KV 键：缺 comic / alt 用占位符，彼此不撞键', () => {
  const a = chStoreKey({ src: 'wmh1234', id: '25517-123' });
  const b = chStoreKey({ src: 'wmh1234', comicId: '', id: '25517-123' });
  assert.equal(a, b, '空串与 undefined 应当等价');
  assert.equal(a, 'chv1:wmh1234:-:25517-123');

  const withComic = chStoreKey({ src: 'wmh1234', comicId: '25517', id: '123' });
  const noComic = chStoreKey({ src: 'wmh1234', id: '123' });
  assert.notEqual(withComic, noComic, '带了漫画 id 就不能和没带的撞键');

  const alt = chStoreKey({ src: 'wmh1234', comicId: '25517', id: '123', alt: '2' });
  assert.notEqual(alt, withComic, '同话不同副本必须是两个键');
  assert.ok(alt.endsWith(':2'));
});

test('KV 键：源名在前，不能被 src 里塞冒号串到别的源', () => {
  // 键是纯字符串拼接，源名由 SOURCES 固定（不含冒号），这里只是把假设钉住
  const k = chStoreKey({ src: 'wmh1234', comicId: '9', id: '1' });
  assert.equal(k.split(':')[1], 'wmh1234');
});

test('pack → unpack 往返不丢字段', () => {
  const images = ['https://cdn.example.com/1.jpg', 'https://cdn.example.com/2.webp'];
  const packed = packChapter({ src: 'wmanhua', title: '第12话 起风了', images });
  assert.equal(packed.v, 1);
  assert.equal(packed.images.length, 2);

  const back = unpackChapter(JSON.parse(JSON.stringify(packed)));
  assert.equal(back.title, '第12话 起风了');
  assert.deepEqual(back.images, images);
  assert.equal(back.ageSec, 0);
});

test('pack：过滤非 http 地址与空串（宁可少页，不要让阅读器白屏）', () => {
  const packed = packChapter({
    src: 'wmanhua',
    title: 't',
    images: ['https://a/1.jpg', '', null, undefined, 'data:image/png;base64,xx', '/kantu/2.jpg', 42],
  });
  assert.deepEqual(packed.images, ['https://a/1.jpg']);
});

test('pack：整份都不合法时返回 null（不写空清进 KV）', () => {
  assert.equal(packChapter({ src: 'x', title: 't', images: [] }), null);
  assert.equal(packChapter({ src: 'x', title: 't', images: ['//cdn/1.jpg'] }), null);
  assert.equal(packChapter({ src: 'x', title: 't' }), null);
});

test('unpack：形状不对就当没存过', () => {
  assert.equal(unpackChapter(null), null);
  assert.equal(unpackChapter('str'), null);
  assert.equal(unpackChapter({ v: 2, images: ['https://a/1.jpg'] }), null, '版本不符要回源');
  assert.equal(unpackChapter({ v: 1, images: 'nope' }), null);
  assert.equal(unpackChapter({ v: 1, images: [] }), null);
  assert.equal(unpackChapter({ v: 1, images: ['ftp://a/1.jpg'] }), null);
});

test('unpack：给出年龄，便于判断兜底数据有多旧', () => {
  const old = { v: 1, title: 't', images: ['https://a/1.jpg'], ts: Date.now() - 86400 * 1000 };
  const got = unpackChapter(old);
  assert.ok(got.ageSec >= 86390 && got.ageSec <= 86500, `ageSec=${got.ageSec}`);
});

test('30 天过期：KV 的 expirationTtl 用这个值', () => {
  assert.equal(CH_STORE_TTL, 30 * 24 * 3600);
});
