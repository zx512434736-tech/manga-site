#!/usr/bin/env node
/* 线上验收（真浏览器）：量首屏和阅读器懒加载。
 *
 * 默认打自定义域名 manga.bg365.dpdns.org —— 它直连可达；
 * *.workers.dev 在本机被污染（DNS 返回非 Cloudflare 地址，换真 IP 也连不上），
 * 指到那边才需要代理。
 *
 * 用法：
 *   SITE_TOKEN=你的令牌 npm run online:ui
 *   SITE_TOKEN=... ONLINE_CHAPTER=wmanhua/623/1058025 npm run online:ui
 *   ONLINE_BASE=https://manga.zx5124347365313.workers.dev SITE_TOKEN=... npm run online:ui
 *
 * 令牌只从环境变量读，不落盘。没有令牌时只跑公开检查。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = (process.env.ONLINE_BASE || 'https://manga.bg365.dpdns.org').replace(/\/$/, '');
const PROXY = process.env.ONLINE_PROXY ?? (BASE.includes('workers.dev') ? 'http://127.0.0.1:7890' : '');
const TOKEN = process.env.SITE_TOKEN || '';
const CHAPTER = process.env.ONLINE_CHAPTER || 'wmanhua/623/1058025'; // 100 张，适合看懒加载
const PORT = Number(process.env.ONLINE_CDP_PORT || 9336);

const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => existsSync(p));
if (!CHROME) {
  console.error('没找到 Chrome。装一个，或用 ONLINE_CHROME 指定路径。');
  process.exit(1);
}

const profile = mkdtempSync(join(tmpdir(), 'manga-online-'));
const args = [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  'about:blank',
];
if (PROXY) args.unshift(`--proxy-server=${PROXY}`);
const chrome = spawn(CHROME, args, { stdio: 'ignore' });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// 等 CDP 起来
let ver = null;
for (let i = 0; i < 40 && !ver; i++) {
  await wait(250);
  try {
    ver = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json();
  } catch {
    /* 还没起来 */
  }
}
if (!ver) {
  chrome.kill();
  console.error('Chrome 没能起来（端口被占？换 ONLINE_CDP_PORT）');
  process.exit(1);
}

const ws = new WebSocket(ver.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
const send = (method, params = {}, sid) =>
  new Promise((res) => {
    const mid = ++id;
    pending.set(mid, res);
    ws.send(JSON.stringify({ id: mid, method, params, ...(sid ? { sessionId: sid } : {}) }));
  });
await new Promise((r) => ws.addEventListener('open', r));

const imgReqs = new Set();
let sessionId = null;
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m.result);
    pending.delete(m.id);
    return;
  }
  if (m.method === 'Network.requestWillBeSent' && m.params.request.url.includes('/img?'))
    imgReqs.add(m.params.request.url);
});

const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
({ sessionId } = await send('Target.attachToTarget', { targetId, flatten: true }));
await send('Network.enable', {}, sessionId);
await send('Page.enable', {}, sessionId);
await send(
  'Emulation.setDeviceMetricsOverride',
  { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false },
  sessionId
);

const ev = async (expr) =>
  (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, sessionId))
    .result.value;

const done = (code) => {
  chrome.kill();
  try {
    rmSync(profile, { recursive: true, force: true });
  } catch {
    /* 临时目录，删不掉无所谓 */
  }
  process.exit(code);
};

// 解锁：走真实的 ?t=，服务端 302 换成签名会话（直接塞 __Host- cookie 会被 Chrome 拒）
if (TOKEN) {
  await send('Page.navigate', { url: `${BASE}/?t=${encodeURIComponent(TOKEN)}` }, sessionId);
  await wait(2500);
  const c = await send('Network.getCookies', { urls: [BASE + '/'] }, sessionId);
  const ok = c.cookies.some((x) => x.name === '__Host-mk');
  console.log(ok ? '解锁    会话已建立' : '解锁    失败（令牌不对？）');
  if (!ok) done(1);
} else {
  console.log('解锁    没给 SITE_TOKEN，只跑公开检查');
}

async function measure(url, label) {
  imgReqs.clear();
  await send('Page.navigate', { url }, sessionId);
  await wait(5000);
  const r = JSON.parse(
    await ev(`(() => {
      const p = performance.getEntriesByType('paint').reduce((a,e)=>(a[e.name]=Math.round(e.startTime),a),{});
      const nav = performance.getEntriesByType('navigation')[0] || {};
      const res = performance.getEntriesByType('resource');
      return JSON.stringify({
        fcp: p['first-contentful-paint'], dcl: Math.round(nav.domContentLoadedEventEnd||0),
        resCount: res.length, kb: Math.round(res.reduce((s,x)=>s+(x.encodedBodySize||0),0)/1024),
        title: document.title
      });
    })()`)
  );
  console.log(label, JSON.stringify(r));
  return r;
}

await measure(BASE + '/', '首屏  ');
console.log('首页  ', await ev(`JSON.stringify({
  filters: [...document.querySelectorAll('[data-f]')].map(e=>e.dataset.f),
  books: document.querySelectorAll('.card,.bk,.item').length
})`));

await measure(BASE + '/#/u', '更新榜');

// 阅读器：前 3 张直取，其余交给 IntersectionObserver
await send('Page.navigate', { url: `${BASE}/#/r/${CHAPTER}` }, sessionId);
await wait(6000);
const before = imgReqs.size;
const shape = await ev(`JSON.stringify({
  imgs: document.querySelectorAll('.pwrap img').length,
  withSrc: [...document.querySelectorAll('.pwrap img')].filter(i=>i.getAttribute('src')).length,
  h: document.documentElement.scrollHeight
})`);
console.log('阅读器 初始', before, '个图请求', shape);
for (const frac of [0.3, 0.6, 0.9, 1]) {
  await send(
    'Runtime.evaluate',
    { expression: `window.scrollTo(0,(document.documentElement.scrollHeight-innerHeight)*${frac})` },
    sessionId
  );
  await wait(2200);
  console.log(`  滚到 ${frac * 100}%  图请求 ${imgReqs.size}`);
}
console.log(
  '阅读器 最终',
  await ev(`JSON.stringify({
  withSrc: [...document.querySelectorAll('.pwrap img')].filter(i=>i.getAttribute('src')).length,
  // 没设 src 的 img 也是 complete=true + naturalWidth=0，先筛掉再判坏图
  broken: [...document.querySelectorAll('.pwrap img')].filter(i=>i.getAttribute('src')&&i.complete&&i.naturalWidth===0).length
})`)
);

done(0);
