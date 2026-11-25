// 请求源站时用的 User-Agent。
//
// 单独抽成一个模块，是因为两个文件都要用：
//   - index.js：抓目录 / 章节 / 图片
//   - rules.js：异次元搜索的 searchInit（源站只认移动端 UA + POST）
// 之前 rules.js 里直接写了 MOBILE_UA，而它只定义在 index.js 的模块作用域里，
// 运行时取不到 → ReferenceError，异次元的直连兜底（relay 挂掉时的那条路）必然失败。
// 这类「隐式跨模块引用」只有真调用才暴露，所以把常量集中放在这里。

export const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 异次元的站内搜索只认「移动端 UA + POST」：同样的 key 用 GET、或用桌面 UA POST，
// 返回的都是空列表（站点 MIP 模板的 bug）。抓目录/章节仍然用上面的桌面 UA。
export const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';