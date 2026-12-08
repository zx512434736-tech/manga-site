// @ts-check
/* 纯函数层：不碰 DOM、不碰 localStorage、不依赖任何模块。
 * 这是整个前端唯一启用 JSDoc 类型检查的文件（jsconfig.json 里 checkJs=false，
 * 其余模块靠 `// @ts-check`  opt-in）。放在最底层，谁都能引用而不会成环。 */

/**
 * @typedef {Object} BookLike
 * @property {string} [src]
 * @property {string|number} [id]
 * @property {string} [title]
 * @property {string} [author]
 */

/** @param {unknown} [s] @returns {string} */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// v=2 用于绕开浏览器里已缓存的旧图（图片是 immutable 长缓存）
/** @param {string} [u] @returns {string} */
const imgUrl = (u) => (u ? '/img?u=' + encodeURIComponent(u) + '&v=2' : '');

// 没封面时用标题首字当占位
/** @param {unknown} [t] @returns {string} */
const firstChar = (t) => {
  const s = String(t || '').replace(/\s/g, '');
  return s ? s.slice(0, 1).toUpperCase() : '?';
};

/** 封面内容：有地址就 <img loading=lazy>，没有就首字占位（src 传 imgUrl() 的结果）
 * @param {string} src
 * @param {unknown} [title]
 * @returns {string}
 */
const coverInner = (src, title) => {
  const ch = esc(firstChar(title));
  return src ? `<img src="${src}" alt="" loading="lazy" decoding="async" data-ph="${ch}">` : ch;
};

// 一章列表里的最大话号。用话号而不是章节条数：源站有重复上传，条数会抖，话号是单调的
/** @param {Array<{ no?: number|null }>} [chs] @returns {number} */
const maxNoOf = (chs) => {
  let m = 0;
  for (const c of chs || []) if (typeof c.no === 'number' && c.no > m) m = c.no;
  return m;
};

// 从章节名里取话号（老阅读记录没存 no 时兜底）
/** @param {unknown} [name] @returns {number|null} */
const noFromName = (name) => {
  const t = String(name || '');
  let m = /第\s*(\d{1,5})\s*[章话話回期节節卷]/.exec(t);
  if (m) return Number(m[1]);
  m = /^番外\s*(\d{1,4})/.exec(t);
  if (m) return 9000 + Number(m[1]);
  m = /^(\d{1,5})\s*[\s.、,，:：\-—]/.exec(t);
  if (m) return Number(m[1]);
  if (/^(序|楔子)/.test(t)) return 0;
  return null;
};

/** 阅读进度 / 已读的键：必须带源，否则图库和漫画1234 的纯数字 ID 会互相覆盖
 * @param {string} [src]
 * @param {string|number} [id]
 * @returns {string}
 */
const itemKey = (src, id) => (src || 'msd') + ':' + id;

/** @param {unknown} [s] @returns {string} */
const shelfTitle = (s) =>
  String(s || '').toLowerCase().replace(/[\s_\-—:：、,，.。!！?？()（）【】\[\]\/\\'"“”‘’·~～]+/g, '');

/** 分桶用的键：sameBook 只可能命中「同源 + 书名归一化后相同」的条目，
 *  所以先按这个键分桶再比，和全表比完全等价，复杂度却从 O(n²) 降到 O(n)。
 * @param {BookLike} b
 * @returns {string}
 */
const bookKey = (b) => (b.src || 'msd') + '|' + shelfTitle(b.title);

/** 目录按话号排一遍。源站列表顺序不保证——漫画1234 会把后补的「第97话 第二季首话」
 *  塞在目录末尾，前端再一倒序，它就顶到「最新一话」的位置上，看着像第 97 话重复。
 *  无话号的条目（预告、设定图）跟着它前面那一话走：既不被扔到最前，也不会丢。
 * @param {Array<{ name?: string, no?: number|null }>} [list]
 * @returns {Array<any>}
 */
const sortChapters = (list) => {
  let last = -1;
  const keyed = (list || []).map((ch, i) => {
    const no = typeof ch.no === 'number' ? ch.no : noFromName(ch.name);
    if (no != null) last = no;
    return { ch, i, k: no != null ? no : last + 0.5 };
  });
  keyed.sort((a, b) => a.k - b.k || a.i - b.i);
  return keyed.map((x) => x.ch);
};

/** 目录的计数口径：源站有的按「话」连载，有的按「卷」打包，还有一半一半的。
 *  W漫画的《海贼王》目录就是混合的：前 105 条是「1卷…105卷」（每卷一整卷、209 张图），
 *  后面 300 条是「901话…1200话」。照抄「共 N 话」会写成「共 405 话，最新：第1200话」，
 *  同一行里自相矛盾；一律改成「卷」同样不对。所以按实际构成来写。
 * @param {Array<{ name?: string }>} [chs]
 * @returns {{ unit: '卷'|'话'|'项', vol: number, chap: number }}
 */
const unitStat = (chs) => {
  let vol = 0;
  let chap = 0;
  for (const c of chs || []) {
    const name = String((c && c.name) || '');
    if (/[卷捲冊册]/.test(name)) vol++;
    else if (/[话話回章集期]/.test(name)) chap++;
  }
  // 两种都占一定比例才算混合；零星几条（番外、设定图）不影响口径
  const mix = vol >= 3 && chap >= 3;
  return { unit: mix ? '项' : vol > chap ? '卷' : '话', vol, chap };
};

/** 计数单位：「卷」「话」或「项」
 * @param {Array<{ name?: string }>} [chs] @returns {'卷'|'话'|'项'} */
const unitOf = (chs) => unitStat(chs).unit;

/** 混合目录的构成说明（「105 卷 + 300 话」）；单一目录返回空串
 * @param {Array<{ name?: string }>} [chs] @returns {string} */
const unitDetail = (chs) => {
  const { unit, vol, chap } = unitStat(chs);
  return unit === '项' ? `${vol} 卷 + ${chap} 话` : '';
};

/** 章节的话号：优先源站给的 no，其次从名字里取。
 *  卷制目录（「105卷」）走 noFromName 取不到，退到名字里第一个数字——
 *  「跳到第 N 话」只要有个大致刻度就够，不强求语义精确。
 * @param {{ no?: number|null, name?: string }} [ch]
 * @returns {number|null}
 */
const chNo = (ch) => {
  if (!ch) return null;
  if (typeof ch.no === 'number' && isFinite(ch.no)) return ch.no;
  const n = noFromName(ch.name);
  if (n != null) return n;
  const m = /(\d{1,5})/.exec(String(ch.name || ''));
  return m ? Number(m[1]) : null;
};

/** 「跳到第 N 话」该落到哪一章：先找话号恰好是 N 的，没有再找话号大于 N 里最小的那一个。
 *  混合目录里 105 卷之后直接跳到 901 话，这时跳 200 只能落到 901 话——
 *  这是能给出的最好答案，比回一句「没有这一话」有用。
 * @param {Array<{ no?: number|null, name?: string }>} chs
 * @param {number|string} n
 * @returns {any}
 */
const jumpTarget = (chs, n) => {
  const want = Number(n);
  if (!want || !isFinite(want) || want < 0) return null;
  let next = null;
  let nextNo = Infinity;
  for (const c of chs || []) {
    const no = chNo(c);
    if (no == null) continue;
    if (no === want) return c;
    if (no > want && no < nextNo) { nextNo = no; next = c; }
  }
  return next;
};

export { esc, imgUrl, firstChar, coverInner, maxNoOf, noFromName, chNo, jumpTarget, sortChapters, itemKey, shelfTitle, bookKey, unitOf, unitDetail, unitStat };
