#!/usr/bin/env node
/**
 * 源站准入体检 —— 接一个新源之前先跑一遍，判断值不值得接。
 *
 * 起因：包子漫画那轮把规则整套写完、快照也抓了，最后才发现「最新话锁在自家 App」，
 * 网页端永远慢一话，当不了主力源，只能下线。那部分工作是纯沉没成本。
 * 这个脚本用几个探测点，把这类「结构性不适合」的问题在动手写规则之前暴露出来。
 *
 * 用法：
 *   node tools/probe-source.mjs https://www.example.com
 *   node tools/probe-source.mjs example.com \
 *     --comic   https://www.example.com/comic/623.html \
 *     --chapter https://www.example.com/chapter/623-1.html \
 *     --name    示例漫画
 *
 * 只读：只发 GET，不写文件、不改配置。
 * 局限：本机出口不等于 Cloudflare 边缘出口，脚本会单独标出这一点。
 */
import { UA, MOBILE_UA } from '../src/ua.js';

/* ---------- 参数 ---------- */

function parseArgs(argv) {
  const out = { target: '', comic: '', chapter: '', name: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--comic') out.comic = argv[++i] || '';
    else if (a === '--chapter') out.chapter = argv[++i] || '';
    else if (a === '--name') out.name = argv[++i] || '';
    else if (a === '-h' || a === '--help') out.help = true;
    else if (!a.startsWith('--') && !out.target) out.target = a;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || !args.target) {
  console.log(`源站准入体检

用法：
  node tools/probe-source.mjs <站点地址> [--comic <详情页>] [--chapter <章节页>] [--name <显示名>]

例：
  node tools/probe-source.mjs https://www.wmanhua.com \\
    --comic https://www.wmanhua.com/comic/623.html \\
    --chapter https://www.wmanhua.com/chapter/623-1058025.html

给得越全，判断越准；只给站点地址也能看出可达性、反爬和有没有内容。`);
  process.exit(args.target ? 0 : 1);
}

/* ---------- 小工具 ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 归一化成 origin：允许只给域名，允许带路径（取根） */
function normalizeOrigin(input) {
  let s = String(input).trim();
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    return new URL(s).origin;
  } catch {
    return '';
  }
}

const origin = normalizeOrigin(args.target);
if (!origin) {
  console.error(`看不懂这个地址：${args.target}`);
  process.exit(1);
}

/** GET 一份页面；失败也返回结构化结果，不抛 */
async function getPage(url, { referer = '', ua = UA, ms = 15000 } = {}) {
  const t = Date.now();
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'user-agent': ua,
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9',
        ...(referer ? { referer } : {}),
      },
      signal: AbortSignal.timeout(ms),
    });
    const buf = await res.arrayBuffer();
    return {
      status: res.status,
      ok: res.ok,
      ms: Date.now() - t,
      size: buf.byteLength,
      ctype: res.headers.get('content-type') || '',
      text: new TextDecoder('utf-8').decode(buf),
      finalUrl: res.url,
    };
  } catch (e) {
    return {
      status: 0,
      ok: false,
      ms: Date.now() - t,
      size: 0,
      ctype: '',
      text: '',
      finalUrl: url,
      error: e && e.name === 'TimeoutError' ? 'timeout' : String((e && e.message) || e),
    };
  }
}

/** 只取响应头就掐断，别把整张图拉下来 */
async function probeImage(url, referer) {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {
        'user-agent': UA,
        accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
        ...(referer ? { referer } : {}),
      },
      signal: AbortSignal.timeout(10000),
    });
    const ctype = res.headers.get('content-type') || '';
    try {
      await (res.body && res.body.cancel());
    } catch {}
    return { status: res.status, ctype };
  } catch (e) {
    return { status: 0, ctype: '', error: e && e.name === 'TimeoutError' ? 'timeout' : String(e && e.message) };
  }
}

const kb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`);

/* ---------- 判定特征 ---------- */

// Cloudflare / 通用人机校验的特征串
const CHALLENGE = [
  [/just a moment/i, 'Cloudflare 等待页'],
  [/checking your browser/i, '浏览器校验中'],
  [/cf-browser-verification|__cf_chl|cf_chl_opt/i, 'Cloudflare 挑战脚本'],
  [/attention required/i, 'Cloudflare 拦截页'],
  [/人机验证|安全验证|滑动验证/i, '人机验证'],
];

// 「最新话锁在 App 里」的典型话术（包子漫画就是这么废掉的）
const APP_LOCK = [
  [/下载\s*APP/i, '页面在引导下载 App'],
  [/APP\s*内(?:阅读|观看|打开|查看)/i, '正文提示「APP 内阅读」'],
  [/打开\s*APP/i, '提示「打开 App」'],
  [/扫码(?:下载|阅读|观看)/i, '要求扫码'],
  [/\.apk\b/i, '页面上有 apk 下载链接'],
];

// 章节页是 JS 跳转壳（漫画1234 就是这种）
const JUMP = /location\.(?:replace|href\s*=)\s*[=(]\s*['"]([^'"]+)['"]/;

function findChallenge(html) {
  for (const [re, label] of CHALLENGE) if (re.test(html)) return label;
  return '';
}

function findAppLock(...texts) {
  const hits = [];
  for (const [re, label] of APP_LOCK) {
    if (texts.some((t) => t && re.test(t))) hits.push(label);
  }
  return hits;
}

/** 疑似作品链接：/comic/123.html、/manga/123、/book/123 这类 */
function comicIds(html) {
  const ids = new Set();
  const re = /href=["'][^"']*?\/(?:comic|manga|manhua|book)\/(\d+)(?:[.\-/?#][^"']*)?["']/gi;
  let m;
  while ((m = re.exec(html))) ids.add(m[1]);
  return ids.size;
}

/** 疑似章节链接：覆盖 /chapter/623-1058025.html 与 /comic/8942/123.html 两种常见形状 */
function chapterIds(html) {
  const ids = new Set();
  const pats = [
    /href=["'][^"']*\/chapter\/\d+-(\d+)\.html/gi,
    /href=["'][^"']*\/comic\/\d+\/(\d+)\.html/gi,
    /href=["'][^"']*\/chapter\/(\d+)\.html/gi,
  ];
  for (const re of pats) {
    let m;
    while ((m = re.exec(html))) ids.add(m[1]);
  }
  return ids.size;
}

/** 页面里的图片地址（去重）+ 图床分布 + 前几张样本 */
function imageStats(html) {
  const re = /https?:\/\/[^\s"'()<>\\]+\.(?:webp|jpe?g|png|avif)(?:\?[^\s"'()<>\\]*)?/gi;
  const list = [...new Set(html.match(re) || [])];
  const hosts = new Map();
  for (const u of list) {
    try {
      const h = new URL(u).hostname;
      hosts.set(h, (hosts.get(h) || 0) + 1);
    } catch {}
  }
  const exts = new Map();
  for (const u of list) {
    const m = /\.(webp|jpe?g|png|avif)(?:\?|$)/i.exec(u);
    if (m) exts.set(m[1].toLowerCase(), (exts.get(m[1].toLowerCase()) || 0) + 1);
  }
  return {
    count: list.length,
    samples: list.slice(0, 3),
    hosts: [...hosts.entries()].sort((a, b) => b[1] - a[1]),
    exts: [...exts.entries()].sort((a, b) => b[1] - a[1]),
  };
}

/** 页面标题，用来猜 label */
function guessName(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!m) return '';
  return m[1]
    .replace(/&amp;/g, '&')
    .split(/\s*[|｜]\s*|\s+-\s+|_/)[0]
    .trim()
    .slice(0, 20);
}

/* ---------- 输出 ---------- */

const C = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

/** struct=true 表示「结构不标准」，会把结论压到「中等」而不是「标准」 */
const findings = [];
const line = (tag, label, detail) => console.log(`[${tag}] ${label.padEnd(14, ' ')} ${detail}`);

console.log(`\n源站准入体检  ${origin}`);
if (args.name) console.log(`指定名称      ${args.name}`);
console.log('');

/* ---------- 1. 可达性（桌面 UA 失败就用移动端 UA 再试一次） ---------- */

let home = await getPage(origin + '/');
let usedUA = '桌面';

if (!home.ok && home.status !== 0) {
  await sleep(400);
  const mobile = await getPage(origin + '/', { ua: MOBILE_UA });
  if (mobile.ok) {
    home = mobile;
    usedUA = '移动端';
  }
}

if (home.status === 0) {
  line(C.fail, '源站可达', `连不上（${home.error}）`);
  findings.push({ level: 'fatal', msg: '源站从本机连不上' });
} else if (!home.ok) {
  line(C.warn, '源站可达', `${home.status}  ${home.ms}ms  ${kb(home.size)}`);
  findings.push({ level: 'warn', msg: `根路径返回 ${home.status}` });
} else {
  line(C.pass, '源站可达', `${home.status}  ${home.ms}ms  ${kb(home.size)}  ${usedUA} UA`);
  if (usedUA === '移动端') findings.push({ level: 'warn', msg: '桌面 UA 被拒，只有移动端 UA 能通' });
}

await sleep(300);

// 源站连不上就到此为止：后面的图链、详情页探测全都没有意义，
// 继续跑只会输出一串「没找到明文图片」这种误导性结论。
if (home.status === 0) {
  console.log('');
  console.log('结论：不建议接');
  console.log('      源站从本机连不上，后面的探测没有意义，先确认站点本身是否还活着。');
  console.log('      如果浏览器能打开、只有这台机器连不上，可能是出口被限，换网络再试一次。');
  console.log('');
  console.log('提醒：漫士多 / 异次元当年就是「本机连不上、换网络也连不上」，');
  console.log('      最终确认是源站侧拒连，relay 也救不回来。');
  console.log('');
  process.exit(1);
}

/* ---------- 2. 反爬拦截 ---------- */

const challenge = findChallenge(home.text);
if (challenge) {
  line(C.fail, '反爬拦截', `命中「${challenge}」`);
  findings.push({ level: 'fatal', msg: '本机被挑战页拦住，边缘大概率也拦' });
} else if (home.text) {
  line(C.pass, '反爬拦截', '未见挑战页');
} else {
  line(C.skip, '反爬拦截', '拿不到页面内容');
}

/* ---------- 3. 列表内容 ---------- */

const homeComics = home.text ? Math.max(comicIds(home.text), chapterIds(home.text)) : 0;
if (!home.text) {
  line(C.skip, '列表内容', '拿不到页面内容');
} else if (homeComics >= 8) {
  line(C.pass, '列表内容', `首页识别到 ${homeComics} 条作品/章节链接`);
} else if (homeComics > 0) {
  line(C.warn, '列表内容', `只识别到 ${homeComics} 条（首页可能不是列表页）`);
} else {
  line(C.warn, '列表内容', '没识别到作品链接（可能用了别的路径格式，需人工确认）');
  findings.push({ level: 'warn', struct: true, msg: '首页没有常见的作品链接格式' });
}

/* ---------- 4/5. 图链形态 + 图床防盗链（优先用章节页，那里才是正片） ---------- */

let targetPage = null;
let targetKind = '';
if (args.chapter) {
  await sleep(300);
  targetPage = await getPage(args.chapter, { referer: origin + '/' });
  targetKind = '章节页';
} else if (args.comic) {
  await sleep(300);
  targetPage = await getPage(args.comic, { referer: origin + '/' });
  targetKind = '详情页';
}

if (targetPage && !targetPage.ok) {
  line(C.warn, `${targetKind}打不开`, `${targetPage.status || targetPage.error}，下面的图链结论来自首页`);
}

const useTarget = !!(targetPage && targetPage.ok);
const imageSource = useTarget ? targetPage : home;
const imageLabel = useTarget ? targetKind : '首页（含封面，非正片）';
const imgs = imageStats(imageSource.text || '');

if (!imgs.count) {
  if (!imageSource.text) {
    line(C.skip, '图链形态', '拿不到页面内容');
  } else {
    line(C.warn, '图链形态', `${imageLabel}里没找到明文图片地址`);
    findings.push({ level: 'warn', struct: true, msg: '图链不是明文，可能要 JS 拼接或解密' });
  }
} else {
  const extTxt = imgs.exts.map(([e, n]) => `${e} ${n}`).join(' / ');
  line(C.pass, '图链形态', `${imageLabel} 明文 ${imgs.count} 条（${extTxt}）`);
  const top = imgs.hosts[0];
  if (top) {
    const more = imgs.hosts.length > 1 ? ` 等 ${imgs.hosts.length} 个主机` : '';
    line(C.pass, '图床分布', `${top[0]}（${top[1]} 条）${more}`);
  }
}

if (imgs.samples.length) {
  // 逐张试，最多 3 张：单张可能是过期/占位地址，不能凭一张就判死刑
  let hit = null;
  let last = null;
  for (const u of imgs.samples) {
    await sleep(250);
    const w = await probeImage(u, origin + '/');
    await sleep(200);
    const n = await probeImage(u, '');
    last = { w: w.status, n: n.status };
    if (w.status === 200 || n.status === 200) {
      hit = last;
      break;
    }
  }

  if (hit) {
    if (hit.w === 200 && hit.n === 200) {
      line(C.pass, '图床防盗链', '带不带 Referer 都能取（referer 可以留空）');
    } else if (hit.w === 200) {
      line(C.warn, '图床防盗链', `不带 Referer 返回 ${hit.n}，带 Referer 200 → referer 必须填`);
      findings.push({ level: 'warn', msg: '图床有防盗链，referer 不能省' });
    } else {
      line(C.warn, '图床防盗链', `带 Referer 反而 ${hit.w}，不带 200 → referer 要留空串`);
      findings.push({ level: 'warn', msg: '图床拒绝外来 Referer，referer 要留空' });
    }
  } else if (last && (last.w === 401 || last.w === 403 || last.n === 401 || last.n === 403)) {
    line(C.warn, '图床防盗链', `带 ${last.w} / 不带 ${last.n}，都被拒 → 防盗链较严，部署后再调`);
    findings.push({ level: 'warn', struct: true, msg: '图床两种方式都被拒，取图策略要试' });
  } else {
    // 404 常见于封面换过、章节过期，不代表图床不可用
    line(C.warn, '图床防盗链', `样本图 ${last ? `带 ${last.w} / 不带 ${last.n}` : '取不到'}，防盗链无法判定（地址可能已过期）`);
    findings.push({ level: 'warn', msg: '样本图取不到，防盗链需人工确认' });
  }
} else {
  line(C.skip, '图床防盗链', '没有可试的图片地址');
}

/* ---------- 6. 最新话是否锁 App ---------- */

const locks = findAppLock(home.text, targetPage && targetPage.text);
if (locks.length) {
  line(C.fail, '锁 App 风险', locks.join('；'));
  findings.push({ level: 'fatal', msg: '疑似最新话只在 App 内（包子漫画同款）' });
} else {
  line(C.pass, '锁 App 风险', '未见引流特征');
}

/* ---------- 附加：详情页章节数 ---------- */

if (args.comic) {
  await sleep(300);
  const page = useTarget && targetKind === '详情页' ? targetPage : await getPage(args.comic, { referer: origin + '/' });
  const n = page.ok ? Math.max(comicIds(page.text), chapterIds(page.text)) : 0;
  if (!page.ok) {
    line(C.warn, '详情页', `打不开（${page.status || page.error}）`);
  } else if (n >= 20) {
    line(C.pass, '详情页', `识别到 ${n} 条章节链接`);
  } else if (n > 0) {
    line(C.warn, '详情页', `页面里只有 ${n} 条章节链接，全量目录可能走接口`);
    findings.push({ level: 'warn', struct: true, msg: '详情页只嵌少量章节，全量目录要走接口' });
  } else {
    line(C.warn, '详情页', '没识别到章节链接，目录可能走接口');
    findings.push({ level: 'warn', struct: true, msg: '详情页里没有章节链接，目录要走接口' });
  }
}

/* ---------- 附加：章节页是不是跳转壳 ---------- */

if (args.chapter && useTarget) {
  const html = targetPage.text || '';
  const jump = JUMP.exec(html);
  const chImgs = imageStats(html).count;
  if (jump && chImgs < 3) {
    line(C.warn, '章节页结构', `是 JS 跳转壳（→ ${jump[1].slice(0, 56)}），要写取图钩子二次请求`);
    findings.push({ level: 'warn', struct: true, msg: '章节页是跳转壳，需要 images 钩子' });
  } else if (chImgs >= 3) {
    line(C.pass, '章节页结构', `页面里直接有 ${chImgs} 条图片地址`);
  } else {
    line(C.warn, '章节页结构', '页面里没有图片地址，取图方式待确认（可能是 JS 拼接）');
    findings.push({ level: 'warn', struct: true, msg: '章节页没有明文图链，取图要写钩子' });
  }
}

/* ---------- 结论 ---------- */

const fatal = findings.filter((f) => f.level === 'fatal');
const struct = findings.filter((f) => f.struct);
const warns = findings.filter((f) => f.level === 'warn' && !f.struct);

let tier = '';
let verdict = '';
if (fatal.length) {
  tier = '不建议接';
  verdict = '结构性硬伤，写再多规则也救不回来。先确认源站本身是否还能正常访问。';
} else if (struct.length) {
  tier = '中等（需要写钩子）';
  verdict = '能用，但结构不标准，规则里要加 images / chaptersApi 之类的钩子，工作量比标准站多一截。';
} else if (warns.length) {
  tier = '标准偏轻（有小坑）';
  verdict = '可以接，注意上面标 WARN 的几点即可。';
} else {
  tier = '标准站';
  verdict = '可以接，四类页面都是常规结构，直接写规则就行。';
}

console.log('');
console.log(`结论：${tier}`);
console.log(`      ${verdict}`);
for (const f of findings) console.log(`      · ${f.msg}`);

/* ---------- 建议元数据 ---------- */

const name = args.name || guessName(home.text) || '';
const hosts = imgs.hosts.slice(0, 3).map(([h]) => h);
const key =
  new URL(origin).hostname
    .replace(/^(www|m|wap|mobile)\./, '')
    .split('.')[0]
    .replace(/[^a-z0-9]/gi, '')
    .toLowerCase() || 'newsrc';

console.log('');
console.log('建议元数据（填进 src/sources.js）：');
console.log(`  ${key}: {`);
console.log(`    key: '${key}',`);
console.log(`    label: '${name || key}',`);
console.log(`    kind: '${key}',`);
console.log(`    origin: '${origin}',`);
console.log(`    referer: '${origin}/',`);
console.log(`    imgHosts: [${hosts.map((h) => `'${h}'`).join(', ') || "''"}],`);
console.log('    readable: true,');
console.log('    searchable: true,');
console.log('  },');
if (!name) console.log('  // label 没抓到，自己填一个像样的名字');
if (!hosts.length) console.log('  // imgHosts 没探测到，必须手工补：图片代理只放行这里列的域名');

console.log('');
console.log('下一步：');
console.log('  1. 上面这段填进 src/sources.js（清单只有一份，前端会自动跟着）');
console.log('  2. 在 src/rules.js 补一份规则，npm run rules 跑一遍');
console.log('  3. 照 tools/fixtures/README.md 抓 4~5 份快照，再 npm run check');
console.log('');
console.log('提醒：本机出口不等于 Cloudflare 边缘出口。部署后用 ?t=<令牌> 打开');
console.log('      /api/health?deep=1 从边缘再确认一遍 —— 漫士多 / 异次元当年就是');
console.log('      本机能连、边缘连不上，relay 也救不回来。');
console.log('');

process.exit(fatal.length ? 1 : 0);
