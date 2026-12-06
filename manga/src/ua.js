// 请求源站时用的 User-Agent。
//
// 单独抽成一个模块，是因为规则文件（rules.js）里也可能要用它：
// rules.js 是独立模块，不能引用 index.js 的模块作用域常量（曾经因此踩坑：
// 规则里写了 MOBILE_UA，运行时取不到 → ReferenceError，而且只有真调用才暴露）。
// 所以常量集中放在这里，两边都 import 同一个来源。

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 移动端 UA。有的漫画站（MIP 模板那种）站内搜索只认「移动端 UA + POST」，
// 同样的关键词用桌面 UA 会回空列表。当前两个源都不需要它，
// 留着给以后接同类模板的站点用：规则里写 searchInit 时带 'user-agent': MOBILE_UA。
export const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
