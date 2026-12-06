#!/usr/bin/env node
/* 线上验收：确认部署真的生效。
 *
 * 为什么需要它：本机解析 *.workers.dev 会被污染（返回 128.242.240.212 这类
 * 不属于 Cloudflare 的地址），curl 直接 exit=7。换真 IP 用 --resolve 也不行——
 * 连接本身就被断，不只是 DNS 错。
 * 所以默认走已绑定的自定义域名 manga.bg365.dpdns.org（直连可达），
 * 只有指定 ONLINE_BASE 指向 workers.dev 时才需要代理。
 *
 * 只查不需要令牌的公开端点：
 *   /api/ping          运行时是否活着
 *   /sw.js             与仓库里的 src/sw.txt 逐字节比对，证明新版本已上线
 *   /                  200 = 未开令牌门，401 = 令牌门正常（都能证明路由通）
 *
 * 用法：
 *   npm run online
 *   ONLINE_BASE=https://manga.zx5124347365313.workers.dev npm run online   # 走代理
 *   ONLINE_PROXY=http://127.0.0.1:7890 npm run online
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (process.env.ONLINE_BASE || 'https://manga.bg365.dpdns.org').replace(/\/$/, '');
// 自定义域名直连可达；只有 workers.dev 才需要代理
const PROXY = process.env.ONLINE_PROXY ?? (BASE.includes('workers.dev') ? 'http://127.0.0.1:7890' : '');

let failed = 0;
const pass = (name, note) => console.log(`  PASS  ${name}${note ? `  ${note}` : ''}`);
const fail = (name, note) => {
  failed++;
  console.log(`  FAIL  ${name}${note ? `  ${note}` : ''}`);
};

function req(path) {
  const args = ['-sS', '--max-time', '20', '-w', '\n%{http_code}', `${BASE}${path}`];
  if (PROXY) args.unshift('-x', PROXY);
  const out = execFileSync('curl', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const cut = out.lastIndexOf('\n');
  return { body: out.slice(0, cut), status: Number(out.slice(cut + 1)) };
}

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

console.log(`目标 ${BASE}${PROXY ? `（经代理 ${PROXY}）` : '（直连）'}`);

// 1. 运行时
try {
  const { body, status } = req('/api/ping');
  const ok = status === 200 && JSON.parse(body).ok === true;
  ok ? pass('/api/ping', '运行时存活') : fail('/api/ping', `HTTP ${status} ${body.slice(0, 80)}`);
} catch (e) {
  fail('/api/ping', e.stderr?.trim() || e.message);
  console.log('\n连不上。先确认代理在跑：curl -x http://127.0.0.1:7890 -I https://www.cloudflare.com');
  process.exit(1);
}

// 2. sw.js 与仓库逐字节一致 → 线上跑的就是当前这份代码
try {
  const { body, status } = req('/sw.js');
  const local = readFileSync(join(ROOT, 'src/sw.txt'), 'utf8');
  if (status !== 200) fail('/sw.js', `HTTP ${status}`);
  else if (sha(body) === sha(local)) pass('/sw.js', `与 src/sw.txt 一致 ${sha(local)}`);
  else fail('/sw.js', `不一致 线上=${sha(body)} 本地=${sha(local)} → 没部署成功`);
} catch (e) {
  fail('/sw.js', e.message);
}

// 3. 首页路由
try {
  const { status } = req('/');
  if (status === 200) pass('/', '200 未开令牌门');
  else if (status === 401) pass('/', '401 令牌门正常');
  else fail('/', `HTTP ${status}`);
} catch (e) {
  fail('/', e.message);
}

console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
