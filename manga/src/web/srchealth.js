/* 前端模块：源健康面板。
 *
 * 为什么单独做一个：`/api/sources` 的健康度是 5 分钟滚动窗口，只回答「此刻」；
 * 12-13 加的账本（`src/srclog.js`）把「哪天哪个源哪项能力失败了」按天记进 KV，
 * 但一直没有地方看 —— 想查「上周三是不是偶发」还得手开接口。
 *
 * 默认零请求：只有点书架页那个入口、或地址带 ?src=1 时才读 /api/sources?history=7。
 * 首页每次都问这个接口会多读几十个 KV 键，所以不进常规渲染路径。
 *
 * 「哪些算失败、ok 怎么计数」的判断在 srchist.js（零依赖、有单测），这里只负责取数与拼 HTML。
 */

import { api, OP_CN, FAIL_CN } from './api.js';
import { esc } from './text.js';
import { openDialog } from './a11y.js';
import { summarize, fmtDay } from './srchist.js';

/* 账本的 op 比 OP_CN 多一个 updates（更新检查）；state 比 FAIL_CN 多 ok / fallback。
 * 补齐放在这里，别去改 api.js —— 那几个是给「最近一次故障」横幅用的，语义更窄。 */
const OP = { ...OP_CN, updates: '更新检查' };
const STATE = { ok: '正常', fallback: '回源失败·用旧清单', ...FAIL_CN };

const pad = (n) => String(n).padStart(2, '0');

/** last 是时间戳（不是字符串）。用浏览器本地时区显示，用户在国内就是北京时间。 */
const fmtStamp = (ts) => {
  if (!ts) return '';
  const d = new Date(Number(ts));
  if (Number.isNaN(d.getTime())) return '';
  return d.getMonth() + 1 + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
};

function bodyHtml(history, sources) {
  const h = history || {};
  const days = Object.keys(h).sort().reverse();
  if (!days.length) {
    return '<div class="empty">最近 7 天没有账本记录。可能是这几天所有请求都命中了缓存（缓存命中不记账），也可能是刚部署还没跨天。</div>';
  }

  const list = sources || [];
  const label = new Map(list.map((s) => [s.key, s.label || s.key]));
  const sum = summarize(h, list.map((s) => s.key), days);
  const blocks = sum.map(({ key, rows }) => {
    const lines = rows.map((r) => {
      const val = r.bad.length
        ? r.bad.map((b) => `<span class="srb${b.state === 'fallback' ? ' srb-warn' : ''}" title="${
          esc(fmtStamp(b.last))
        }">${esc((OP[b.op] || b.op) + ' ' + (STATE[b.state] || b.state) + ' ' + b.n + ' 次')}</span>`).join('')
        : `回源 ${r.okN} 次，正常`;
      return `<div class="srrow"><span class="srday">${esc(fmtDay(r.day))}</span><span class="srval">${val}</span></div>`;
    }).join('');
    return `<div class="srblock"><div class="srname">${esc(label.get(key) || key)} <span class="dim">${esc(key)}</span></div>${
      lines || '<div class="srrow"><span class="srday">—</span><span class="srval">这 7 天没有回源失败</span></div>'
    }</div>`;
  }).join('');

  return blocks || '<div class="empty">没读到源清单。</div>';
}

export async function openSrcHealth() {
  const mask = document.createElement('div');
  mask.className = 'mask';
  mask.innerHTML = `
    <div class="sheet">
      <button class="btn close" id="shClose">关闭</button>
      <h3>源健康 · 最近 7 天</h3>
      <div class="sub">只记真正回源过的失败：边缘缓存命中、章节清单来自 KV 都不算，作品下架也不算。
        按北京时间分天，鼠标停在色块上能看到最后一次的时间。日期越新越靠上。</div>
      <div id="shBody"><div class="empty">读取中…</div></div>
    </div>`;
  document.body.appendChild(mask);

  const close = openDialog(mask);
  mask.onclick = (e) => { if (e.target === mask) close(); };
  mask.querySelector('#shClose').onclick = close;

  const body = mask.querySelector('#shBody');
  try {
    // history=7 才返回账本；不带这个参数接口只给「最近一次」的健康度
    const data = await api('/api/sources?history=7');
    body.innerHTML = bodyHtml(data.history || {}, data.sources || []);
  } catch (e) {
    body.innerHTML = `<div class="empty">读不到账本：${esc(e.message)}。账本要 KV 与鉴权都正常才读得到。</div>`;
  }
}
