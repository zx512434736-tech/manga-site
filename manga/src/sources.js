/**
 * 源清单 —— 全站唯一的「有哪些源」的真相。
 *
 * 以前 src/index.js 和 src/web/env.js 各手写一份，只靠注释互相提醒。漏改 env.js 时，
 * 后端能搜到、前端 SOURCES[k] 却是 undefined，用户点进去看到的是「没认出这是哪个
 * 受支持源的地址」（comic.js 的兜底分支），排查起来很绕。
 * 现在两边都 import 这一个模块，tools/check-sources.mjs 会断言没人再手写第二份。
 *
 * 字段：
 *   key        对外标识，出现在 URL（?src=）与书架条目里；改名等于换源，慎动
 *   label      界面上显示的名字
 *   kind       用 rules.js 里哪一套解析规则（多数与 key 相同）
 *   origin     站点根地址
 *   referer    取页/取图时带的 Referer（防盗链是逐站校验的）
 *   imgHosts   图床域名，后缀匹配；图片代理只放行这里列的（外加 ALLOWED_IMG_HOSTS）
 *   readable   章节图拿得到，可以在本站读
 *   searchable 参与全源聚合搜索
 *   noFeed     不进「最近更新」榜（没有更新页或连不上时用）
 *
 * 注意：这个模块会被打进前端页面，而对象字面量**内部**的注释会被打包器原样保留，
 * 等于把开发笔记发给每个访客。所以注释一律写在对象外面，对象里只放数据。
 *
 * 已下线的源，恢复时在这里加回一段，再去 rules.js 补规则：
 *
 *   漫士多（msd）、异次元（ycymh）2026-12-06 下线：源站从住宅网络和 Cloudflare 边缘
 *     两边都连不上（TCP 层超时 / 拒绝连接，不是封 CF 出口），目录和图片全废，
 *     relay 也绕不过去。
 *   包子漫画（kukuc）2026-12-06 下线：规则本身没问题（明文图链、无水印、图床永久有效），
 *     但源站把「最新章节」锁在自家 App 里，网页端只回一张二维码推广图，必然慢一话，
 *     当不了主力源。留着只会让人点最新话就碰一堵墙。
 *   漫画狗（dgm）移除：站方对绝大多数章节图直接返回 500，能读的只剩极少数老作品。
 *   图库（tuku）、MangaBZ 移除：解析规则一并删了，留着只会让检查工具给已经不通的源发 PASS。
 *   G站（godamh，包子系换皮站）移除：更新比别的源慢一截，追更体验不如现有两源；
 *     想恢复要把「章节表/图片走 v2 接口 + 浏览器解码」整套反向做一遍。
 *
 * 2026-12-07 接入漫画鱼（manhuayu）：图清单是 AES-128-CBC 密文，密钥固定、全站共用，
 * 已经用 WebCrypto 在 Worker 里解（见 rules.js 的 parseManhuayuChapter），不再需要
 * 把 crypto-js 打进页面。图床 six.mhpic.net 校验 Referer，裸请求 403，所以 referer 必须填；
 * mwappimgs.cc 只出现在少数老作品的封面上，一并放行。
 */

export const SOURCES = {
  wmh1234: {
    key: 'wmh1234',
    label: '漫画1234',
    kind: 'wmh1234',
    origin: 'https://m.wmh1234.com',
    referer: 'https://m.wmh1234.com/',
    imgHosts: ['wmh1234.wszwhg.net'],
    readable: true,
    searchable: true,
  },

  wmanhua: {
    key: 'wmanhua',
    label: 'W漫画',
    kind: 'wmanhua',
    origin: 'https://www.wmanhua.com',
    referer: 'https://www.wmanhua.com/',
    imgHosts: ['wmanhua.com'],
    readable: true,
    searchable: true,
  },

  manhuayu: {
    key: 'manhuayu',
    label: '漫画鱼',
    kind: 'manhuayu',
    origin: 'https://m.manhuayu88.com',
    referer: 'https://m.manhuayu88.com/',
    imgHosts: ['mhpic.net', 'manhuayu88.com', 'mwappimgs.cc'],
    readable: true,
    searchable: true,
  },
};
