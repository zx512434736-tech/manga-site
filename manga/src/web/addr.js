/* 前端模块之一：把用户粘进来的一串东西认成 { src, id }。
 *
 * 单独成模块的原因：这段逻辑只依赖源清单、不碰 DOM，所以能被 node:test 直接覆盖
 * （见 test/addr.test.mjs）。以前它埋在 views.js 里，改了只能靠手点验证。
 *
 * 加源时**不需要改这个文件**：每个源在自己那条清单里声明 urlMatch，
 * 这里按清单顺序逐个试。漏填 urlMatch 会被 tools/check-sources.mjs 拦下。
 */

import { SOURCES } from '../sources.js';

/* 已下线源的地址仍然要认出来：认成「这个源不支持」比认不出更好——
 * 认不出就会拿 id 去全网搜，蹦出一堆不相干的结果（包子系换皮站曾踩过）。 */
const RETIRED = /(?:kukuc\.co|baozimh\w*\.com)\/comic\/([A-Za-z0-9_-]+)/i;

/** 从输入里认出「这是某部漫画」：认不出就返回 null（调用方当关键词搜） */
function parseTarget(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;

  for (const key of Object.keys(SOURCES)) {
    const src = SOURCES[key];
    const re = src && src.urlMatch;
    if (!re) continue;
    const m = s.match(re);
    if (m && m[1]) return { src: key, id: m[1] };
  }

  const retired = s.match(RETIRED);
  if (retired) return { src: 'kukuc', id: retired[1] };

  // 别的站的 /comic/ 地址不猜源：各源 ID 体系互不相通，猜错会打开另一本书。
  // 返回 src:'' 让调用方给出「这个源不支持」的明确提示。
  const generic = s.match(/\/comic\/([A-Za-z0-9]+)/i);
  if (generic) return { src: '', id: generic[1] };

  // 只有长得像 ID 的才当 ID；漫画名里基本不会只有字母数字
  if (/^[A-Za-z0-9]{8,20}$/.test(s)) return { src: '', id: s };
  return null;
}

export { parseTarget };
