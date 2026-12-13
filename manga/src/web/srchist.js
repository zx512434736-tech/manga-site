/* 账本摘要：把 /api/sources?history=N 的形状摊成「按源、按天」的行。
 *
 * 单独拆出来只为一件事：这段判断（哪些算失败、ok 怎么计数、空日要不要留行）
 * 值得被单测，而 UI 模块（srchealth.js）依赖 a11y / api，那两个在 node 里 import 不进来
 * —— 它们在顶层摸了 window。所以这里零 import、纯数据进纯数据出。
 *
 * 输入形状（后端 src/srclog.js 的 readStats 原样）：
 *   { '20261213': { wmh1234: { comic: { ok: {n,last}, source_throttled: {n,last} } } } }
 * 输出：
 *   [{ key:'wmh1234', rows:[{ day:'20261213', okN:2, bad:[{op,state,n,last}] }] }]
 *
 * @param {Object} history 账本
 * @param {string[]} srcKeys 想看的源（按顺序；传空则用账本里出现过的）
 * @param {string[]} days 想看的日期，新的在前
 */
export function summarize(history, srcKeys, days) {
  const h = history || {};
  const wantDays = days || Object.keys(h).sort().reverse();
  /* 不传 srcKeys 时要从「每个日期的第二层」里取源，不能直接 Object.keys(history)
   * —— 第一层是日期。第一版就写错了，靠这条单测抓出来的。 */
  let keys = srcKeys;
  if (!keys || !keys.length) {
    keys = [];
    const seen = new Set();
    for (const day of wantDays) {
      for (const k of Object.keys(h[day] || {})) {
        if (!seen.has(k)) { seen.add(k); keys.push(k); }
      }
    }
  }
  const out = [];

  for (const key of keys) {
    const rows = [];
    for (const day of wantDays) {
      const perSrc = (h[day] || {})[key];
      if (!perSrc) continue;

      let okN = 0;
      const bad = [];
      for (const op of Object.keys(perSrc)) {
        const byState = perSrc[op] || {};
        for (const state of Object.keys(byState)) {
          const rec = byState[state] || {};
          const n = Number(rec.n) || 0;
          if (!n) continue; // 0 次的格子是读坏了留下的空壳，不算一天
          if (state === 'ok') {
            okN += n;
            continue;
          }
          bad.push({ op, state, n, last: Number(rec.last) || 0 });
        }
      }

      // 一天里既没有失败、也没有成功回源，就没必要占一行
      if (!bad.length && !okN) continue;
      // 次数多的先说；同次数的按 op 名排，保证同样数据每次渲染顺序一致
      bad.sort((a, b) => b.n - a.n || String(a.op).localeCompare(String(b.op)));
      rows.push({ day, okN, bad });
    }
    out.push({ key, rows });
  }
  return out;
}

/** '20261213' → '12/13'。账本的天是北京时间，取后四位即可，不做时区换算。 */
export function fmtDay(day) {
  const s = String(day || '');
  return s.length === 8 ? s.slice(4, 6) + '/' + s.slice(6) : s;
}
