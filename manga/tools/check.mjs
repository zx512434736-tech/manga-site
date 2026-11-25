// 提交/部署前的一键检查：worker 和页面脚本的语法 + 源站解析规则回归。
// 用法：npm run check（或 node tools/check.mjs）
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const html = readFileSync(join(root, 'src/page.html'), 'utf8');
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

run('源站解析规则', ['tools/check-rules.mjs']);

if (failed) {
  console.error(`\n${failed} 项检查失败`);
  process.exit(1);
}
console.log('\n全部通过');
