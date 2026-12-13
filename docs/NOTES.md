# 架构决策与踩坑清单

> 这份文档替代了散落在会话里的临时笔记。**不含任何密钥**：密钥在 `.dev.vars` / `wrangler secret`。
> 记录「为什么这么做」和「踩过什么坑」，避免下次重新踩一遍。

---

## 目录

按「想查什么」找，不用从头翻。章节编号是追加顺序，不是阅读顺序。

| 想查 | 去看 |
|---|---|
| 架构红线：为什么不存图、为什么没有数据库 | 一、四 |
| 某个源为什么下线 / 各源站的脾气 | 二 |
| 加一个源、判断它能不能接 | 十六、十九 |
| 源站改版后规则怎么写，怎么验 | 十六 |
| 前端为什么拆模块、模块地图在哪 | 九 |
| 阅读器黑图 / 慢 / 并发 / 直连线路 | 十、十二、十三 |
| 弹层键盘与读屏 | 十五 |
| 后端拆了哪几块、为什么拆 | 十四、二十 |
| 加一个接口该往哪个文件写、路由顺序在哪 | 二十 |
| 图床签名过期导致整站黑图 | 十七 |
| 源失败怎么记账、怎么读历史 | 十八 |
| 踩过的具体坑（wrangler / CRLF / SW / 跨模块引用） | 三 |
| 改动方法论、验证手段清单 | 八 |

---

## 一、为什么是这个架构

### 需求

自用（不公开传播）、追更连载、纯浏览器 PWA、**不保存漫画资源**。

### 选型对比（已定：方案 A）

| 方案 | 结论 |
|---|---|
| **A. Worker 代理 + Cache API** | **采用**。不存储、不碰 R2、不需要绑卡，成本恒为 0 |
| B. 抓取入库 R2 + 302 直链 | 否决：为省用不完的额度付出整条管线 + 绑卡，且违背「不存储」意图 |
| C. 自建 ECS 出口 + CDN 前置 | 否决：缓存未命中仍回源 ECS，上行瓶颈没解决 |

### 带宽测算（关键约束）

自有 ECS 公网上行实测约 **3.2 Mbps**，单页漫画约 500KB —— 图片**绝不能**从自有服务器出口。
所以 ECS 只承担 KB 级的搜索中转（relay），图片一律走 CF 边缘 + Cache API。

### 额度

10 万请求/天 ÷ 20 页/话 ≈ 5000 话/天。个人阅读量占不到 1%。
真正风险不是额度，而是**源站封 CF IP 段**或触发人机验证。

---

## 二、源站各自的脾气

| 源 | 搜索 | 目录 | 章节 | 取图 |
|---|---|---|---|---|
| 漫画1234 wmh1234 | GET 正常 | 正常 | JS 跳转壳 → 再抓阅读页 | 图床**不需要** Referer |
| W漫画 wmanhua | GET `/search?query=` 正常（模糊偏宽，会凑满 24 条） | **详情页只嵌最新 12 话**，全量走 `POST /comic/<id>` | 明文 `totalPages` + `imgBaseUrl` | 自建 CDN，**Referer 和 UA 都不校验** |

W漫画（wmanhua.com）是 2026-12-06 接入的第二源（当天漫士多、异次元下线后，站点只剩它和漫画1234）。三个要点：

1. **目录不在详情页里**。详情页 `<div id="chaptersList">` 只嵌最新 12 话，
   全量调 `POST /comic/<id>`（无 body，返回 `{data:{chapters:[{id,chapterName}]}}`）。
   接口失败时**不降级成那 12 条**——否则用户会以为这本书只有 12 话，比报错更糟。
2. **图片地址是明文拼的**：`var imgBaseUrl = '…/mh/<hash>/' + ('<章节uuid>' || '章节名') + '/'`，
   第 i 张 = `imgBaseUrl + i + '.webp'`，`totalPages` 就是页数。不需要解密、不需要跳转。
   路径里的 `uuid` 是每话一个，所以每话仍要抓一次章节页（1 次请求，和别的源持平）。
3. **目录里混了 15 条通知**（休更公告/加更通知/抽奖活动）。`parseWmanhuaChapters` 只过滤
   **没有话号**的通知类条目，有话号的章节名里带「活动」也不会被误伤（444 → 429 条）。

### 已评估并移除的源

- **漫士多（manshiduo.org）/ 异次元（ycymh.com）**：2026-12-06 同时下线。两家同属「zhuimh」模板
  （目录页结构一致、章节页用 AES 加密的 `params` 携带图片清单），原先承担的国漫/日漫目录很全，
  但当天起**源站从住宅网络和 Cloudflare 边缘两边都连不上**：
  漫士多 IP 的 80/443 在 TCP 层直接超时（主机或机房整段不通），
  异次元 80 端口 `ECONNREFUSED`、443 超时、CF 边缘拿 521。
  这不是「封 CF 出口」——那种情况住宅网络还能通、挂 relay 能绕；这次是源站本身不可达，
  relay 也无能为力。留下两处通用能力（虽然当前无人使用）：
  1. `/api/chapter` 里「规则写 `chapter.params` + AES 解密图片清单」的通道已随源一起删除；
  2. `chapters.js` 的 `ycymhVol` 章号解析器（「卷三 177」换算全局话号）**保留**，
     纯函数 + 单测齐全，以后遇到同类卷号模板写 `numberer: 'ycymhVol'` 即可。
- **G站（godamh.com）**：包子漫画（baozimh）的换皮站，目录最全，但**更新明显慢于其它源**
  （更新榜长期停在几天前的量），追更体验不划算，2026-12-06 整源下线（代码已清干净，
  书架里的旧条目会自动进「来源已下线」区块）。两个教训留着：
  1. 它的章节表和图都不在 HTML 里，要走 `v2.apikk.top` 接口，规则文件表达不了；
  2. 图片清单是 26KB 混淆解码器，**不能进 Worker**——import 进去被 CF 直接拒收
     （`10021 启动 CPU 超限`），改成请求内动态 import 也超 Free 计划每请求 10ms 的预算。
     只能在浏览器解：后端只回密文（`decode` + `blob`），前端 `import` 解码模块。
- **漫画狗（dgm）**：绝大多数章节图直接 500，只留得下极少数老作品，点进去满屏「这张没取到」。

### 已验证的结论（别再重测）

- 同一个搜索请求：住宅 IP 返回 7 条，CF 边缘返回 `{"msg":"搜索繁忙"}`。**出口身份不同，不是代码问题。**
- 换 VPS / 换框架解决不了：机房 IP 只会更糟。
- 78 个源体检里 61 个 CF 边缘可达，卡的是「可搜 + 可读 + 图能取」三者同时满足的源很少。

---

## 三、踩过的坑

### 1. 跨模块隐式引用 → ReferenceError

`rules.js` 里用了 `index.js` 的局部常量 `MOBILE_UA`。语法检查通过、fixture 也过，
只有真调用才抛错，而它恰好藏在「relay 挂了才走」的兜底路径里，**静默失效很久**。
→ 已抽 `src/ua.js`；`check-rules.mjs` 里加了 searchInit 冒烟断言。

### 2. 防盗链：带 Referer 反而害事

思思源某图床**带 Referer 会返回「请到本网站阅读」占位图**，不带才给真图。
→ `refererFor()` 支持「故意不带 Referer」，返回空串即可。

### 3. 占位图识别

图床 301 到 `/link/link.webp` 时返回的是广告图，不能当漫画页。
→ `proxyImage` 里显式检测该路径，宁可报错也不显示假图。

### 4. 重复上传：按话号合并，不按条数

源站重传会在目录顶部追加一条「标点不同」的同话条目。只按 id 去重去不掉。
→ `merge: true` 按话号合并成一条，`alt` 留作副本兜底。

### 5. 话号 ≠ 目录条数（两处都栽过）

漫画1234 这类站的目录里混着几十个「只有名字、没有话号」的条目（顽童姐弟、蜀山掌门…），
于是 `maxNo`（259）可能远小于目录条数（268）。两个地方必须分清：

- **判断有没有更新** → 用话号（`maxNo`），否则番外/试看版的大编号会让角标永远不亮。
- **显示读到哪儿 / 剩几话** → 用**目录位置**（`hist.index` / 总条数），
  否则拿「话号 259 ÷ 条数 268」会算出 97%、剩 9 话，明明已经追平。
  （2026-11-26 修过一次：首页「继续阅读」卡就犯了这个错。）

### 6. 隐私模式 / 严格模式

- Worker 不能 `eval`（MangaBZ 的 packer 只能手工还原）——该源已下线，相关代码已删。
- `atob` 可用，WebCrypto 的 AES-CBC 自带 PKCS7，不用自己补位。

### 7. wrangler 在本机的两个坑

- **`*.workers.dev` DNS 污染**：curl 直连不通，走系统代理才通。线上验证时注意区分「站挂了」和「DNS 挂了」。
  - 实测（2026-12-07）：本机解析返回 `128.242.240.212` + `2a03:2880:...:face:b00c`，都是 Facebook 段。
  - **`--resolve` 换真 IP 没用**：DoH（`doh.pub`）能查到真地址 `104.21.73.159` /
    `172.67.163.217`，但 `curl --resolve` 仍 exit=7 —— 连接本身被断，不是纯 DNS 问题。
    hosts 固定 IP 同理，别浪费时间。
  - 能走通的是本机代理 `127.0.0.1:7890`（Clash 默认端口），走 HKG 节点。
    `npm run online` 已把这条路固化成一条命令（`tools/online-check.mjs`）。
  - `wrangler dev --remote` 也能起本地端口（隧道走 `api.cloudflare.com`，不需要解析
    workers.dev），但它会重传一份代码、用 `.dev.vars` 的本地密钥，且实测 runtime 崩过一次
    ——只适合调试边缘行为，不能当线上验收。
  - 根治已完成：`manga.bg365.dpdns.org` 已绑成 Worker 的自定义域名（`wrangler.toml`
    的 `[[routes]] custom_domain`），直连可达（Cloudflare 任播 `104.21.x` / `172.67.x`），
    日常入口用它，`workers.dev` 只留兜底。
  - 验收工具：`npm run online`（公开端点 + sw.js 哈希）／
    `SITE_TOKEN=... npm run online:ui`（真 Chrome，量首屏与懒加载）。
    令牌只从环境变量读，不落盘；`?t=` 那条兼容路径正好用来换会话。
  - **本地 `wrangler dev` 的会话 cookie 带 `Secure`**，在 `http://127.0.0.1` 下浏览器
    不会回传，带 cookie 调本地接口会 403。要验解析逻辑，直接用 node 调 `RULES` 的函数，
    比在本地起服务绕鉴权快得多。
- **凭证目录不一致**：授权写在真实用户目录，CLI 会话用的是另一个 `USERPROFILE` →
  `whoami` 说没登录。指定 `XDG_CONFIG_HOME` 即可。
- 登录卡在 `localhost:8976` 回调（代理拦截）时用 `wrangler login --device`。

### 8. 切卡片时锚点属性顺序会把 id 切错位（接 G站时栽过，那个源已下线）

- 卡片长这样：`<a href="/manga/xxx" class="slicarda">`。规则里 `item` 如果写成 `class="slicarda"`，
  切点落在 `href` **之后**，于是这一条的 `href` 被切进上一块。
- 症状极具欺骗性：条数只少 1 条（29 而不是 30），每条都有 id、有标题、有封面，检查全过，
  但**点进去全是隔壁的漫画**——id 整体错位成下一条。
- 修法：`item` 用零宽前瞻切在 `<a` 之前 —— `/(?=<a\s[^>]*class="slicarda")/`，
  这样 `href`、标题、封面落在同一块。同理适用于任何「id 在切点之前」的列表结构。
- 防御：`tools/check-rules.mjs` 的 `pairCheck` 拿规则自己的 `id` 正则扫一遍原文，
  要求解析结果的 id 顺序与之完全一致（错位一位就报错）。只数条数、看字段是否为空，抓不到这个 bug。

### 9. 配对检查的基准范围要对准列表区（接 W漫画时栽过）

- W漫画首页同时用 `class="comic-cover"` 渲染三个区块：今日推荐、热门漫画、本周排行、最近更新。
  `pairCheck` 原来拿 `recent.id` 正则扫**整篇文档**当基准，第一条必然取自「热门漫画」，
  于是「最近更新」的第一条永远「错位」——规则明明是对的，检查却报错。
- 修法：给用例加 `scope`（`/<h2 id="latest-title">[\s\S]*/`），基准只从列表区里扫。
- 教训：**校验基准本身也要限定范围**。这类误报会让人去改对的规则，比漏报更费时间。

### 10. Service Worker 的坑

- 导航请求网络优先，壳离线可开；接口走 SWR（3 分钟），所以「改了接口逻辑但页面没变」先怀疑 SW。
- SW 只缓存 `res.ok` 的响应，401/403 不会被缓存。

### 11. 聚合搜索的排序：跨源同名必须相邻（2026-12-07）

`/api/search` 原来是 `groups.flatMap(...)`，也就是**按源分段**：漫画1234 的结果全在前，
W漫画的全在后。搜「少年佣兵」时同一部作品一个在第 1 位、一个在第 9 位，读者看不出
哪个源更新得多，也就没法判断该点哪个。

现在拼完之后过一道 `clusterByTitle()`（`src/titles.js`）：

- **标题归一**：NFKC（全角转半角）、去标点空格、小写、常见繁体折简体、去掉「之/的」。
  例：「斗破苍穹·药老传奇」=「斗破苍穹之药老传奇」=「斗破苍穹.药老传奇」。
- **组内按最新话号从新到旧**，把更新更多的源顶到组首，封面左上角标「最新」（`.picktag`）。
  并列不标——标了会让人误以为那边更好。
- **同源同话号只留一条**：W漫画 的 584「少年佣兵」与 8662「少年傭兵」都是第280話，
  是源站自己重复收录。
- 组与组之间保持「该标题第一次出现的位次」，不搅乱各源自己的相关度顺序。

两条必须守住的边界：

1. **宁可漏合并，不能误并。** 繁简表只收「一简对一繁」且无歧义的字；干/乾/幹、后/後、
   里/裡、台/臺 这类故意不收。形近字（少年佣兵 / 少年骑兵）不能折叠。
2. **话号解析取最后一个「第N话」**。`[第3季] 第235话 - 裂纹扩散2` 要得 235，取第一个会得 3。
   `最终话` 记 `END_RANK`（比任何具体话号都新），`待浏览`/`后续`/`番外` 返回 `null` 排组尾。

单测在 `test/titles.test.mjs`（15 条），用的是线上真实搜索「少年佣兵」的结果集。

---

## 四、缓存策略（三层，别搞混）

| 层 | 对象 | TTL | 失效方式 |
|---|---|---|---|
| 浏览器内存 | 本次会话的目录/章节 | 会话 | 刷新页面 |
| Service Worker | 页面壳 + 接口 JSON | 壳长期 / 接口 3 分钟 | 换版本号或等 SWR |
| Worker Cache API | 目录 10 分钟、章节 30 分钟、搜索结果 10 分钟、单本摘要 15 分钟、图片 1 年 | 见左 | **键里带 `cacheTag()`**，规则一改自动换键 |
| KV | 最近更新榜快照（Cron 每 10 分钟） | 覆盖写 | 下一轮 Cron |

要点：
- `cacheTag()` 把 `RULES` 的正则与函数源码算成短哈希 → 规则改动自动让旧解析结果失效，不用手改 v1/v2。
- 图片缓存只跟 `CACHE_FORMAT` 走，不跟规则走，否则改一次规则要全量重下图片。
- 章节缓存键必须包含 `comic` 和 `alt`，否则不同副本会串图。
- 只缓存成功响应，错误每次现查，避免一次抖动被钉住 10 分钟。

---

## 五、错误分类（前端靠它说人话）

| code | 含义 | 用户该做什么 |
|---|---|---|
| `source_blocked` | 被源站拦（403/challenge） | 换源 |
| `source_throttled` | 纯限流 | 等几分钟 |
| `source_timeout` | 上游超过 12s 没回 | 稍后 / 换源 |
| `source_down` | 源站 5xx | 等它恢复 |
| `source_unreachable` | 连接层失败 | 稍后再试 |
| `source_changed` | 页面能开但解析不到 | 改规则（跑 `npm run rules` 定位） |
| `dead_link` | 源站没这一部/这一话 | 换源或删掉 |

### 出错面板必须带动作（2026-12-06）

源站挂了的时候，用户点开书架里那本书只会看到「目录取不回来」，唯一的出路是回书架重新搜一遍书名——
换源功能其实早就写好了（`openSwitch` / `doSwitch`），只是**目录都没加载出来时那个「换个源」按钮压根没渲染**。

教训：错误页不能只报错。凡是「换一条路就能继续」的失败，都要在错误面板里直接给出口。
现在目录页和阅读页的错误框都带「重试 / 换个源」，换源会拿书架里存的书名去别的源搜同名，
选完按「第 N 话」接上已读位置、书架条目就地替换（旧条目记墓碑，防止多设备同步复活）。
拿不到书名（不是从书架打开的）时不拿 id 去瞎搜，直接引导粘地址。

---

## 六、演进记录：2026-11-26 七步优化

一次连续会话里做完，**每一步单独提交、单独部署、单独验证**，任何一步都能 `git revert` 单独回退。
表格里的耗时是本地 `wrangler dev` 实测（同一台机器、同一源站）。

| 步 | 提交 | 线上版本 | 改动 | 实测 / 效果 |
|---|---|---|---|---|
| 0 | `2ef4fe3` `c56f1bf` | — | 建 git 基线（31 文件）、`.gitignore` / `.gitattributes` | 仓库 0.3MB；`.dev.vars` 与 `.wrangler` 不入库 |
| 1 | `f5a3a24` | `44e794c2` | **P0**：`MOBILE_UA` 抽模块修 ReferenceError、`/img` SVG 白名单 + 端口校验、`fetchT` 统一超时、页面 CSP | 异次元搜索直连兜底从「永久失败」→ 7 条结果；`/img` 对 `image/svg+xml` 返回 502 |
| 2 | `b390daa` | `56015e00` | 更新检查 30 分钟节流（`mk.updts`）+ 批量 20→30 + 书架「检查更新」按钮 + 副标题显示「N 分钟前核对过」 | 切筛选/改排序不再重复打 `/api/updates` |
| 3 | `5f379b8` | `d1316c07` | 目录 10 分钟 / 章节 30 分钟服务端缓存（键带 `cacheTag()`，含 `comic` / `alt`） | 目录 460ms → **8ms**，章节 732ms → **9ms**；改规则自动失效；错误不缓存 |
| 4 | `3a2316e` | `264c1f1b` | `mapLimit` 并发闸门 10（30 部最多 3 波） | 24 部冷请求 **1.86s**，顺序与去重正确 |
| 5 | `c345299` | `4433641c` | 滚动回调 rAF 合并 + 页码改二分查位置表（失效时机：图片撑开 / 补尺寸表 / 换宽度 / resize） | 179 页章节每帧从 150+ 次布局查询 → 1 次；新旧算法 1 万次对比 0 处不一致 |
| 6 | `4abf25d` | `3d6449e0` | 删 `unpackPacker` / `mbzImageUrl` / `RULES.tuku` / `RULES.mangabz`（116 行 + 900KB fixture）；check 覆盖补到 3 层；归档探针脚本；写 README + 本文档 | 上传少 5KB；`check` 从 5 项 → 11 项 |
| 7 | `258a60a` | `1942a592` | `pickSource` 严格化（`bad_src` 400）、JSON 去缩进、移动端删除按钮、阅读页标题带话名 | 打错 `?src=` 不再静默返回默认源数据；大 JSON 省 3~8% |

### 数值校准（别被自己的估算骗了）

- 并发闸门最初打算取 **6**，算下来 30 部冷请求要排 5 波，**比改前更慢**，最后取 **10**（3 波）。
- JSON 去缩进原本估「省 10~15%」，实测 **3.1%**（95 张图那一话）——大头是图片 URL 本身，不是缩进。章节越大越接近 8%。

### 一个非代码问题的排查示例

本轮本地验证时 `msd` 目录返回 `502 source_blocked (upstream 403)`，但：

- 本机 `curl` 直连 manshiduo 详情页 → **200**
- 线上 KV 更新榜快照 → `at` 是新的、三源各 20 条、`stale: false`

结论：**线上（CF 出口）正常，403 只发生在本机 dev 出口**（连续抓 fixture 被 WAF 盯上）。
教训：dev 与线上出口不同，**dev 的源站故障不能直接推断线上**；先看 KV 快照 / 健康度再下结论。

### 为什么始终不加存储

用户明确说过「我只是需要看漫画，不需要保存漫画」。
`R2 预取 / 抓存分离` 方案已撤回，**不要再提**；图片的 Cache API 不是存储，是减少重复请求。

---

## 六点五、多设备同步（2026-11-26 加）

**需求**：电脑上看到一半，换手机接着看。

**方案**：Worker + KV，分区键由 `sha256('sync|' + SITE_TOKEN)` 派生 → 用户不用记同步码，
两台设备带同一个 cookie 就落在同一个抽屉里。只存书架元数据 + 阅读进度（几 KB），**不含图片**。

| 环节 | 做法 |
|---|---|
| 拉 | 打开书架时一次，30 分钟内不重复（`mk.syncAt`） |
| 推 | 切后台 / 关页时（`visibilitychange` + `pagehide`，`keepalive: true`），60 秒内不重复 |
| 手动 | 书架 `⋯` → 「立即同步」，显示「上次同步：N 分钟前」 |
| 合并 | 书架按 key 并集（`addedAt` 新的为准）；进度按 `ts` 新的为准 |
| 删除 | **墓碑**（`mk.gone`）——否则「PC 删掉的书」会被手机的旧书架复活 |
| 安全 | 走既有鉴权闸门；服务端只收认识字段、限长限量，单次上限 256KB |

**注意**：换 `SITE_TOKEN` = 换了一个空分区（KV 里旧数据还在，只是读不到）。

## 七、待办与取舍（知道但故意没做）

按性价比排序，都不急。真要做的时候，判断标准写在「为什么没做」里。

| 事项 | 为什么没做 | 什么时候值得做 |
|---|---|---|
| 阅读器真机帧率实测 | 需要真手机，模拟器量不出帧率 | 觉得还有卡顿时 |
| `/unlock` 改成 POST 提交令牌 | 已 302 清掉地址栏，只剩浏览器历史里的痕迹 | 想彻底干净时 |
| `relay.py` token 走 header + 常量时间比较 | 漫士多/异次元下线后已经没有源在用 relay（`relay/relay.py` 还在 VPS 上跑着，Worker 侧调用已删） | 真要重新启用 relay 之前 |
| `index.js` 里的 `parse`（解析调度）仍没拆 | auth / http / imgproxy 已拆（见十四），剩下这块是规则调度，与 `rules.js` 的边界没那么清 | 想给 parse 单独写测试时 |
| `chapNo` / `cleanChapters` 纯函数单测 | 目前靠 fixture 端到端覆盖，够用 | 想接 CI 时 |
| 章节页 fixture 只覆盖 wmanhua（明文拼地址） | 漫画1234 的取图靠异步钩子，离线测不了（要连 reader 站） | 想给钩子做 mock 时 |

---

## 八、改动方法论（这套流程别再简化）

1. **一步一动**：动手前列出「改哪些文件、改什么、怎么验证」，确认后再改。
2. **一步一验证**：`npm run check` 必跑（语法 + 规则三层 + 冒烟），再按改动性质补专项验证。
3. **一步一提交**：提交信息写「为什么」，不是「改了什么」。
4. **一步一回滚**：部署前把回滚命令贴给用户（`git revert --no-edit <hash> && npm run deploy`）。
5. **部署权归用户**：改完只做本地验证，说「部署」才 `wrangler deploy`；部署后贴版本 ID 与体积对比。
6. **改规则要念叨一句**：`RULES` 变了 → `cacheTag()` 跟着变 → 目录/章节缓存全冷一次，部署前提醒。

### 验证手段清单

| 手段 | 命令 / 方法 | 能证明什么 |
|---|---|---|
| 语法 | `npm run check` | 两个文件能解析 |
| 规则 | `npm run rules` | 真实页面快照还能解析出标题/章数/加密参数 |
| 四门 | 本机 dev + 带 `?t=` 的 curl：搜索 → 目录 → 章节 → 图片 | 端到端链路通 |
| 缓存 | 响应头 `x-cache: MISS/HIT` + 耗时 | 缓存真的命中、真的失效 |
| 前端逻辑 | 从 `page.html` 里抽出函数，在 Node 里和旧实现做等价对比 | 页码、章号这类纯计算没错 |
| 线上 | 401 页 + CSP 头 + `/api/ping` + KV 快照 | 线上是哪个版本、跑没跑起来 |
| 认证 | `wrangler whoami`（必要时加 `XDG_CONFIG_HOME`） | 能不能部署 |
---

## 九、前端拆模块（2026-12-07）

### 为什么

`src/page.html` 一度 3164 行，HTML、CSS、2770 行 JS 全挤在一个文件里；改阅读器要
通读整页才能在脑子里确认没碰坏书架，而且 JS 全包在一个 IIFE 里，漏一个函数引用
只能等浏览器点开才 `ReferenceError`。这次只做结构，**不改任何行为、不加功能**。

### 现在长什么样

- **源码**：`src/web/*.js`（23 个 ES 模块）+ `src/web/index.template.html`（HTML + CSS + 一个
  `/*__APP_JS__*/` 占位）。
- **产物**：`src/page.html`。Worker 仍然 `import PAGE from './page.html'`，靠 wrangler 的
  `[[rules]] type = "Text"` 打进去 —— 它不认识「构建」这一步，所以**产物必须提交**。
- **构建**：`tools/build-page.mjs` 用 esbuild 把 `main.js` 打成单段 IIFE 内联回模板。
  不拆成多个 `<script type=module>`：CSP 允许内联脚本、页面本来就是 no-store 整体下发，
  单段 IIFE 最省事，也和 SW 缓存页面壳的既有行为一致。

```
npm ci          # 新增 devDependencies：esbuild / typescript
npm run build   # 改完 src/web/ 必须跑；产物有变动才会写盘
npm run dev     # = build + wrangler dev --local
npm run deploy  # = build + check + test + wrangler deploy
```

`npm run check` 会重新调用 `buildPage()` 和磁盘上的 `src/page.html` 逐字比对，
**改了源码忘构建会直接 FAIL**。

### 模块地图（依赖方向自上而下，箭头表示 import）

| 模块 | 职责 |
|---|---|
| `text.js` | 纯函数：`esc` / `imgUrl` / `firstChar` / `coverInner` / 话号解析 / `itemKey` / `shelfTitle` / `bookKey`。零依赖 |
| `runtime.js` | 唯一的跨模块可变状态 `runtime.cleanup`（阅读器挂清理函数、路由取用） |
| `store.js` | `LS` 键表、localStorage 读写、`shelfMemo` 快照、IndexedDB 图片尺寸、图片错误兜底、章节排序 |
| `env.js` | `APP` 节点、源清单（import 自 `src/sources.js`，全站唯一一份）、`APP_EPOCH = '__PSIG__'` + 缓存作废、toast、筛选状态 |
| `api.js` | `api` / `apiPost` / `getComic`、目录内存缓存、错误码翻译、`/api/sources` 健康度提示 |
| `shelf.js` | 书架去重合并、收藏/取消、墓碑、老键迁移 |
| `history.js` | 已读记录裁剪、标记已读 |
| `sync.js` | 多设备同步（合并、推/拉、keepalive） |
| `updates.js` | 角标、更新检查、话号差值 |
| `share.js` | Canvas 书架分享图 |
| `backup.js` | 导出 / 导入 JSON、备份弹层 |
| `nav.js` | 页头、底部 Tab、导航绑定 |
| `addr.js` | 粘地址认源：按源清单里的 `urlMatch` 逐个试，纯函数、可单测（`test/addr.test.mjs`） |
| `srchist.js` | 源账本 → 「按源、按天」的摘要：哪些结果算失败、`ok` 怎么计数。零依赖、可单测（`test/srchist.test.mjs`） |
| `views.js` | 书架页、搜索页、更新榜（地址识别已挪去 `addr.js`） |
| `srchealth.js` | 源健康面板：页头入口与 `?src=1` 都开它；只有点了才读 `/api/sources?history=7`，不进常规渲染 |
| `comic.js` | 目录页、章节格子、换源 |
| `imgline.js` | 图片线路（站内代理 / 直连图床）开关、`upstreamOf` / `canonical` / `imgSrc`、`?direct=` 一次性参数 |
| `reader.js` | 取章节、预取、阅读器（949 行，最大的一块） |
| `router.js` / `main.js` | 路由分发 / 启动（同步、迁移、SW 注册） |

模块之间有环（如 `views ↔ backup ↔ sync`、`views ↔ comic`、`views ↔ nav`），
ESM 的 live binding 能处理，因为**所有跨模块调用都发生在函数体内**，模块顶层只有
声明和简单常量，不会在求值时用到还没初始化的绑定。esbuild 会把它们一起塞进同一个
IIFE，环也就消失了。

### 三个必须守住的不变量（构建脚本自己断言）

1. `__PSIG__` 在生成物里**恰好一次**，且 `APP_EPOCH` 仍直接等于该占位符字符串 ——
   服务端靠 `PAGE.split('__PSIG__').join(PARSER_SIG)` 注入解析指纹。
2. 只有一个无属性的 `<script>` —— `tools/check.mjs` 抽出来跑 `node --check`。
3. 打包结果是 IIFE，不依赖浏览器原生 ESM。

esbuild 会把顶层 `const` 变 `var`、单引号变双引号，`test/chapters.test.mjs` 里那条
断言因此改成按语义匹配（`(const|let|var) APP_EPOCH = ['"]__PSIG__['"]`），不是放宽要求。

### 静态检查

- `jsconfig.json`：`checkJs: false`，只有 `text.js` 顶部写了 `// @ts-check`（带完整 JSDoc）。
  `npm run types` 零报错。其余模块是 DOM 密集代码，全量 checkJs 会产生 500+ 条
  「隐式 any / DOM 属性」噪音，没有收益。
- `tools/check-names.mjs`：单独用 `checkJs: true` 跑一遍 tsc，**只挑 TS2304
  （Cannot find name）**，其它错误忽略。这是「拆完漏 import」最有效的自动兜底，
  已用故意漏写的探针验证过会 exit 1。
- `test/build.test.mjs`：锁住构建可复现 + 产物与源码一致 + 占位符唯一。
- 端到端：本机 dev + 无头 Chrome CDP，实测书架 / 搜索 / 更新榜 / 目录 / 阅读页
  五个路由，以及阅读设置、章节表、收藏、换源、备份、分享图弹层，**运行时异常 0**。

### 踩坑

- esbuild 打包 ESM→IIFE 时把顶层 `const` 降级成 `var`，字符串引号也会统一；
  任何「按源码文本」匹配的测试都要改成语义匹配。
- `let dimsMap` 这种会被重新赋值的导出，在源码里是 live binding，esbuild 合并到同一
  作用域后仍然正确；但 `cleanup` 这种「A 模块赋值、B 模块读取」的裸 `let` 不适合
  直接导出，改成 `runtime.cleanup` 对象属性更直白。
- tree shaking 会丢掉没人 import 的 export（如 `COMIC_MEM_TTL`），不影响内部调用；
  别依赖「导出即保留」。

### 换行符（跨机器坑）

仓库 `core.autocrlf=true`：模板在 Windows 检出是 CRLF，esbuild 输出却是 LF，
直接拼接会产出「混合换行」的 `page.html`，换台机器检出后逐字比对必然误报。
`build-page.mjs` 里统一 `normalize()` 成 LF 再拼接，产物恒为 LF；
`check.mjs` 与 `test/build.test.mjs` 比对前也把磁盘内容归一化，这样
Windows / Linux 检出都能通过。

---

## 十、阅读器：「下一张图还是黑的」（2026-12-08）

用户反馈滚到下一页常常是一块黑，等一会儿才出图。先量再改，量出来的三件事都指向同一处：

### 实测

| 事实 | 数据 |
|---|---|
| 单张图冷取（边缘 MISS，Worker 直连图床） | **1.8–2.4s**，同一话 8 张顺序测，全部落在 1.8~2.4s |
| 同批读到一半时 | 31 个请求中位 91ms、p90 136ms——**长尾只在首次取图**，命中后很快 |
| 单页高度 | 1230–2317px（跟阅读宽度走，跟视口无关；这一话有 690×1950 的页） |
| IO 提前量 | `250%` 是**视口高度**的百分比 = 1570px（627 视口）→ 大页连一页都盖不住 |
| 冷启动加载数 | 7 秒后 126 页里只有 3 张就绪、8 张设了 src |

### 三个原因（都验证过）

1. **提前量按视口算，而页高按宽度算。** 桌面宽窗口 + 大页时，`rootMargin:250%` 实际不到一页；
   滚动速度一快就撞上空白。
2. **`loading="lazy"` 和 IO 互相抵消。** IO 负责「进入提前量就设 src」，但元素仍在视口外时
   Chrome 的 lazy 会把请求压到「快到了再发」，等于把提前量吃掉一半。
3. **未加载的页底色就是页面底色。** 深色模式 `--pagebg:#05070e`，跟「一张黑底的图」长得一模一样，
   没有任何提示——读者只能干等，分不清是在载入还是坏了。

### 改法（全在前端，`src/web/reader.js` + 模板）

- `AHEAD` 改成**按页数**给：2g 3 页、3g 5 页、4g 7 页。再往前就接近「整章排队」的限流区。
  预取图 `fetchPriority='low'`，当前屏那张由 IO 设 `high`。
- IO 回调里**先把 `loading` 改成 `eager` 再设 src**，并 `fetchPriority='high'`。
- 未加载页 `.pwrap:not(.on)` 底色混 14% 亮色（`color-mix`，不支持的浏览器退回原色）；
  图片 `load` 时加 `.on` 归位。
- 底部「载入中 n/N」胶囊（`#rload`）：只在当前页（或视口跨页时的下一页）没就绪时显示；
  `.err` 页有自己的「点一下重试」，不叠加。

### 验证

本地 mock 服务把 `/img` 延迟 1800ms 模拟冷取，A/B 跑 HEAD 里的旧产物与新构建：

| 场景 | 旧 | 新 |
|---|---|---|
| 进入阅读器 7s 后就绪页数 | 3 / 12 | 3（但已预取 8 张，落点之外也齐了） |
| 直接跳到第 6 页 → 视口内全部可看 | **1853ms** | **107ms** |
| 首屏请求数 | 7 | 11（3 eager + 7 预取，重叠 2 张） |

注意：**不要再用「视口百分比」估提前量**。页高 = 阅读宽度 × 比例，跟视口高度没有关系；
一切「提前几屏」的判断都要换算成像素或页数再比。

---

## 十一、阅读器诊断面板：让页面自己说清楚（2026-12-08）

读者的反馈只有一句「这页是黑的」。而前端能拿到的信息几乎为零：`<img>` 报 error 时连
HTTP 状态码都不给，图片是还在下载、被图床拒了、还是 Worker 那边 15 秒超时，全靠猜。

### 加了什么

**1. 前端面板**（`src/web/debug.js`，打开方式 `?dbg=1` 或 `Ctrl+Shift+D`）

- 每页一行：状态（未排队 / 请求中 + 已等几秒 / 失败 / 失败重试中 / 就绪）+ 说明
- 说明里的数据来自两处：
  - **Resource Timing**（浏览器自己记的）：下载耗时、传输字节、是否命中本地缓存、HTTP 状态
  - **事件流**：谁在什么时刻被设了 src（首屏 / 进入视口前 / 预取 / 手动重试）
- 「探测上游」按钮：问 Worker 上游现在什么情况，**只发 HEAD，不重新下图**
- 「复制诊断」：一段 JSON（含当前页、网络类型、每页状态、视口尺寸、事件流），
  直接贴进对话就能定位，不用来回问「你等了多久」「多少页」

**2. 服务端探测端点** `/api/imgprobe?u=`

- 先看边缘缓存：命中就直接告诉前端「命中」——命中还黑，那是前端的事，跟图床无关
- 没命中就 HEAD 上游（部分图床不认 HEAD 时退化成 `Range: bytes=0-0`），返回
  status / content-type / 耗时 / 最终地址 / 是否防盗链占位图
- 8 秒超时，比图片代理的 15 秒短，探测本身不会把人卡住

**3. 底部「载入中」胶囊带秒数**

`载入中 70/100 · 6.4s`。1.2 秒内不显示秒数（避免每个瞬间都在跳字），之后每 500ms 刷新。
读者自己能分辨「刚滚到」和「卡了 8 秒」。

**4. CSP 放行 Cloudflare Web Analytics**

边缘会自动注入 `static.cloudflareinsights.com` 的 beacon，原来 CSP 是 `script-src 'self'`，
每次都在控制台留一条红色报错。读者看到只会以为站坏了——纯噪音，放行 `script-src` 与
`connect-src` 两处即可。

### 为什么状态要分「失败重试中」

第一版只有「请求中 / 失败」两种。实测发现 404 之后还有 1.2 秒的自动重试窗口，这段时间
面板显示「请求中」，但 Resource Timing 里已经是 `HTTP 404`——自相矛盾，等于新的猜。
现在单列一种：`失败，重试中 · 取图失败（HTTP 404）· 1.2 秒后自动重试一次`。

### 验证方式（可复用）

本地 mock 服务：`/img` 对某一页返回 404、其余延迟 2.5s，无头 Chrome 打开
`/?dbg=1#/r/...`，跳页后读面板文字。确认三件事：

- 慢页显示「请求中 1.7s · 还在下载」
- 404 页显示「失败，重试中 · 取图失败（HTTP 404）」
- 「探测上游」返回 `上游 404 html · 42ms · 边缘未缓存`

**踩的坑**：面板的 `render()` 会在 `preloadAhead(1)` 之后被调用，而 `pageWraps` 是后面
才声明的 `const`——`?dbg=1` 自动打开时正好撞进 TDZ，整个阅读器报
`Cannot access 'pageWraps' before initialization`。**诊断工具把主流程搞崩，比不装还糟**。
现在两处都改了：`dbg.open()` 挪到 `pageWraps` 之后，且 `render()` 自身兜 try/catch。

---

## 十二、慢在「传输」而不是排队：把并发收回来（2026-12-08）

用户贴回第二份诊断快照，这次带上了 `queue / ttfb / transfer / proto` 的拆分。结论和
上一轮的猜测**相反**：不是 HTTP/1.1、不是连接池排队，是**带宽**。

### 快照读出来的三件事

| 观测 | 数据 |
|---|---|
| 协议 | `proto` 全部 **h2**（上一轮怀疑的「h1 只有 6 并发」不成立） |
| 排队 | `queue` 全部 **1–8ms** |
| 传输 | 未命中缓存的几张：收 50–150KB 用了 **6.7s / 9.9s / 11.5s / 20.5s / 35.2s** |
| 对照 | 同一话里命中浏览器缓存的 15 张：**2–9ms** |

按 `bytes / (ttfb + transfer)` 反推有效吞吐：**2–15 KB/s**，个别 200 KB/s。
而图床直连 0.28s 就吐 75KB、站内代理冷取 2.3s、10 张并发冷取总墙钟 2.05s——
**源站和 CF 出口都没问题，瓶颈在「CF → 用户」这一跳**，且抖动极大。

### 为什么「滚到哪都在等」

带宽固定时 h2 把带宽均分给所有流。原来同时在飞的是：首屏 3 张 + IO 提前 2.5 屏
（上下各 2.5 屏 ≈ 5–7 张）+ 预取 7 张 = **14 个流**，正在看的那张只分到 1/14。

本地把带宽钉死在 120KB/s 复现（无头 Chrome 1707×791，CDP `Network.emulateNetworkConditions`）：

```
跳页 → 视口内全部可看   9071ms     同时 withSrc 14
```

跟你看到的 6–9 秒一致。

### 改法（`src/web/reader.js`）

1. **预取闸门**：同时在飞最多 **1 张**（原来 7 张）。算过账：带宽 B、页大小 S、
   翻页速度 v 时，预取一页要 N·S/B，追上滚动需 `N ≤ B/(S·v)`；实测 B≈120KB/s、
   S≈70KB、v≈0.8 页/s → N 最多 2，还得扣掉视口那张，所以只留 1 张。
2. **给视口让路**：视口里还有没就绪的图（且不是 `.err` 页）时，预取一张都不发，
   让正在看的那张独占带宽；它 `load` 后立刻续上。
3. **IO 提前量收紧**：`250%`（上下各 2.5 屏）→ `130%`（慢网 200%）。IO 退回只做
   「跳转兜底 + 即将进视口的一两页」，更远的那几页交给闸门。
4. `viewportBusy` 从当前页前后各两页开始看，不从第 1 页遍历（读到第 100 页时那是
   100 次 `getBoundingClientRect`，反复强制布局）。
5. `preloadAhead(1)` 移到 `pageWraps` 声明之后（闸门要靠它量视口）。

### 实测（无头 Chrome、钉死带宽、先停 3s 再以 1.55s/页 匀速滚动 50 步）

| 带宽 | 旧版黑屏率 | 新版黑屏率 | 旧版单张 | 新版单张 |
|---|---|---|---|---|
| 60 KB/s | 62% | **26%** | 6.9s | **1.3s** |
| 120 KB/s | 4% | **0%** | 3.6s | **0.73s** |
| 200 KB/s | 0% | 0% | 2.2s | **0.50s** |

单张耗时降到原来的 **1/4 ~ 1/5**。60KB/s 那档还黑 26%：70KB ÷ 60KB/s = 1.17s，
而滚动 1.55s/页，只是勉强跟上——这是带宽的物理下限，再优化只能减字节。

**测试脚本**：`.tmp/bw-ab.mjs <page.html> <KB/s> <标签> [scroll|jump]`，
自己起 mock、起 Chrome、设限速、按模式量；两种模式必须分开跑（先跳页会把图都加载完，
再测滚动就是假数据）。

### 顺带查到的：图床不校验 Referer

四种情况全部 200 / 75410B：源站 Referer、本站 Referer、无 Referer、随便一个域名。
也就是说**浏览器可以直连图床取图**，不必经过 Worker。理论上能把图片整段绕过
「CF → 用户」这一跳，但代价是：失去边缘缓存、直接打到源站（更容易被限流）、
以及无法预知用户到图床的链路是快是慢。留作可选实验，不默认开。

## 十三、「图片直连」实验开关（2026-12-08）

上一节那个「留作可选实验」做成了开关，**默认仍是代理**，数据出来之前不改默认值。

### 怎么用

| 入口 | 说明 |
|---|---|
| 阅读器 → 右上角设置 → **图片线路** | 站内代理 / 直连图床，就地生效，不用重新进章节 |
| 地址栏 `?direct=1` / `?direct=0` | 一次性切换，读进 localStorage 后**立刻从 URL 摘掉**（免得链接分享出去把别人也切走） |
| localStorage `mk.imgline` | `'proxy'` / `'direct'`，手动清掉等于回到代理 |
| 诊断面板标题栏 | 显示当前是「代理」还是「直连」，导出的 JSON 里也有 `line` 字段——A/B 时两份快照最容易混的就是这个 |

### 实现上的四个决定

1. **地址换算放在一个地方**（`src/web/imgline.js`）：`upstreamOf`（`/img?u=` → 原图，本来就是原图就原样返回）、`canonical`（尺寸表用的稳定键）、`imgSrc`（按线路给真地址）。诊断面板的「探测上游」和切换线路共用同一套解析，不各写一份。
2. **两张地址同时留在 DOM 上**：`data-dsrc`（当前线路的真实地址，IO 到点发这个）、`data-psrc`（服务端给的代理地址，一直留着）。直连 `error` 时先把 `src` 换成 `psrc` 再试一次，**只降级这一张、线路不变**——一次网络抖动不该让整章永久切回代理。
3. **尺寸表按原图地址存**：换线路后 key 不变，之前记下的宽高还能用，页面不会因为「比例未知」再跳一次。读取时两个键都试，老数据也不浪费。
4. **切换就地生效**：不整页重载（会丢滚动位置和已解好的图）。已显示出来的保持原样（重下等于白花流量），正在下 / 失败 / 还没开始的换新地址；预取队列 `fetched.clear()` 重排，靠 `pumpPrefetch` 里「已就绪就跳过」避免空拉。

### CSP 是必须一起改的（否则实验看起来像「图床挂了」）

`img-src` 原来只有 `'self' data: blob:`，直连的图会被**静默拦成空白**。现在从
`SOURCES.imgHosts` 生成白名单，裸域和 `*.子域` 各写一条（CSP 的通配符不覆盖裸域本身）：

```
img-src 'self' data: blob: https://wmh1234.wszwhg.net https://*.wmh1234.wszwhg.net https://wmanhua.com https://*.wmanhua.com
```

不手写第二份是因为漏同步等于直连静默失效，而且只在浏览器里看得出来。

**混合内容**确认过：wmh1234 的图规则硬编码 `https://`，W漫画的 `imgBaseUrl` 来自源站、
实测是 `https://image4.wmanhua.com/…`。两个图床都是 HTTPS，https 页面上不会被拦。

### 验证（`.tmp/direct-line.mjs`，14 项全 PASS）

自起 mock：页面 + `/img`、另一个端口当图床（第 2 页故意 404）、CSP 用真实那串 + mock origin。
无头 Chrome 跑四段：

```
PASS 默认线路是代理 · 地址栏 ?direct 已被摘掉 · 正文图全部走 /img · 首屏三张已就绪
PASS 开关切到直连 · 正文图直接指向图床 · 直连的图真的显示出来了 · CSP 没有拦图片
PASS 图床 404 的那页自动回落到代理 · 回落之后显示成功（fb=1）
PASS 设置面板里有「图片线路」· 切回后 localStorage=proxy · 未取的页已换回 /img · 已显示的保持不动
```

另外用 `wrangler dev --local` 抓真实响应头，确认上线后的 `img-src` 就是上面那串。

### 什么时候扶正

只看一条：**同一台设备、同一章节、钉死带宽下，直连的「视口就绪」是否稳定快过代理**。
代理命中边缘缓存时是 2–9ms，直连不可能更快；直连的优势全在**冷图**（代理要回源收下整张再回传）。
所以判据是「冷图批量翻页」这一档，不是「重复打开同一话」。在那之前默认值不动。

---

## 十四、后端拆模块：auth / http / imgproxy（2026-12-08）

### 为什么这次拆了

`index.js` 到 1962 行时，「待办」里那条还写着「1800 行仍可控」。真正压过阈值的是**测试空白**：
108 项单测全在纯函数上，而最不可能一次改对、也最想盯住的两块——会话签名、图片代理白名单——
一行测试都没有，只能靠线上 403/429 和「图全挂」来发现问题。拆开是为了能单测，不是为了行数好看。

### 拆完的样子

| 模块 | 行数 | 职责 |
|---|---|---|
| `http.js` | 160 | `SEC_HEADERS` / `PAGE_CSP` / `fetchT`（超时） / `mapLimit` / `json` / `html` |
| `auth.js` | 135 | HMAC 会话签名、老 `mk=` 换发、`?t=` 首次解锁、失败限流 |
| `imgproxy.js` | 230 | 主机白名单、Referer 逐源策略、类型判断（拒 SVG）、防盗链占位识别、边缘缓存 |

`index.js` 1962 → 1560 行。`CACHE_FORMAT` 搬到了 `cache.js`：图片缓存键也要用它，
放 index.js 会和 imgproxy 形成环。

### 新增单测（108 → 136）

- `test/auth.test.mjs`（17）：篡改签名、过期、换 `SITE_TOKEN` 即失效、老 `mk=` 换发、
  错误令牌、`?t=` 路径、限流到上限后 429、没有 `cf-connecting-ip` 不计数
- `test/imgproxy.test.mjs`（11）：`wmanhua.com.evil.com` / `evilwmanhua.com` 不放行、
  大写主机、`ALLOWED_IMG_HOSTS` 额外主机、Referer 逐源、`image/svg+xml` 拒收、
  `/link/link.webp` 识别、`imgPath` 编码

### 搬代码本身踩到的坑

`node --check` 与 `npm run check` 全过，但搜索接口已经坏了：`SEARCH_TIMEOUT` 跟着那一块被删，
`/api/search` 每个源都回 `search_failed`，13 条结果变 0 条。`check` 的「源站解析规则」只验正则，
不跑接口。**「只搬不改」也必须过一遍四门**（搜索 → 目录 → 章节 → 图片），
check 通过不等于没搬坏。这条比拆分本身更值得记住。

### 顺带修掉：未知路径被谎报成「源写错了」

`pickSource` 原本在没带 `src` 时返回 `SOURCES[DEFAULT_SRC]`。但 `DEFAULT_SRC = 'unknown'`
是同步文档用的占位符，**从来不在 `SOURCES` 里**，所以这个「兜底」拿到的是 `undefined`：
「没写 src」和「src 写错」在下一行 `if (!src)` 处合流，都返回 `400 bad_src`。
结果是任意未知路径（`/nope`、`/foo/bar`）都会回「没有这个源，可用：wmh1234 / wmanhua」——
打错一个地址却被告知源名错了，指向完全错误的方向。

改成三路分开：

| 情况 | 现在 |
|---|---|
| 带了 `src` 但不认识 | `400 bad_src`（不变，别静默退回默认源） |
| `/api/comic`、`/api/chapter` 没带 `src` | `400 missing_src`（提示可用源清单） |
| 其它路径 | `404 not_found` + 路由清单 |

`pickSource` 现在明确返回 `null` 表示「没指定」，不再借道 `DEFAULT_SRC`——那个常量只服务
`sync.js` 的旧条目清洗和 `getRule` 的规则兜底，不该出现在路由判定里。

---

## 十五、无障碍：弹层当对话框（2026-12-08）

### 起点

全站只有 8 处 `aria-label`、0 个 `role`。章节抽屉、阅读设置、换源、备份、分享图这五个弹层
都是「点遮罩或按钮才关得掉」的 div：Tab 会跑到遮罩后面的书架上，Esc 什么都不做，
关掉之后焦点掉回 `<body>`，纯键盘用户点进弹层就回不到原处。

### 新增 `src/web/a11y.js`

| 导出 | 做什么 |
|---|---|
| `openDialog(mask, { label, initial, onClose })` | 给 `.mask` 补 `role=dialog` / `aria-modal` / `aria-label`（不给就用里面的 `h3`），`tabindex=-1` 让它可聚焦；打开时把 `#app` 设 `aria-hidden`；返回 `close()`，关掉后把焦点还给打开它的按钮 |
| `setPressed(buttons, active)` | 分段按钮的 `.on` 和 `aria-pressed` 一起改 |

Tab 和 Esc 挂在 **document** 上而不是弹层上：分享图生成完会把 `.sheet` 整块 innerHTML 换掉，
绑在节点上的监听会随节点一起消失。Tab 到首尾时绕回，焦点被挤到弹层外时拉回。
Esc 不抢输入法的 `isComposing`。

### 撞出来的真 bug：Esc 会顺手退出整章

阅读器本来就有一条全局快捷键「Esc 退回目录页」（`reader.js`）。接上对话框后，在阅读设置里按
Esc 会**同时**关弹层和退出整章。两处都修：

1. `a11y.onKey` 处理完 Esc 后 `stopPropagation()` —— 这个按键已经被弹层用掉了；
2. `reader.js` 的 `onKey` 开头加 `if (document.querySelector('.mask')) return;` ——
   顺手把「弹层里按方向键会翻章」也一起挡了（读者在设置里调宽度，底下的章节被换掉）。

第 2 条看着冗余，但它是语义上的正确位置：有弹层时方向键和 Esc 都该归弹层。

### 其余的顺带

- 五个弹层全部换成 `openDialog`（换源 / 章节抽屉 / 阅读设置 / 备份 / 分享图），
  章节抽屉打开时直接聚焦「当前在看的那一话」——它已经滚到视口中央，读屏从这个位置念。
- `#toast` 补 `role=status aria-live=polite aria-atomic`：收藏成功、换源失败这些反馈
  以前只对眼睛有效。
- 筛选条与排序条补 `role=group` + `aria-label` + `aria-pressed`（`.seg` 的选中态是纯 class）。
- 顶栏 `<nav aria-label="站点">`、底栏 `div.tabbar` → `nav.tabbar`、当前页 `aria-current="page"`、
  两个搜索框补 `aria-label`（原来只有 placeholder）。
- 底栏焦点环 `outline-offset:-4px` + 圆角：四格等分，默认外扩 2px 会压到相邻格上。

### 验证

无头 Chrome 键盘走查（`.tmp/a11y*.mjs`，脚本不进仓库）：

```
换源弹层 role=dialog/aria-modal/true，打开时焦点在弹层上（读屏先念标题）
Tab 首尾双向绕回、点遮罩关闭、Esc 关闭后焦点回到「换个源」按钮
章节抽屉打开即聚焦 .ch.cur；Esc 后焦点回到「章节」按钮
阅读设置三组 aria-pressed 与 .on 完全一致；点「宽」后同步
弹层里按 → 不翻章；Esc 关弹层后 hash 不变；再按一次 Esc 才退回目录
鼠标点击打开时不出现焦点环（:focus-visible 只在键盘交互时匹配）
```

四门（搜索 13 条 / 目录 405 项 / 章节 209 图 / 图片 200 webp）与页面冒烟、控制台无报错。

**踩的坑**：走查脚本一开始直接打开 `/#/c/...` 而没先走 `?t=devtoken`，拿到的是解锁页，
于是「弹层打不开、焦点在一个没有 id 的输入框上」看起来像严重 bug，其实是测试没解锁。

---

## 十六、源做成可插拔（2026-12-09）

### 起点

想加第三个源，实际要动四个文件：`sources.js` 加元数据、`rules.js` 写规则、
`index.js` 里还有一句 `src.kind === 'wmanhua' ? parseWmanhuaComic(...) : parseComic(...)`、
`src/web/views.js` 的 `parseTarget` 又手写了一串按域名判断源的正则。
前两处是数据、后两处是代码——等于「加一个同类源就得回来改业务逻辑」，也就是没插拔。

### 改了四处

| 文件 | 改动 |
|---|---|
| `src/sources.js` | 新增 `urlMatch`（粘地址认源的正则，第 1 组是作品 id）。加源不再需要动前端代码 |
| `src/web/addr.js`（新） | `parseTarget` 从 `views.js` 挪出来，改成按源清单逐个试 `urlMatch`。纯函数、零 DOM 依赖，所以能单测 |
| `src/index.js` | 删掉 `kind === 'wmanhua'` 分支；`parseWmanhuaComic` 泛化成 `parseComicViaApi(src, rule, text, id)`，由 `rule.paths.chaptersApi` + `rule.comic.parseApi` 驱动。`parseComic` 只做一次判断：有钩子走接口，没有走页面正则 |
| `tools/check-sources.mjs` | 多两条断言：缺 `urlMatch` 直接 FAIL；`chaptersApi` 和 `parseApi` 必须成对出现（只写一半运行时会 `TypeError`） |

`test/addr.test.mjs` 6 条，其中最后一条是这次的核心保证：

```js
for (const [key, src] of Object.entries(SOURCES)) {
  const url = src.origin + rule.paths.comic('12345');
  assert.deepEqual(parseTarget(url), { src: key, id: '12345' });
}
```

**新源如果 `urlMatch` 写错，这条会直接红**，不用等用户粘地址才发现。

### 现在加一个源要做的三件事

1. `src/sources.js` 加一条：`key` / `label` / `kind` / `origin` / `referer` / `imgHosts` /
   `urlMatch` / `readable` / `searchable`。
2. `src/rules.js` 加一套：`paths`（comic / chapter / search / recent）+
   `comic`（title / author / cover / chapters / pageOrder / latest）+ `chapter.images`。
3. 只有两种情况要额外写代码：
   - **目录要二次接口**（详情页只嵌一截）→ 加 `paths.chaptersApi` + `comic.parseApi`，不用改 `index.js`
   - **话号带季/卷**（第二季又从第 1 话数）→ `chapters.js` 加一个 numberer

验的顺序：`npm run probe <站点地址>`（准入体检，六条判据）→ `npm run capture -- <key>`
（抓快照 + 算基线）→ `npm run rules`（回归）→ `npm run check` → `npm test`。

### 验证

构建 + `npm run check`（规则快照 13 项）+ `npm test` **142/142** + `npm run types` 全过；
本地起 dev 实跑两条目录路径，行为与重构前一致：

```
wmh1234 50947 → 边境伯家的十阶恶少  36 话（页面正则）
wmanhua 5971  → 海贼王              405 话 / raw 444（二次接口）
章节 1057671  → 16 张图；搜索「海贼王」→ 13 条 / 过滤 7 / 2 组
```

---

## 十七、图床签名会过期：必须在出口治，不能一次性迁移（2026-12-12）

**现象**：整站黑图。图片请求全 410，但同一张图把查询串里的签名去掉就 200。

**原因**：漫画1234 的图链带签名 `?st=…&e=<unix秒>`，`e` 是「当天 0 点 UTC」（北京时间 08:00
失效），新解析出来给的是「两天后 0 点」。签名最长活两天，而清单活得更久：KV 存 30 天、
边缘 30 分钟、前端还有会话缓存和预取。**签名必然在某个环节过期**，这不是偶发。

**为什么不能「迁移一次就完」**：`chstore.js` 当初的判断是「章节清单不会随时间变化，命中即用」
—— 这句话对文件名成立，对签名不成立。KV 里的旧清单会一直带着过期签名，所以出口 heal 是
**常驻逻辑**，不是一次性修复。

**改法（唯一一处实现：`src/imgsig.js`）**

- `healSig()`：签名还有效就**原样用**，过期才剥。不是「一律剥」——万一哪天图床改回强制校验
  签名，一律剥会让整条链路同时挂掉。
- 三个出口都要过：`chapterPayload` 出站、`proxyImage` / `probeImage` 进网络前、前端直连的
  `imgSrc`。
- `canonical()`（图片尺寸表的键）也必须剥：签名每天换一次，留着当键等于每天把尺寸表作废一次。
- 阅读器重试：直连已经失败过（`img.dataset.fb` 置位）时优先走**代理**，别回同一条坏链路。

判定和剥离只允许在 `imgsig.js` 里写一次。别处再写一遍时间比较，迟早两边口径不一致。

## 十八、源账本：只记「真跟源站交换过」的失败（2026-12-13）

**为什么要**：`/api/sources` 的健康度是 Cache API 的 5 分钟滚动窗口，出事那一刻过去就查不到。
「某个源上周三是偶发还是连续失败」这类问题，必须有按天的历史才答得出来。

**口径（最容易写错的一段）**

- 只记 `x-cache` 为 `MISS` / `KV-STALE` 的请求 —— 只有这两种是真回源。
- `HIT` / `STALE`（边缘命中、SWR 先给旧的）、`KV`（清单命中）都**不记**。否则「缓存很好」
  会被记成「源站很好」。
- 死链、`internal`、参数错、同步不可用一律不记（`IGNORABLE`）：那是我们自己的问题。
- `fallback` 单独记：回源失败，但用 KV 旧清单顶上了。

**埋点位置**：把路由函数改名 `dispatch`，外包一层 `fetch`，从响应里读 `x-cache` 和 body 的
`src/error`。**别在十几处处理分支里各记一次** —— 分支只能表达「我方以为发生了什么」，外层
读到的才是响应里的事实。以后重构**别把 `export default` 的 fetch 换回直接路由**，否则账本
静默失效：不报错，只是永远没数据。

**读**：`/api/sources?history=7`（1–30 天）。不带 `history` 不返回，否则首页每次多读几十个
KV 键。形状 `{日期:{src:{op:{state:{n,last}}}}}`，按**北京时间**分桶，保留 60 天。
前端入口：书架页那个「源健康 · 最近 7 天」，或地址带 `?src=1`（`srchealth.js`；
只有点了才请求，不进常规渲染路径）。

**局限**：写入是 read-modify-write，KV 没有原子自增，高频时会丢计数。只用来判趋势；要精确
计数得换 Durable Object，单用户场景不值得。

## 十九、判定一个源能不能接：区分「我不认识」和「它没有」（2026-12-13）

**两个探测入口，别混**

- `/api/srcprobe?u=…` —— 从 Cloudflare 边缘实地打，回答「我们的出口能不能过」。
- `npm run probe -- <站点>` —— 从本机打，回答「这个站本身长什么样」。

本机能连不代表边缘能连。12-06 漫士多 / 异次元是**两边都连不上**才算死的。

**判错过两次的结论**

1. **「目录由 JS 渲染」多数是正则覆盖率不足，不是事实。** 狗漫画的章节在
   `<select><option value="https://…/p/PSRPw3Hi">第1201話</option>` 里，页面里有 2397 条
   `/p/` 链接，全在 HTML 里；旧探测器只认 `<li data-chapter>` 和 `/chapter/`，于是报「可能
   由 JS 渲染」。现在 `chaptersVerdict` 分三档：`ok` / `unrecognized-structure`（我不认识这个
   结构）/ `no-chapter-content`（确实没有）。认不出时还要摘「话号附近的地址」给人看 ——
   **按值的形状猜，不要按属性名猜**（href / value / data-nav / data-src 都可能）。
2. **别拿 logo 去试 Referer。** 章节页第一张常常是 `logo-32x32.png`，四种请求头都 200，于是
   误判「不校验 Referer」，接进去才发现正片 403。现在 `imagesOf` 把 logo / icon / avatar /
   placeholder / download / bg 这类排到最后，并返回 `junkSkipped` 的数量。

**实测（狗漫画）**：`ua+referer` 200 / 474170 · `ua-only` 403 · `referer-only` 200 ·
`bare` 403 —— 结论「要 Referer，不校验 UA」。这种四格对照比一句「能打开」有用得多。

**怎么用这个结论**：`verdict` 说「不建议接」之前，先看它是 `no-chapter-content` 还是
`unrecognized-structure`。前者是站方内容策略（最新话锁 App，换 IP、上扩展都救不了），
后者只是我们还没写对规则 —— 后者是可以修的，而且修完就是真的多一个源。

---

## 二十、把 dispatch 拆成 routes/*.js（2026-12-13）

### 起点

12-07 判断「不为拆而拆」时，`dispatch` 还只有几十行。到 12-13 它变成了 **745 行、20 个端点**，
`index.js` 全文件 1675 行、一半在同一个函数里。改 `/api/chapter` 要在 if 链里上下翻三百行，
改 `/img` 要确认自己没踩到下面 `pickSource` 的校验——这已经不是「下次顺手」的程度了。

### 拆完的样子

| 文件 | 行数 | 职责 |
|---|---|---|
| `src/index.js` | 161 | 鉴权关卡、路由顺序、记账外壳、Cron |
| `src/app.js` | 806 | 共享逻辑：源解析、回源与故障分类、健康度、缓存键、章节清单、聚合抓取 |
| `src/routes/static.js` | 81 | manifest / 图标 / robots / SW / 已下线解码器 |
| `src/routes/pages.js` | 115 | `/unlock`、`/`、`/api/ping`（都在鉴权关卡之前） |
| `src/routes/ops.js` | 88 | `/api/health`、`/api/sources` |
| `src/routes/discover.js` | 212 | `/api/search`、`/api/recent`、`/api/updates` |
| `src/routes/sync.js` | 73 | `/api/sync` |
| `src/routes/media.js` | 28 | `/img`、`/api/imgprobe`、`/api/srcprobe` |
| `src/routes/reading.js` | 292 | src 校验 + `/api/comic`、`/api/chapter` + 未知路径 404 |

依赖方向单向：`index.js → routes/* → app.js → 叶子模块`。`app.js` 不 import 任何 routes，
否则会成环，也会让「共享逻辑」重新长出路由知识。

**加一个端点的三步**（别只做前两步，测试会漏）：在对应域的 `routes/<域>.js` 里写 handler
（不命中 return null）→ 在 `index.js` 的 `handleOps || handleDiscover || …` 链里登记 →
在 `test/routes.test.mjs` 补一条「该命中什么 / 不该命中什么」。

### 四条不变量（写在 index.js 顶部注释里）

1. **记账必须在 fetch 外层**。它读的是「响应里的事实」（`x-cache` + body 的 `error`），
   埋进分支只剩「我方以为发生了什么」，而且分支十几处，漏一处账本就有洞。
2. **`__PSIG__` 占位符全站只有一处**（`routes/pages.js`）。
3. **`cacheTag()` 只有一个实现**（`app.js`），任何路由自己拼缓存键都要带上它。
4. **`x-cache` 只有三种值**：`MISS` 回源 / `KV` 清单命中 / `KV-STALE` 用旧清单顶上。

### 怎么证明是「纯搬家」

改之前先跑一份 **29 项接口快照**（`tools/snapshot-api.mjs`，需本地 dev 在 8801 跑着）：状态码、关键响应头、
响应体哈希，抹掉的只有 `ts` / `age` / `ms` 这类真会变的字段。拆完重跑逐行 diff：
**27 项逐字节一致，只有页面那两行（200 / 304）变了**——原因见下面第一个坑。

### 坑一：`PARSER_SIG` 对「打包形状」敏感，不是对解析逻辑敏感

`chapters.js` 一个字节没改，拆完 `APP_EPOCH` 从 `p1blvy86` 变成 `paqkes0`。
`PARSER_SIG` 是拿 `String(fn)` 拼起来做 fnv1a 的，而 `String(fn)` 得到的是**打包后**的源码文本；
模块图一变，esbuild 对函数体里引用到的绑定名就会变，指纹跟着变。

后果不大但要知道：`APP_EPOCH` 变 → 浏览器里那批目录缓存一次作废；`cacheTag` 变 → 边缘缓存冷一次。
**真正的教训是反过来的**：别把「指纹没变」当作「重构没改逻辑」的证据，也别拿它当验收标准。
两次快照里页面其余部分 diff 为空（除 `APP_EPOCH` 那一段），这才说明干净。

### 坑二：恢复代码时漏了一个文件，dev server 静默跑旧版

对照实验要把旧 `index.js` 换回去，恢复时只搬回了 `app.js` 和 `routes/`，忘了 `src/index.js`。
`wrangler dev` 照常启动、照常 200，快照 diff **全绿**——因为跑的根本是旧代码。
「完全一致」这种结论太漂亮，反而该怀疑：先 `grep handleReading src/index.js` 确认版本，
或者看 `APP_EPOCH` 值，再信 diff。

### 新增单测（193 → 209）

`test/routes.test.mjs`（16）：未知路径 404 带路由清单、`missing_src` 与 `bad_src` 分开报、
`bad_id` 在回源前拦住、`/img` 缺参 400 与白名单外 403、`/api/search` 缺 q、`/api/updates` 坏 list、
`/api/sources` 无记录时全 `unknown`（不臆造故障）、`/api/health` 没 KV 时 `stale:true`、
`/api/sync` 无 `SITE_TOKEN` 500 / 空 KV 200 / 坏 JSON 400 / 超 256KB 413 / 正常合并写入、
以及「每个 handler 不命中必须 return null」。

门禁顺带扩了两处：`check.mjs` 的语法检查从「只查 `index.js`」变成扫 **23 个 worker 模块**
（拆完只查入口等于漏查九成代码，反向验证过：往 `routes/` 放一个坏文件会 FAIL）；
`check-sources.mjs` 从「逐个枚举消费者」改成扫整个 worker 侧，避免以后新增路由绕开「单一真源」检查。
