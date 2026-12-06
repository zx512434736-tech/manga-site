// 提交/部署前的一键检查：worker 语法 + 页面构建产物新鲜度 + 内联脚本语法
// + JSDoc 类型检查 + 模块未定义标识符 + 来源配置自洽 + 源站解析规则回归。
// 用法：npm run check（或 node tools/check.mjs）
// 注意：页面现在是 src/web/ 构建出来的产物，改完模块要先 npm run build（deploy 脚本会自动跑）。
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPage } from './build-page.mjs';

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

run('worker 语法', ['--check', 'src/index.js']);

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

run('JSDoc 类型检查', [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'jsconfig.json', '--pretty', 'false']);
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
