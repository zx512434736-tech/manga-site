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
 *   urlMatch   从粘贴的地址里认出这个源的正则，第 1 组是作品 id。
 *              加源时务必填——前端「粘地址进书架」只按这张表逐个试，
 *              没填的源粘进来会被当成关键词去搜，搜出一堆不相干的结果。
 *   readable   章节图拿得到，可以在本站读
 *   searchable 参与全源聚合搜索
 *   noFeed     不进「最近更新」榜（没有更新页或连不上时用）
 *   retry      连接层失败时额外重试几次（默认 0；只给会 RST 的镜像站用，别滥用）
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
 * 2026-12-10 新增 TIBIU（comic.tibiu.net）：结构最干净的一个源——目录是 GET JSON，
 *   章节图在页面内埋的 comicReaderConfig JSON 里，图床 s3-aws.tibiu.xyz 是**明文**且不校验
 *   Referer（漫蛙原站那套 AES + 域名池它已经转存时解掉了）。
 *   但它限流很硬：连发约 20 个请求就直接 RST（不是 429），首页和搜索页尤其脆弱。
 *   2026-12-10 晚：摸到它的接口命名空间（data/book/homepagedata/rankdata）后补全了能力——
 *   搜索走 /index.php/api/data/search?key=，更新榜走 /index.php/api/homepagedata 的
 *   data.latest（就是首页那块「最近更新」，12 条带最新话和时间）。所以不再是纯旁路源，
 *   重新加回聚合搜索与「最近更新」榜。
 *   代价要记住：边缘是共享出口 IP，别人刷它也记在我们头上。任何「批量抓取」都会把自己
 *   关在门外（回 RST 而不是 429），所以它只参与**用户主动触发**的低频请求：搜索（按查询词
 *   缓存 10 分钟）、更新榜（Cron 每 10 分钟一次）、书架更新检查（15 分钟缓存）。
 *   它的封面和目录元数据都在页面 <title> 与 og:image 里，作者字段要靠接口才有，先留空。
 */

export const SOURCES = {
  wmh1234: {
    key: 'wmh1234',
    label: '漫画1234',
    kind: 'wmh1234',
    origin: 'https://m.wmh1234.com',
    referer: 'https://m.wmh1234.com/',
    imgHosts: ['wmh1234.wszwhg.net'],
    urlMatch: /wmh1234\.com\/comic\/(\d+)(?:\.html)?/i,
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
    urlMatch: /wmanhua\.com\/comic\/(\d+)/i,
    readable: true,
    searchable: true,
  },

  tibiu: {
    key: 'tibiu',
    label: 'TIBIU',
    kind: 'tibiu',
    origin: 'https://comic.tibiu.net',
    referer: 'https://comic.tibiu.net/',
    imgHosts: ['s3-aws.tibiu.xyz'],
    // 网页地址（/comic/53393、/chapter/53393/1462487）和它自己的接口地址都能认；
    // 接口那两条 query 里的 mid 就是作品 id（chapter 接口是按作品列目录）
    urlMatch: /comic\.tibiu\.net\/(?:comic|chapter|index\.php\/api\/comic\/(?:detail|chapter)\?mid=)(\d+)/i,
    retry: 1,
    readable: true,
    searchable: true,
  },
};
