// 页面不再是手写文件：src/web/ 构建出 src/page.html。
// 这里锁住「构建可复现」和「生成物没有把服务端要替换的占位符弄丢」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPage } from '../tools/build-page.mjs';

test('构建可复现，且 src/page.html 就是当前源码的产物', async () => {
  const a = await buildPage();
  const b = await buildPage();
  assert.equal(a, b, '同一份源码两次构建结果不同，检查脚本无法可靠比对');
  // Windows 检出会做 CRLF 转换，逐字比对前统一换行
  const norm = (s) => s.replace(/\r\n/g, '\n');
  assert.equal(norm(readFileSync(new URL('../src/page.html', import.meta.url), 'utf8')), a,
    'src/page.html 过期了，运行 npm run build');
});

test('生成物仍是一个内联脚本，且占位符恰好一次', async () => {
  const page = await buildPage();
  assert.equal(page.match(/<script>/g)?.length, 1, '只能有一个无属性的内联 <script>');
  assert.equal(page.split('__PSIG__').length - 1, 1);
  assert.match(page, /\b(?:const|let|var)\s+APP_EPOCH\s*=\s*['"]__PSIG__['"]/);
  assert.match(page, /\(\(\) => \{/, '打包结果必须是 IIFE，不能依赖浏览器原生 ESM');
});
