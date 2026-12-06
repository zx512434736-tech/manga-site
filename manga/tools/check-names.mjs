// 拆成 ES 模块之后，最容易出的错是「某个函数忘了 import」——构建不会报错，
// 浏览器里点开才 ReferenceError。这里借 TypeScript 的 TS2304 诊断做静态兜底：
// checkJs 全开会产生大量「隐式 any / DOM 属性」噪音（属于预期），只挑
// `Cannot find name` 这一种，其它一律忽略。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const webDir = join(root, 'src/web');
const files = readdirSync(webDir).filter((f) => f.endsWith('.js')).map((f) => join(webDir, f));
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');

const r = spawnSync(process.execPath, [
  tsc,
  '--noEmit', '--allowJs', '--checkJs',
  '--target', 'es2020', '--lib', 'es2020,dom',
  '--module', 'esnext', '--moduleResolution', 'bundler',
  '--skipLibCheck', '--pretty', 'false',
  ...files,
], { cwd: root, encoding: 'utf8' });

if (r.error) {
  console.error('无法运行 tsc：' + r.error.message);
  console.error('先执行 npm ci 安装开发依赖');
  process.exit(1);
}

const out = (r.stdout || '') + '\n' + (r.stderr || '');
const missing = out.split('\n').filter((l) => /error TS2304:/.test(l));
if (missing.length) {
  console.error('发现未定义标识符（多半是漏了 import）：');
  missing.forEach((l) => console.error('  ' + l));
  process.exit(1);
}
