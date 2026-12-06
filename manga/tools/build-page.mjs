// 把 src/web/ 下的 ES 模块打成一段 IIFE，内联回 src/web/index.template.html，
// 产出 Worker 直接当作纯文本提供的 src/page.html。
//
// 为什么要提交生成物：wrangler 用 [[rules]] type=Text 把 page.html 打进 Worker，
// 它不认识「构建」这一步；提交产物后 `wrangler dev/deploy` 不需要任何前置命令。
// 代价是可能有人改了源码忘了重建 —— tools/check.mjs 会重算一遍并比对，堵住这个口子。
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE = join(root, 'src/web/index.template.html');
const OUTPUT = join(root, 'src/page.html');
const MARKER = '/*__APP_JS__*/';

/** 统一换行：模板在 Windows 检出时是 CRLF，esbuild 输出是 LF。
 * 不归一化的话，「同一份源码」在不同机器上会生成字节不同的产物，
 * `npm run check` 的逐字比对就会误报。 */
const normalize = (s) => s.replace(/\r\n/g, '\n');

/** @returns {Promise<string>} 生成后的完整 HTML（恒为 LF） */
export async function buildPage() {
  const tpl = normalize(readFileSync(TEMPLATE, 'utf8'));
  if (tpl.split(MARKER).length - 1 !== 1) {
    throw new Error(`模板里 ${MARKER} 必须恰好出现一次`);
  }

  const result = await build({
    entryPoints: [join(root, 'src/web/main.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    charset: 'utf8',
    legalComments: 'none',
    write: false,
    logLevel: 'silent',
  });
  const js = normalize(result.outputFiles[0].text).trimEnd();
  const html = tpl.replace(MARKER, () => js);

  // 这两条是服务端 WORK（__PSIG__ → PARSER_SIG）能生效的前提，
  // 构建脚本必须自己守住，不能等浏览器里才发现指纹对不上。
  if (html.split('__PSIG__').length - 1 !== 1) {
    throw new Error('生成的页面里 __PSIG__ 不是恰好一次，服务端无法替换解析指纹');
  }
  if (!/\b(?:const|let|var)\s+APP_EPOCH\s*=\s*['"]__PSIG__['"]/.test(html)) {
    throw new Error('APP_EPOCH 没有原样保留占位符（可能被打包器改名或内联），缓存失效会失灵');
  }
  return html;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const html = await buildPage();
  let before = '';
  try { before = readFileSync(OUTPUT, 'utf8'); } catch {}
  if (normalize(before) === html) {
    console.log('src/page.html 已是最新（无改动）');
  } else {
    writeFileSync(OUTPUT, html);
    console.log(`已生成 src/page.html（${html.length} 字节，${html.split('\n').length} 行）`);
  }
}
