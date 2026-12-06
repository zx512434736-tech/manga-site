# 架构决策与踩坑清单

> 这份文档替代了散落在会话里的临时笔记。**不含任何密钥**：密钥在 `.dev.vars` / `wrangler secret`。
> 记录「为什么这么做」和「踩过什么坑」，避免下次重新踩一遍。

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
| 漫画鱼 manhuayu | GET `/search?q=` 正常 | 正常（531 话一次给全） | **AES-128-CBC 密文**，见下 | `six.mhpic.net`，**裸请求 403，必须带 Referer** |

W漫画（wmanhua.com）是 2026-12-06 接入的第二源（当天漫士多、异次元下线后，站点只剩它和漫画1234）。三个要点：

1. **目录不在详情页里**。详情页 `<div id="chaptersList">` 只嵌最新 12 话，
   全量调 `POST /comic/<id>`（无 body，返回 `{data:{chapters:[{id,chapterName}]}}`）。
   接口失败时**不降级成那 12 条**——否则用户会以为这本书只有 12 话，比报错更糟。
2. **图片地址是明文拼的**：`var imgBaseUrl = '…/mh/<hash>/' + ('<章节uuid>' || '章节名') + '/'`，
   第 i 张 = `imgBaseUrl + i + '.webp'`，`totalPages` 就是页数。不需要解密、不需要跳转。
   路径里的 `uuid` 是每话一个，所以每话仍要抓一次章节页（1 次请求，和别的源持平）。
3. **目录里混了 15 条通知**（休更公告/加更通知/抽奖活动）。`parseWmanhuaChapters` 只过滤
   **没有话号**的通知类条目，有话号的章节名里带「活动」也不会被误伤（444 → 429 条）。

漫画鱼（m.manhuayu88.com）是 2026-12-07 接入的第三源。它和已下线的「zhuimh 模板」是同一类做法：
图清单不在 HTML 里，页面只有一句 `var params = '<base64>'`，靠 `cms-*.js` 里被 jsjiami 混淆的
`CMS.chapter.decrypt` 解。**但这次没有把 crypto-js 拖进来**——逆向出算法后用 WebCrypto 在 Worker 里解：

1. 密钥固定 16 字节 ASCII（`5V&RoR%Jf@pJPydF`），全站共用，不随作品/章节/域名变；
2. base64 解出来的**前 16 字节是 IV，后面才是密文**（页面那句 `AES.decrypt` 把整段都当密文喂进去，
   第一块解出来是垃圾，靠 IV 对齐才让后面每块都对；我们直接切干净，不复制这个怪癖）；
3. AES-128-CBC + PKCS#7，明文是 JSON，`chapter_images` 里是明文 https 图址。

三个配套结论：
- **话号取地址里的序号**（`/9009/531.html` → 531）。标题是「卷四 18 观山水」「第一条：生祀」这种
  卷内写法，`chapNo` 连「第X条」都不认；地址数字本身就是全局序号，于是加了 `numberer: 'seqNo'`
  （`cleanChapters` 现在把整条 entry 传给 numberer，不只给 name）。
- **目录只认 `<li data-chapter_id>` 里的 `<a>`**。页面顶部「开始阅读」按钮也指向 `/9009/1.html`，
  按 `<a>` 通抓会把它当成第一章（名字还叫「开始阅读」）。
- **图床校验 Referer**：`six.mhpic.net` 裸请求 403、带 `https://m.manhuayu88.com/` 才给图，
  所以 `sources.js` 的 `referer` 不能留空（`/img` 的 `refererFor` 就是按源取的）。
  `mwappimgs.cc` 只出现在少数老作品的封面上，一并放进 `imgHosts`。

回归：`test/rules-manhuayu.test.mjs` 里存了一份真实抓下来的 `params`（`test/fixtures/`），
密钥或密文布局一变就 FAIL——现象是「图片清单是空的」，不锁住很难看出是解密坏了。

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
| `index.js` 拆成 `auth` / `http` / `parse` 多模块 | 1800 行仍可控，拆分会扩大改动面 | 下次大改之前 |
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

- **源码**：`src/web/*.js`（16 个 ES 模块）+ `src/web/index.template.html`（HTML + CSS + 一个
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
| `views.js` | 书架页、搜索页、更新榜、地址识别 |
| `comic.js` | 目录页、章节格子、换源 |
| `reader.js` | 取章节、预取、阅读器（640 行，最大的一块） |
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
