#!/usr/bin/env node
/**
 * 快照抓取 —— 一条命令把某个源的四类页面抓齐，并更新回归基线。
 *
 * 以前 fixtures/README 是一堆手写 curl：加一个源要照着改 UA、Referer、路径，
 * 抓完还得手动往 check-rules.mjs 的用例表里抄阈值。现在这些全部从
 * src/sources.js + src/rules.js 推出来，样本 id 也从更新榜里自动发现。
 *
 * 用法：
 *   npm run capture -- wmanhua                 # 抓一个源
 *   npm run capture -- all                     # 抓全部在线源
 *   npm run capture -- wmanhua --q 星甲         # 指定搜索关键词
 *   npm run capture -- wmanhua --comic 623 --chapter 1058025
 *   npm run capture -- wmanhua --only recent,comic
 *   npm run capture -- --baseline              # 不联网：用现有快照重算基线数字
 *
 * 抓完会更新 tools/fixtures/baseline.json 里的期望值，随后 npm run rules 即可回归。
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SOURCES } from '../src/sources.js';
import { RULES } from '../src/rules.js';
import { UA, MOBILE_UA } from '../src/ua.js';
import { parseList, parseComic, parseChapter, parseChaptersApi } from './fixture-parse.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDir = join(root, 'tools', 'fixtures');
const baselineFile = join(fixtureDir, 'baseline.json');

/* ---------- 参数 ---------- */

function parseArgs(argv) {
  const out = { target: '', comic: '', chapter: '', q: '', only: '', baseline: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--comic') out.comic = argv[++i] || '';
    else if (a === '--chapter') out.chapter = argv[++i] || '';
    else if (a === '--q') out.q = argv[++i] || '';
    else if (a === '--only') out.only = argv[++i] || '';
    else if (a === '--baseline') out.baseline = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (!a.startsWith('--') && !out.target) out.target = a;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`快照抓取

用法：
  node tools/capture.mjs <源key|all> [--comic <id>] [--chapter <id>] [--q <关键词>]
                                  [--only recent,comic,chapter,search,api]
  node tools/capture.mjs --baseline          # 不联网，用现有快照重算基线

说明：样本 id 默认从更新榜自动发现，抓完会打印选了哪部作品，认错了就手动指定。`);
  process.exit(0);
}

const ONLY = args.only
  ? new Set(args.only.split(',').map((s) => s.trim()).filter(Boolean))
  : null;
const want = (t) => !ONLY || ONLY.has(t);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kb = (n) => (n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`);

/* ---------- 抓取 ---------- */

/** 抓一份页面；桌面 UA 不通就用移动端再试一次（有的源只认移动端） */
async function fetchText(url, { referer = '', method = 'GET', ms = 20000 } = {}) {
  for (const ua of [UA, MOBILE_UA]) {
    const t = Date.now();
    try {
      const res = await fetch(url, {
        method,
        redirect: 'follow',
        headers: {
          'user-agent': ua,
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
          ...(referer ? { referer } : {}),
        },
        signal: AbortSignal.timeout(ms),
      });
      const buf = await res.arrayBuffer();
      return {
        ok: res.ok,
        status: res.status,
        ms: Date.now() - t,
        size: buf.byteLength,
        text: new TextDecoder('utf-8').decode(buf),
        mobile: ua === MOBILE_UA,
        finalUrl: res.url,
      };
    } catch (e) {
      if (ua === MOBILE_UA) {
        return { ok: false, status: 0, ms: Date.now() - t, size: 0, text: '', error: e && e.name === 'TimeoutError' ? 'timeout' : String((e && e.message) || e) };
      }
    }
  }
  return { ok: false, status: 0, ms: 0, size: 0, text: '', error: 'unknown' };
}

/* ---------- 基线 ---------- */

async function loadBaseline() {
  try {
    return JSON.parse(await readFile(baselineFile, 'utf8'));
  } catch {
    return {};
  }
}

const baseline = await loadBaseline();

async function saveBaseline() {
  // 键排序，保证同一份内容生成同样的文件，diff 干净
  const sorted = {};
  for (const k of Object.keys(baseline).sort()) sorted[k] = baseline[k];
  await writeFile(baselineFile, JSON.stringify(sorted, null, 2) + '\n', 'utf8');
}

/* ---------- 不联网：重算基线 ---------- */

if (args.baseline) {
  let failed = 0;
  const files = Object.keys(baseline);
  if (!files.length) {
    console.error('baseline.json 里没有条目，先跑一次联网抓取');
    process.exit(1);
  }
  for (const file of files) {
    const exp = baseline[file];
    const p = join(fixtureDir, file);
    if (!existsSync(p)) {
      console.log(`FAIL ${file}：基线里有这条，但快照文件不存在（下线源记得一起删）`);
      failed++;
      continue;
    }
    const rule = RULES[exp.rule];
    if (!rule) {
      console.log(`FAIL ${file}：rules.js 里没有 ${exp.rule} 规则`);
      failed++;
      continue;
    }
    const raw = await readFile(p, 'utf8');
    const next = await computeExpect(exp, rule, raw);
    baseline[file] = { ...exp, expect: next };
    console.log(`OK   ${file}  ${summaryOf(exp.type, next)}`);
  }
  await saveBaseline();
  console.log(failed ? `\n${failed} 项失败` : '\n基线已更新');
  process.exit(failed ? 1 : 0);
}

/** 按类型算出「这份快照应该解析出什么」 */
async function computeExpect(exp, rule, raw) {
  if (exp.type === 'recent' || exp.type === 'search') {
    const r = parseList(raw, rule, exp.type, exp.scope);
    return { count: r.items.length, sample: (r.items[0] && r.items[0].title) || '' };
  }
  if (exp.type === 'comic') {
    const r = parseComic(raw, rule, exp.comicId);
    return { title: r.title, chapters: r.chapters };
  }
  if (exp.type === 'chapter') {
    const r = await parseChapter(raw, rule);
    return { images: r.images.length, network: r.network, first: r.images[0] || '', error: r.err };
  }
  if (exp.type === 'chaptersApi') {
    const r = parseChaptersApi(raw);
    const first = r.chapters[0] || {};
    const last = r.chapters[r.chapters.length - 1] || {};
    return {
      count: r.count,
      chapters: r.chapters.length,
      first: first.name || '',
      last: last.name || '',
      noNo: r.chapters.filter((c) => c.no == null).length,
    };
  }
  return {};
}

function summaryOf(type, e) {
  if (type === 'recent' || type === 'search') return `${e.count} 条，首条「${e.sample}」`;
  if (type === 'comic') return `《${e.title}》${e.chapters} 话`;
  if (type === 'chapter') return e.network ? '跳转壳（离线只验钩子）' : `明文 ${e.images} 张`;
  if (type === 'chaptersApi') return `${e.count} 话，首「${e.first}」末「${e.last}」`;
  return '';
}

/**
 * 抓到的页面必须先解析得出来，才配当基线。
 * 否则「规则坏了 → 解析 0 条 → 基线写 0 → 回归永远通过」，等于把故障固化成正确。
 */
function validateExpect(type, e) {
  if (type === 'recent' || type === 'search') {
    return e.count > 0 ? '' : '一条都没解析出来（规则可能不匹配，或页面需要登录/被拦）';
  }
  if (type === 'comic') {
    if (!e.title) return '取不到标题';
    if (!(e.chapters > 0)) return '一话都没抓到（章节正则可能不匹配）';
    return '';
  }
  if (type === 'chapter') {
    if (e.error) return `图片钩子抛错：${e.error}`;
    if (!e.network && !(e.images > 0)) return '一张图都没拼出来';
    return '';
  }
  if (type === 'chaptersApi') {
    return e.count > 0 ? '' : '接口返回空目录（可能需要别的请求方式，或作品 id 不对）';
  }
  return '';
}

/** 解析得出来才落盘：写文件 + 更新基线。返回 { ok, expect, why } */
async function saveFixture(file, meta, rule, raw) {
  const expect = await computeExpect(meta, rule, raw);
  const why = validateExpect(meta.type, expect);
  if (why) return { ok: false, expect, why };
  await writeFile(join(fixtureDir, file), raw, 'utf8');
  baseline[file] = { ...meta, expect };
  return { ok: true, expect };
}

/* ---------- 联网抓取 ---------- */

let failures = 0;

async function captureSource(key) {
  const src = SOURCES[key];
  if (!src) {
    console.log(`FAIL 没有这个源：${key}（可用：${Object.keys(SOURCES).join(' / ')}）`);
    failures++;
    return;
  }
  const rule = RULES[src.kind] || RULES[src.key];
  if (!rule) {
    console.log(`FAIL ${key}：rules.js 里没有 kind="${src.kind}" 的规则，先写规则再抓`);
    failures++;
    return;
  }
  const paths = rule.paths || {};
  const referer = src.referer || src.origin + '/';

  console.log(`\n快照抓取  ${src.label}（${key}）`);
  console.log(`来源      ${src.origin}`);

  const steps = [];
  if (want('recent') && paths.recent) steps.push('recent');
  if (want('comic') && paths.comic) steps.push('comic');
  if (want('api') && paths.chaptersApi) steps.push('api');
  if (want('chapter') && paths.chapter) steps.push('chapter');
  if (want('search') && paths.search && src.searchable) steps.push('search');

  let comicId = args.comic || '';
  let comicTitle = '';
  let chapterId = args.chapter || '';
  let recentIds = [];

  for (let i = 0; i < steps.length; i++) {
    const type = steps[i];
    const tag = `[${i + 1}/${steps.length}]`;
    await sleep(i ? 900 : 0);

    if (type === 'recent') {
      const url = src.origin + paths.recent;
      const r = await fetchText(url, { referer });
      if (!r.ok) {
        console.log(`${tag} 更新榜   FAIL ${r.status || r.error}`);
        failures++;
        continue;
      }
      const file = `${key}-recent.html`;
      const meta = { ...(baseline[file] || {}), rule: key, type: 'recent' };
      const res = await saveFixture(file, meta, rule, r.text);
      if (!res.ok) {
        console.log(`${tag} 更新榜   FAIL ${res.why}`);
        failures++;
        continue;
      }
      const first = parseList(r.text, rule, 'recent', meta.scope).items;
      recentIds = first.slice(0, 4).map((x) => x.id).filter(Boolean);
      if (!comicId && recentIds.length) comicId = recentIds[0];
      console.log(`${tag} 更新榜   ${r.status}  ${kb(r.size)}  → ${file}（${summaryOf('recent', res.expect)}）`);
      continue;
    }

    if (type === 'comic') {
      if (!comicId) {
        console.log(`${tag} 详情页   SKIP 没有可用的作品 id（更新榜没解析出条目，用 --comic 指定）`);
        continue;
      }
      // 更新榜第一条常是刚上架的新书（只有两三话），拿它当回归样本覆盖不到目录解析。
      // 所以在候选里各抓一次，挑章节最多的一本；用户显式给了 --comic 就只抓那一本。
      const candidates = args.comic ? [args.comic] : recentIds.slice(0, 4);
      const fetched = [];
      for (const id of candidates) {
        await sleep(900);
        const r = await fetchText(src.origin + paths.comic(id), { referer });
        if (!r.ok) continue;
        fetched.push({ id, raw: r.text, status: r.status, size: r.size, parsed: parseComic(r.text, rule, id) });
      }
      if (!fetched.length) {
        console.log(`${tag} 详情页   FAIL 候选作品一个都没打开（${candidates.join(', ')}）`);
        failures++;
        continue;
      }
      fetched.sort((a, b) => b.parsed.chapters - a.parsed.chapters);
      const best = fetched[0];
      const file = `${key}-comic.html`;
      const res = await saveFixture(file, { rule: key, type: 'comic', comicId: best.id }, rule, best.raw);
      if (!res.ok) {
        console.log(`${tag} 详情页   FAIL ${res.why}`);
        failures++;
        continue;
      }
      comicTitle = res.expect.title;
      comicId = best.id;
      if (!chapterId && best.parsed.firstChapterId) chapterId = best.parsed.firstChapterId;
      const picked = candidates.length > 1 ? `，从 ${fetched.length} 本里挑了章节最多的` : '';
      console.log(`${tag} 详情页   ${best.status}  ${kb(best.size)}  → ${file}（${summaryOf('comic', res.expect)}，id=${best.id}${picked}）`);
      // 详情页只嵌最新十几话是正常的（全量走 chaptersApi），那种情况不算覆盖不足
      if (res.expect.chapters < 20 && !paths.chaptersApi) {
        console.log(`     注意：样本只有 ${res.expect.chapters} 话，回归覆盖偏弱，建议用 --comic 指定一部长连载`);
      }
      continue;
    }

    if (type === 'api') {
      if (!comicId) {
        console.log(`${tag} 目录接口 SKIP 没有作品 id`);
        continue;
      }
      const url = src.origin + paths.chaptersApi(comicId);
      const r = await fetchText(url, { referer, method: 'POST' });
      if (!r.ok) {
        console.log(`${tag} 目录接口 FAIL ${r.status || r.error}  ${url}`);
        failures++;
        continue;
      }
      const file = `${key}-chapters.json`;
      const res = await saveFixture(file, { rule: key, type: 'chaptersApi', comicId }, rule, r.text);
      if (!res.ok) {
        console.log(`${tag} 目录接口 FAIL ${res.why}`);
        failures++;
        continue;
      }
      console.log(`${tag} 目录接口 ${r.status}  ${kb(r.size)}  → ${file}（${summaryOf('chaptersApi', res.expect)}）`);
      continue;
    }

    if (type === 'chapter') {
      if (!comicId || !chapterId) {
        console.log(`${tag} 章节页   SKIP 缺作品 id 或章节 id（用 --comic/--chapter 指定）`);
        continue;
      }
      const url = src.origin + paths.chapter(chapterId, comicId);
      const r = await fetchText(url, { referer });
      if (!r.ok) {
        console.log(`${tag} 章节页   FAIL ${r.status || r.error}  ${url}`);
        failures++;
        continue;
      }
      const file = `${key}-chapter.html`;
      const res = await saveFixture(file, { rule: key, type: 'chapter' }, rule, r.text);
      if (!res.ok) {
        console.log(`${tag} 章节页   FAIL ${res.why}`);
        failures++;
        continue;
      }
      console.log(`${tag} 章节页   ${r.status}  ${kb(r.size)}  → ${file}（${summaryOf('chapter', res.expect)}）`);
      continue;
    }

    if (type === 'search') {
      const q = args.q || (comicTitle || '').replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '').slice(0, 2);
      if (!q) {
        console.log(`${tag} 搜索页   SKIP 没有关键词（用 --q 指定）`);
        continue;
      }
      const url = src.origin + paths.search(q);
      const r = await fetchText(url, { referer });
      if (!r.ok) {
        console.log(`${tag} 搜索页   FAIL ${r.status || r.error}  关键词「${q}」`);
        failures++;
        continue;
      }
      const file = `${key}-search.html`;
      const res = await saveFixture(file, { rule: key, type: 'search' }, rule, r.text);
      if (!res.ok) {
        console.log(`${tag} 搜索页   FAIL 关键词「${q}」：${res.why}`);
        failures++;
        continue;
      }
      console.log(`${tag} 搜索页   ${r.status}  ${kb(r.size)}  → ${file}（关键词「${q}」，${summaryOf('search', res.expect)}）`);
      continue;
    }
  }
}

/* ---------- 入口 ---------- */

await mkdir(fixtureDir, { recursive: true });

const targets = args.target === 'all' ? Object.keys(SOURCES) : args.target ? [args.target] : [];
if (!targets.length) {
  console.error('要抓哪个源？用法：node tools/capture.mjs <源key|all>');
  process.exit(1);
}

for (const key of targets) await captureSource(key);

await saveBaseline();

console.log('');
console.log(failures ? `${failures} 项抓取失败，其余已写入基线。` : '全部抓取完成，基线已更新。');
console.log('下一步：npm run rules（回归），再 npm run check（全量）');
console.log('');
process.exit(failures ? 1 : 0);
