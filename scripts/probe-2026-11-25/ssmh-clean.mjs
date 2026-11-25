import fs from "node:fs";
// 一次性诊断脚本：把思思漫画某一部的章节列表抓下来，清洗后输出「干净章节表」
// 不参与线上 Worker，只用来验证方案可行性。
//
// 用法：node tools/ssmh-clean.mjs [漫画拼音ID]
// 默认 gzxd（诡浊仙道）

const SLUG_ID = process.argv[2] || 'gzxd';
const ORIGIN = 'https://m.sisimanhua.com';
const DETAIL = `${ORIGIN}/manhua/${SLUG_ID}/`;
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const NOISE = /请假|請假|预告|預告|公告|通知|感言|澄清|停更|休刊|上架|致歉|说明|說明|公告栏/;

// ---------- 工具 ----------
async function get(url, tries = 2) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'user-agent': UA, accept: 'text/html,*/*' },
        signal: AbortSignal.timeout(20000),
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.text();
    } catch (e) {
      if (i === tries - 1) throw e;
      await new Promise((s) => setTimeout(s, 400));
    }
  }
}

const CN = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

// 「第一百一十二章」「第十话」「第116话」→ 数字
function chapterNo(title) {
  const m = /第\s*([零〇一二三四五六七八九十百千两\d]+)\s*[章话話回]/.exec(title);
  if (!m) return null;
  const raw = m[1];
  if (/^\d+$/.test(raw)) return Number(raw);
  let total = 0;
  let section = 0;
  let unit = 0;
  for (const ch of raw) {
    if (ch in CN) unit = CN[ch];
    else if (ch === '十') {
      section += (unit || 1) * 10;
      unit = 0;
    } else if (ch === '百') {
      section += (unit || 1) * 100;
      unit = 0;
    } else if (ch === '千') {
      section += (unit || 1) * 1000;
      unit = 0;
    }
  }
  total = section + unit;
  return total > 0 ? total : null;
}

// 从阅读页取出图片列表（明文 base64，$qingtiandy$ 分隔）
function parseImgList(html) {
  const m = /var qTcms_S_m_murl_e="([^"]*)"/.exec(html);
  if (!m) return null;
  let raw;
  try {
    raw = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return null;
  }
  const imgs = raw.split('$').filter((p) => /^https?:\/\//i.test(p));
  return imgs;
}

// 图片路径里的「内部章序」两种形态：
//   .../scomic/<slug>/0/116-zkpu/1.jpg      → 116
//   .../hp/<slug>/69/1_<hash>.webp          → 69
function innerIndex(url) {
  let m = /\/0\/(\d+)-[a-z0-9]+\//i.exec(url);
  if (m) return Number(m[1]);
  m = /\/hp\/[^/]+\/(\d+)\//i.exec(url);
  return m ? Number(m[1]) : null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

// ---------- 主流程 ----------
const t0 = Date.now();
const detail = await get(DETAIL);

// 章节条目：<a href="/manhua/<id>/<章id>.html" ...><span>标题</span></a>
const raw = [];
const re = new RegExp(`<a href="(\\/manhua\\/${SLUG_ID}\\/(\\d+)\\.html)"[^>]*>\\s*<span>(.*?)<\\/span>`, 'g');
let m;
while ((m = re.exec(detail))) {
  raw.push({ href: m[1], cid: m[2], title: m[3].replace(/<[^>]+>/g, '').replace(/&[a-z]+;/gi, ' ').trim() });
}

console.log(`# 详情页: ${DETAIL}`);
console.log(`# 原始章节条目: ${raw.length}`);
console.log(`# 开始逐条校验图片（并发 4）…\n`);

// 逐条校验：标题章号 + 是否为同一部漫画
const checked = await mapLimit(raw, 4, async (e) => {
  const row = { ...e, no: chapterNo(e.title), noise: NOISE.test(e.title) };
  try {
    const html = await get(`${ORIGIN}${e.href}`);
    const imgs = parseImgList(html);
    row.pages = imgs ? imgs.length : 0;
    row.first = imgs && imgs[0] ? imgs[0] : null;
    row.host = row.first ? new URL(row.first).host : null;
    row.inner = row.first ? innerIndex(row.first) : null;
    row.sameComic = null; // 稍后按全体统计出的 slug 判定
    row.err = null;
  } catch (err) {
    row.pages = 0;
    row.sameComic = false;
    row.err = String(err).slice(0, 80);
  }
  return row;
});

// 先统计所有图片路径里的漫画 slug，取出现最多的那个作为「本部」
const slugCount = {};
for (const r of checked) {
  if (!r.first) continue;
  const m2 = /scomic\/([a-z0-9\-]+)\//i.exec(r.first);
  if (m2) slugCount[m2[1].toLowerCase()] = (slugCount[m2[1].toLowerCase()] || 0) + 1;
}
const ranked = Object.entries(slugCount).sort((a, b) => b[1] - a[1]);
const FULL_SLUG = ranked.length ? ranked[0][0] : null;
// 系列名：slug 的第一段（guizhuoxiandao-sudongdongman → guizhuoxiandao）
const SERIES = FULL_SLUG ? FULL_SLUG.split('-')[0] : null;
console.log(`## 〇、图片路径里的漫画 slug 分布（出现次数）`);
for (const [s, n] of ranked.slice(0, 6)) console.log(`  ${s}  ${n}`);
console.log(`  → 判定本部：完整 slug = ${FULL_SLUG || '(未识别)'}   系列名 = ${SERIES || '-'}\n`);

// 三档打标：主 CDN / 同源另一库 / 串源
for (const r of checked) {
  const u = (r.first || '').toLowerCase();
  r.sameComic = !!(u && SERIES && u.includes(SERIES));
  r.tier = !u ? null : u.includes(FULL_SLUG) ? 'main' : r.sameComic ? 'alt' : null;
}

const good = checked.filter((r) => r.sameComic && r.no && !r.noise);const noise = checked.filter((r) => r.noise);
const wrongComic = checked.filter((r) => !r.noise && !r.sameComic);
const noNo = checked.filter((r) => !r.noise && r.sameComic && !r.no);

console.log('## 一、分类统计');
console.log(`  总条目            ${checked.length}`);
console.log(`  同部漫画 + 有章号  ${good.length}   ← 可用`);
console.log(`  杂质(请假/预告…)   ${noise.length}`);
console.log(`  串源/取不到图      ${wrongComic.length}`);
console.log(`  同部但无章号       ${noNo.length}`);
console.log();

console.log('## 二、串源 / 取不到图的条目（这些必须剔掉）');
for (const r of wrongComic.slice(0, 12)) {
  console.log(`  ${r.cid}  ${r.title.padEnd(18)} host=${r.host || '-'} ${r.err || ''}`);
}
if (wrongComic.length > 12) console.log(`  …还有 ${wrongComic.length - 12} 条`);
console.log();

console.log('## 三、杂质条目');
for (const r of noise) console.log(`  ${r.cid}  ${r.title}  (同部=${r.sameComic} 图=${r.pages})`);
console.log();

// 去重：同一章号若有多条，优先「主库（包子官方 CDN）」；同档再比页数
const rank = (r) => (r.tier === 'main' ? 100000 : 0) + Math.min(r.pages, 9999);
const byNo = new Map();
const dupInfo = [];
for (const r of good) {
  const prev = byNo.get(r.no);
  if (!prev) {
    byNo.set(r.no, r);
    continue;
  }
  dupInfo.push([prev, r]);
  byNo.set(r.no, rank(r) > rank(prev) ? r : prev);
}

const final = [...byNo.values()].sort((a, b) => a.no - b.no);
const maxNo = final.length ? final[final.length - 1].no : 0;
const present = new Set(final.map((r) => r.no));
const missing = [];
for (let i = 1; i <= maxNo; i++) if (!present.has(i)) missing.push(i);

console.log('## 四、去重结果');
console.log(`  重复章号组数: ${dupInfo.length}`);
console.log(`  清洗后章数:   ${final.length}  （1…${maxNo}）`);
console.log(`  缺失章号:     ${missing.length ? missing.join(', ') : '无'}`);
const innerSeq = final.map((r) => r.inner).filter((x) => x != null);
const nonMono = [];
for (let i = 1; i < innerSeq.length; i++) if (innerSeq[i] <= innerSeq[i - 1]) nonMono.push(i);
console.log(`  内部章序单调递增: ${nonMono.length === 0 ? '是（顺序可信）' : `否，断点 ${nonMono.length} 处`}`);
console.log();

console.log('## 五、清洗后：图床 × 库类型分布');
const hostCount = {};
for (const r of final) {
  const k = `${r.host}  [${r.tier}]`;
  hostCount[k] = (hostCount[k] || 0) + 1;
}
for (const [h, n] of Object.entries(hostCount).sort((a, b) => b[1] - a[1])) console.log(`  ${h}  ${n} 章`);
console.log();

console.log('## 六、异常点');
const altInFinal = final.filter((r) => r.tier === 'alt');
console.log(`  最终表里来自「非主库」的章: ${altInFinal.length}`);
for (const r of altInFinal) console.log(`    ${r.no}  ${r.title}  ${r.host}  ${r.pages}页`);
const breaks = [];
for (let i = 1; i < final.length; i++) {
  const a = final[i - 1].inner;
  const b = final[i].inner;
  if (a != null && b != null && b <= a) breaks.push(`${final[i - 1].no}(${a}) → ${final[i].no}(${b})`);
}
console.log(`  内部章序逆序处: ${breaks.length ? breaks.join(' / ') : '无'}`);
console.log();

// 落地两个文件
const lines = final.map((r) => `${r.no}\t${r.title.replace(/\//g, '／')}\t${r.cid}\t${r.inner}\t${r.pages}\t${r.host}\t${r.tier}`);
fs.writeFileSync(
  `tools/ssmh-clean-${SLUG_ID}.tsv`,
  '章号\t标题\t章节id\t内序\t页数\t图床\t库\n' + lines.join('\n') + '\n',
  'utf8'
);
fs.writeFileSync(
  `tools/ssmh-clean-${SLUG_ID}.json`,
  JSON.stringify(
    {
      comic: SLUG_ID,
      fullSlug: FULL_SLUG,
      series: SERIES,
      totalRaw: checked.length,
      usable: good.length,
      final: final.map((r) => ({ no: r.no, title: r.title, cid: r.cid, inner: r.inner, pages: r.pages, host: r.host, tier: r.tier })),
      dropped: checked.filter((r) => !r.sameComic).map((r) => ({ cid: r.cid, title: r.title, host: r.host })),
      noise: noise.map((r) => ({ cid: r.cid, title: r.title })),
      missing,
    },
    null,
    1
  ),
  'utf8'
);
console.log(`# 已写出 tools/ssmh-clean-${SLUG_ID}.tsv 与 .json`);

console.log('## 七、清洗后的章节表（全量）');
for (const r of final) {
  console.log(`  ${String(r.no).padStart(3)}  ${r.title.padEnd(24)} id=${r.cid}  内序=${String(r.inner).padStart(3)}  ${String(r.pages).padStart(3)}页  ${r.tier === 'alt' ? 'alt ' : ''}${r.host}`);
}
console.log(`# 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
