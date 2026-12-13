// 提交/部署前的一键检查：worker 语法 + 页面构建产物新鲜度 + 源码换行符 + 内联脚本语法
// + JSDoc 类型检查 + 模块未定义标识符 + 来源配置自洽 + 源站解析规则回归。
// 用法：npm run check（或 node tools/check.mjs）
// 注意：页面现在是 src/web/ 构建出来的产物，改完模块要先 npm run build（deploy 脚本会自动跑）。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/* 构建脚本依赖 esbuild。缺依赖时直接 import 会抛 ERR_MODULE_NOT_FOUND 堆栈，
 * 看着像「代码坏了」，其实只是「环境没准备好」。把这两种情况分开说，
 * 别让下一个人对着堆栈去查代码。 */
let buildPage;
try {
  ({ buildPage } = await import('./build-page.mjs'));
} catch (err) {
  const missing = err && (err.code === 'ERR_MODULE_NOT_FOUND' || err.code === 'MODULE_NOT_FOUND');
  console.error(`FAIL 构建脚本加载失败：${missing ? '缺依赖（esbuild），先在 manga/ 下 npm ci' : err && err.message ? err.message : err}`);
  process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let failed = 0;

function run(label, args) {
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: root });
  if (r.status === 0) console.log(`PASS ${label}`);
  else {
    failed++;
    console.error(`FAIL ${label}`);
  }
}

/* worker 侧所有模块都要过语法。
 * 2026-12-13 把 index.js 拆成 routes/*.js + app.js 之后，只查 src/index.js 等于漏查九成代码：
 * 拆出去的文件写错一个括号，check 会全绿、部署上去才在运行时炸。
 * src/web 不在这里查——那是前端源码，由 esbuild 构建（语法错会构建失败）+ tsc 兜底。 */
const workerJs = [];
(function walkWorker(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name !== 'web') walkWorker(p);
    } else if (ent.name.endsWith('.js')) workerJs.push(p.slice(root.length + 1).replace(/\\/g, '/'));
  }
})(join(root, 'src'));
const badSyntax = workerJs.filter(
  (f) => spawnSync(process.execPath, ['--check', f], { cwd: root, stdio: 'ignore' }).status !== 0
);
if (!badSyntax.length) console.log(`PASS worker 语法（${workerJs.length} 个模块）`);
else {
  failed++;
  console.error(`FAIL worker 语法：${badSyntax.length} 个文件有语法错`);
  for (const f of badSyntax) {
    console.error(`  ${f}`);
    spawnSync(process.execPath, ['--check', f], { cwd: root, stdio: 'inherit' });
  }
}

// 生成物必须与源码一致：有人改了 src/web/ 却忘了重建，这里就会拦下
const expected = await buildPage();
// core.autocrlf=true 的机器上，检出会把 LF 变成 CRLF；比对时统一按 LF 看
const norm = (s) => s.replace(/\r\n/g, '\n');
const html = readFileSync(join(root, 'src/page.html'), 'utf8');
if (norm(html) === expected) console.log('PASS 页面构建产物最新');
else {
  failed++;
  console.error('FAIL 页面构建产物最新：src/page.html 与 src/web/ 不一致，请运行 npm run build');
}

/* 源码必须是 LF。
 * cacheTag() 把规则里的函数源码（String(fn)）算进缓存键，CRLF 会让 \r 混进哈希：
 * 规则一个字没改，部署后边缘缓存却整体失效一次。2026-12-07 实际踩过——
 * 判断「要不要提醒用户缓存会冷」时只看 diff 是不够的，得看字节。
 * 编辑器在 Windows 上默认写 CRLF，所以这里按工作区实际字节查，不按 git 里的 blob 查。 */
const crlf = [];
(function walk(dir) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) walk(p);
    else if (ent.name.endsWith('.js') && readFileSync(p).includes('\r\n')) {
      crlf.push(p.slice(root.length + 1).replace(/\\/g, '/'));
    }
  }
})(join(root, 'src'));
if (!crlf.length) console.log('PASS 源码换行符为 LF');
else {
  failed++;
  console.error(`FAIL 源码换行符为 LF：${crlf.length} 个文件含 CRLF`);
  for (const f of crlf.slice(0, 8)) console.error(`  ${f}`);
  if (crlf.length > 8) console.error(`  …另有 ${crlf.length - 8} 个`);
  console.error('  修：在 manga/ 下执行 git checkout -- src（会丢弃这些文件里未提交的改动）');
  console.error('      或把编辑器换行符设成 LF 后重新保存');
}

/* tsc 只是「锦上添花」：它不过说明类型写得不严谨，但不该让「没装依赖」也记一次 FAIL。
 * 产物新鲜度、语法、规则回归才是真门禁，那几项一个都不跳过。 */
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
if (existsSync(tsc)) run('JSDoc 类型检查', [tsc, '-p', 'jsconfig.json', '--pretty', 'false']);
else console.log('SKIP JSDoc 类型检查（未装依赖，先在 manga/ 下 npm ci）');
run('前端模块未定义标识符', ['tools/check-names.mjs']);
const script = html.match(/<script>([\s\S]*?)<\/script>/);
if (!script) {
  failed++;
  console.error('FAIL 页面里找不到内联脚本');
} else {
  const dir = mkdtempSync(join(tmpdir(), 'mk-check-'));
  const file = join(dir, 'page.js');
  writeFileSync(file, script[1]);
  run('页面脚本语法', ['--check', file]);
  rmSync(dir, { recursive: true, force: true });
}

run('来源配置自洽', ['tools/check-sources.mjs']);
run('源站解析规则', ['tools/check-rules.mjs']);

if (failed) {
  console.error(`\n${failed} 项检查失败`);
  process.exit(1);
}
console.log('\n全部通过');
