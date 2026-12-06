/**
 * 章节号解析与目录清洗（纯函数，不碰网络、不碰 KV）
 *
 * 为什么单独成文件：这套规则被三个源共用，改一处就会影响全部目录，
 * 而它又完全可以在 Node 里跑（test/chapters.test.mjs 覆盖）。
 * 留在 2000 行的 index.js 里既不好读，也没法单独测。
 *
 * 术语：
 *   话号（no）—— 目录里「第 123 话」的数字；卷号换算是异次元的特例
 *   alt     —— 同一话号下源站重复上传的其它副本 id（读图时依次试）
 */

/* ---------- 章号解析（两个源共用） ---------- */

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cnToNum(raw) {
  if (/^\d+$/.test(raw)) return Number(raw);
  let total = 0;
  let unit = 0;
  for (const ch of raw) {
    if (ch in CN_DIGIT) unit = CN_DIGIT[ch];
    else if (ch === '十') {
      total += (unit || 1) * 10;
      unit = 0;
    } else if (ch === '百') {
      total += (unit || 1) * 100;
      unit = 0;
    } else if (ch === '千') {
      total += (unit || 1) * 1000;
      unit = 0;
    }
  }
  total += unit;
  return total > 0 ? total : null;
}

/** 从章节标题里取章号：第X章/话、番外N、"573 标题"、序章、完结 */
function chapNo(title) {
  const t = String(title);
  // 「卷」是图库单行本的写法（第1卷…第12卷），也算章号，否则那批章节会被丢掉
  // 支持小数（第71.5话），否则这种章节会变成「没有话号」
  let m = /第\s*(\d+(?:\.\d+)?|[零〇一二三四五六七八九十百千两]{1,6})\s*[章话話回期节節卷]/.exec(t);
  if (m) {
    const v = /^\d/.test(m[1]) ? Number(m[1]) : cnToNum(m[1]);
    if (v != null) return v;
  }
  m = /^番外\s*(\d+|[零〇一二三四五六七八九十]{1,4})/.exec(t);
  if (m) {
    const n = cnToNum(m[1]);
    return n == null ? 9000 : 9000 + n;
  }
  m = /^(\d{1,5})\s*[\s.、,，:：\-—]/.exec(t);
  if (m) return Number(m[1]);
  if (/^(序|楔子)/.test(t)) return 0;
  if (/(完结|終章|终章|大结局)/.test(t)) return 99999;
  return null;
}

/** 同一章号可能有多条（源站重复上传/串源），保留多个候选，读的时候再挑。
 *  numberer 用来替换章号解析：异次元的「卷三 177」这种写法得先换算成全局话号。
 *  判重：标题去掉标点后相同、或一条只是「第N话」另一条带标题，就算同一话；
 *  标题完全不同的两条都保留，免得源站把两话错标成同一话时被吞掉。
 *  没有话号的条目（预告、后记…）按它在原列表里的位置插回去，不丢内容。 */
function cleanChapters(entries, maxAlt = 3, numberer = chapNo) {
  const norm = (s) => {
    let t = String(s || '');
    // 源站标题里会夹 &#92; / &amp; 这类实体，先还原，否则同一条目看起来完全不同
    t = t.replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCharCode(parseInt(h, 16)));
    t = t.replace(/&#(\d+);?/g, (_, d) => String.fromCharCode(Number(d)));
    return t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  };
  const stripNo = (t) =>
    t.replace(/^第[\d零〇一二三四五六七八九十百千两.]+[章话話回期节節卷]/, '').replace(/^[\d.]+/, '');
  // 同一话号下：标题完全一致、或去掉「第N话」后副标题互相包含（「第一季完结」vs「将会遇见的人们（第一季完结）」），
  // 就算重复上传；副标题完全不同的（源站把两话错标成同一话）保留两条，别吞内容。
  const sameChapter = (a, b) => {
    if (a === b) return true;
    // 第二季及以后标了季、另一条没标，是两话而不是重传：「第97话」与「第97话 第二季首话」
    // 话号相同但各是一话（实测 105 张 / 148 张），并掉就等于吞掉一话。
    // 季 1 不算标记——重传的标题常带「（第一季完结）」这种后缀，那还是同一话。
    const later = (t) => {
      const m = SEASON.exec(t);
      return !!m && seasonOf(t) >= 2;
    };
    if (later(a) !== later(b)) return false;
    const x = stripNo(a);
    const y = stripNo(b);
    if (!x || !y) return true;
    return x.length > 1 && y.length > 1 && (x.includes(y) || y.includes(x));
  };
  const byNo = new Map();
  const nulls = [];
  let lastNo = null;
  let seq = 0;
  for (const e of entries) {
    // 第二个参数是整条 entry：有的源话号不在标题里（漫画鱼看地址里的序号），只给 name 算不出来
    const no = numberer(e.name, e);
    if (no == null) {
      nulls.push({ name: e.name, key: norm(e.name), id: e.id, anchor: lastNo, order: seq++ });
      continue;
    }
    lastNo = no;
    const groups = byNo.get(no) || [];
    const key = norm(e.name);
    let g = groups.find((x) => sameChapter(norm(x.name), key));
    if (!g) {
      g = { no, name: e.name, ids: [e.id], order: seq++ };
      groups.push(g);
      byNo.set(no, groups);
    } else if (!g.ids.includes(e.id) && g.ids.length < maxAlt) {
      g.ids.push(e.id);
    }
  }

  // 无话号条目：同标题同位置的重复项合并成一条
  const nullGroups = [];
  for (const e of nulls) {
    const g = nullGroups.find((x) => x.key === e.key && x.anchor === e.anchor);
    if (g) {
      if (!g.ids.includes(e.id) && g.ids.length < maxAlt) g.ids.push(e.id);
    } else {
      nullGroups.push({ name: e.name, key: e.key, ids: [e.id], anchor: e.anchor, order: e.order });
    }
  }

  const numbered = [...byNo.values()].flat().sort((a, b) => a.no - b.no || a.order - b.order);
  const tail = new Map(); // anchor -> 插在那一话后面的无号条目
  for (const g of nullGroups) {
    if (g.anchor == null) continue;
    const list = tail.get(g.anchor) || [];
    list.push(g);
    tail.set(g.anchor, list);
  }
  const mk = (g, no) => ({ id: g.ids[0], alt: g.ids.slice(1), name: g.name, no });
  // 出现在任何有号章节之前的无号条目（基本都是最老的预告）排最前
  const out = nullGroups.filter((g) => g.anchor == null).map((g) => mk(g, null));
  for (let i = 0; i < numbered.length; i++) {
    const g = numbered[i];
    out.push(mk(g, g.no));
    const next = numbered[i + 1];
    if (!next || next.no !== g.no) {
      for (const ng of tail.get(g.no) || []) out.push(mk(ng, null));
    }
  }
  return out;
}

/**
 * W漫画的章名有两种写法混着来：目录里是「001话 最后一战」（数字和「话」之间没空格），
 * 章节接口的最新几条又写成「413 幽冥晋域」。chapNo 的前导数字规则要求数字后面跟分隔符，
 * 碰不上「001话」这种，会算成「没有话号」——整本目录的续读位置就全丢了。
 */
function wmhNo(name) {
  const m = /^(\d{1,4})\s*[话話章回]/.exec(String(name).trim());
  if (m) return Number(m[1]);
  return chapNo(name);
}

/**
 * 漫画鱼的章节标题是「卷四 18 观山水」「第一条：生祀」「全一话」这种卷内/条目写法，
 * 靠标题算不出跨卷的连续话号（chapNo 连「第X条」都不认）。但它的章节地址
 * /9009/531.html 里的数字就是全局序号，直接拿它当话号最省事也最准。
 * 拿不到数字 id 就交回 null，让 cleanChapters 当「无话号条目」按位置插回去。
 */
function seqNo(name, entry) {
  const id = String((entry && entry.id) || '');
  return /^\d{1,6}$/.test(id) ? Number(id) : null;
}

/* ---------- 分季重编号（漫画1234 的《男子汉》这类） ---------- */

/** 「第2季 第79话」里的季号；标题不带季，就当归第一季 */
const SEASON = /第\s*(\d{1,2}|[零〇一二三四五六七八九十两]{1,3})\s*季/;

function seasonOf(name) {
  const m = SEASON.exec(String(name));
  if (!m) return 1;
  const v = /^\d+$/.test(m[1]) ? Number(m[1]) : cnToNum(m[1]);
  return v >= 1 ? v : 1;
}

/**
 * 有些站第一季排到第 206 话，第二季又从第 1 话重新数（《男子汉》就是）。
 * 直接取话号会让第二季和第一季撞号：cleanChapters 认为「第2季 第79话」与「第79话」
 * 是同一话的重传，把整季 79 条并进第一季，目录里于是只剩第一季、最新停在「第一季完结」。
 * 这里按季累加偏移，让第 2 季从第 1 季最大话号之后接着排（206 + 79 = 285），
 * 排序、续读、「最新话」都跟着对。
 *
 * 但不是所有标了季的都重新数过：《星剑大师》第一季 1~147 话，源站把第二季首话
 * 标成「第97话 第二季首话」——它延续的是总编号，不是第二季的第 1 话。
 * 这种也加 147 的偏移就变成第 244 话，排到全目录最末，「最新一话」跟着错。
 * 所以只有季内最小话号 ≤ RESTART_TOP（真的从第 1 话数起）的季才接偏移。
 */
const RESTART_TOP = 3;

function seasonNo(names) {
  const maxNo = new Map();
  const minNo = new Map();
  for (const n of names) {
    const no = chapNo(String(n).replace(SEASON, ''));
    if (no == null) continue;
    const s = seasonOf(n);
    maxNo.set(s, Math.max(maxNo.get(s) || 0, no));
    minNo.set(s, Math.min(minNo.get(s) ?? Infinity, no));
  }
  const offset = new Map();
  let acc = 0;
  for (const s of [...maxNo.keys()].sort((a, b) => a - b)) {
    // 第一季是基准：它自己从第几话开始无所谓（目录常缺前几话），后面的季接它最大话号
    const restart = s === 1 || (minNo.get(s) ?? 0) <= RESTART_TOP;
    offset.set(s, restart ? acc : 0);
    if (restart) acc += maxNo.get(s) || 0;
  }
  return (name) => {
    const no = chapNo(String(name).replace(SEASON, ''));
    if (no == null) return null;
    return (offset.get(seasonOf(name)) || 0) + no;
  };
}

/** 章号解析器：默认走通用章号。
 *  'ycymhVol' 是按「卷三 177」这类卷号+话号混排换算全局话号的解析器——
 *  异次元（ycymh）下线后暂时没有源在用，但换算逻辑和单测都留着，
 *  以后遇到同类卷号模板直接写 numberer: 'ycymhVol' 就能用。 */
function makeNumberer(kind, names) {
  if (kind === 'ycymhVol') {
    const ctx = ycAnchors(names);
    return (n) => (YC_JUNK.test(n) ? null : ycGlobalNo(n, ctx));
  }
  if (kind === 'wmhNo') return wmhNo;
  if (kind === 'seqNo') return seqNo;
  if (kind === 'seasonNo') return seasonNo(names);
  return chapNo;
}

/**
 * 规则驱动的目录页解析。
 * @param {string} text 页面 HTML
 * @param {object} rule RULES[src]
 * @param {object} opts 传给 chapters 钩子的上下文（一般是 { comicId }）
 */
/** 「卷三 177 标题」「第三卷 95 标题」「卷三 第174回」→ { v: 3, n: 177 } */
const YC_VOL = /(?:第\s*([零〇一二三四五六七八九十两]+)\s*卷|卷\s*([零〇一二三四五六七八九十两]+))\s*(?:第\s*)?(\d{1,4})/;

function ycVolOf(name) {
  const m = YC_VOL.exec(name);
  if (!m) return null;
  const v = cnToNum(m[1] || m[2]);
  const n = Number(m[3]);
  return v && n ? { v, n } : null;
}

/**
 * 收集每卷的「锚点」和卷内最大话号。
 * 站点同一话会在标题里同时写两种编号，例如「第411话 第三卷 95 君王们的下落」→ 锚点 (M=95, N=411)。
 * 注意偏移不是固定的：源站每碰到一次公告/跳号就漂 +1（316→317→318→319），
 * 所以用「不超过这一话的最近锚点」算局部偏移，而不是拿全局众数。
 */
function ycAnchors(names) {
  const maxM = new Map();
  const anchors = new Map();
  for (const name of names) {
    const v = ycVolOf(name);
    if (!v) continue;
    maxM.set(v.v, Math.max(maxM.get(v.v) || 0, v.n));
    const g = /^第\s*(\d{1,5})\s*[话話章回]/.exec(name);
    if (!g) continue;
    const list = anchors.get(v.v) || [];
    list.push([v.n, Number(g[1])]);
    anchors.set(v.v, list);
  }
  for (const [k, list] of anchors) {
    list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    anchors.set(k, list.filter((x, i) => i === 0 || x[0] !== list[i - 1][0] || x[1] !== list[i - 1][1]));
  }
  return { maxM, anchors };
}

/** 卷内局部偏移：同号有多条脏数据时取 N 最大的那条（保持单调） */
function ycLocalOffset(ctx, v, m) {
  const list = ctx.anchors.get(v);
  if (!list || !list.length) return null;
  let pick = list[0];
  for (const [M, N] of list) if (M <= m) pick = [M, N];
  return pick[1] - pick[0];
}

/** 某一卷的偏移；卷里没有锚点就从相邻卷顺延（后一卷紧接前一卷最大话号） */
function ycOffset(ctx, v, m) {
  const list = ctx.anchors.get(v);
  if (list && list.length) {
    return m == null ? list[0][1] - list[0][0] : ycLocalOffset(ctx, v, m);
  }
  const vols = [...ctx.maxM.keys()].sort((a, b) => a - b);
  const below = vols.filter((x) => x < v && ctx.anchors.get(x)).pop();
  if (below != null) return ycLocalOffset(ctx, below, ctx.maxM.get(below)) + ctx.maxM.get(below);
  const above = vols.find((x) => x > v && ctx.anchors.get(x));
  if (above != null) return ycOffset(ctx, above, null) - ctx.maxM.get(v);
  return null;
}

/** 章号优先级：第N话 > 卷X M（换算）> "N 标题" > 第X条 */
function ycGlobalNo(name, ctx) {
  let m = /^第\s*(\d{1,5}|[零〇一二三四五六七八九十百两]{1,5})\s*[话話章回]/.exec(name);
  if (m) return cnToNum(m[1]);
  const v = ycVolOf(name);
  if (v) {
    const off = ycOffset(ctx, v.v, v.n);
    if (off != null) return off + v.n;
  }
  m = /^(\d{1,5})\s*[\s.、,，:：\-—]/.exec(name);
  if (m) return Number(m[1]);
  m = /^第\s*([零〇一二三四五六七八九十百两]+)\s*条/.exec(name);
  if (m) return cnToNum(m[1]);
  return null;
}

/** 站点公告/请假条，占着章节位但不是正文 */
const YC_JUNK = /公告|通知|请假|停更|休刊|感言|致歉|说明|抽奖|活动|延更|上架|延迟|更新计划|不更/;


/* 解析逻辑的指纹：把参与解析的函数和正则跑一遍源码做个非加密哈希。
 * 目录缓存（边缘 10 分钟 + 浏览器 SW）都按这个值分键/校验——改了 chapters.js
 * 里任何一条清洗规则，指纹自动变，旧缓存当次就作废，不用谁去手动改版本号。
 * 「男子汉少了一整季」那次就是因为边缘缓存只哈希了 rules.js，改 chapters.js 完全没被感知。 */
function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

const PARSER_SIG =
  'p' +
  fnv1a(
    [
      cnToNum, chapNo, cleanChapters, wmhNo, seqNo, seasonOf, seasonNo, makeNumberer,
      ycVolOf, ycAnchors, ycLocalOffset, ycGlobalNo, YC_JUNK,
    ]
      .map(String)
      .join('\u0000')
  );

export { cnToNum, chapNo, cleanChapters, makeNumberer, ycVolOf, wmhNo, seqNo, seasonNo, PARSER_SIG };
