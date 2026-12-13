# 漫栈 · 优化升级整理方案（2026-12-13）

> 依据：当前代码实况 + `npm test` 实测 185 项全绿 + `docs/archive/OPTIMIZATION_PLAN_2026-12-07.md`（12-07）兑现情况复核。
> 本方案**取代** 12-07 那份：那份 13 项里只有 1.1 / 1.2 落地，2.x / 3.x 全部未做；而 12-12 的图床签名事故与 12-13 的 `srclog` / `srcprobe` 又开了两条新线，优先级已经变了。
> 筛选标准仍是三条：**有证据、能量化、能单独回滚**。架构底线不动（图片不落地、无 R2 / D1、单用户、规则驱动）。

---

## 0. 结论先行

这次不是「再排一遍功能」，是**先把仓库和文档的账对上，再把已经做了一半的机制收口**。真正值得动的只有三批：

| 批次 | 解决的问题 | 内容 | 成本 | 可独立发布 |
|---|---|---|---|---|
| ~~一、对账~~ | （已完成 `1b8bf44`…`4cc0862`，CI run #7 绿；原定：文档与代码差一倍、CI 自 12-06 起失效） | R1–R3 | — | — |
| ~~二、收口~~ | （已完成 `57da8ca`，线上 `215307d5`，CI run #8 绿） | U1–U2 | — | — |
| ~~三、结构~~ | （已完成 `6242e8f`） | H1–H2 | — | — |

**挂起**（有触发条件，不占这轮）：译名别名表、直链预热、真机性能采样。理由见第 5 节。

---

## 1. 现状基线（2026-12-13 实测，不是估算）

| 指标 | 实测值 | 文档里写的 | 差 |
|---|---|---|---|
| 自动化测试 | **185 项通过**（`node --test`，549ms） | README L66 / PRODUCT_INTRO「88 项」 | 差 97 项，翻了一倍 |
| `src/index.js` | 1675 行 | 「单文件 Worker」 | 事实，但内部 `dispatch` 独占 876–1621 行（745 行） |
| 路由端点 | 20 个（`pathname ===` 20 处） | — | 全在一个 if 链里 |
| 前端模块 | `src/web/` 21 个文件，`reader.js` 949 / `views.js` 469 / `comic.js` 392 | 模块地图只在 NOTES 里 | — |
| 源数量 | 2（`wmh1234` / `wmanhua`） | README 已对 | — |
| 未提交改动 | `PRODUCT_INTRO.md` +135 / −104；`_verify/` 9 张 PNG 3.9MB 未跟踪 | — | 存量裸奔 |
| 源账本前端消费 | **0 处**（后端 `/api/sources?history` 已实现） | — | 闭环缺最后一环 |
| CI | **12-06 之后结构上失效**（run 4–6 连续失败；run 1–3 是绿的，见 R1） | 「push / PR 自动跑 check + 单测」 | 事实性失效 |

---

## 2. 第一批 · 对账（~1 小时，零代码风险，无需部署）

### R1. CI 是坏的，而且坏了很久

**证据**：`.github/workflows/check.yml` L22 注释写「项目没有运行时依赖，不需要 npm ci」，直接 `node tools/check.mjs`。
但 `tools/check.mjs` L10 `import { buildPage } from './build-page.mjs'`，而 `build-page.mjs` **L7 `import { build } from 'esbuild'`** —— esbuild 是 devDependency。GitHub runner 上没装 → `ERR_MODULE_NOT_FOUND` → check 在第一步就崩，`exit 1`。
即便跳过这步，`check.mjs` L62 还会调 `node_modules/typescript/bin/tsc`，同样不存在。

也就是说：**`README` 宣传的「push / PR 自动跑检查」从来没有真正拦过一次错**。这些天全靠手动 `npm run check`。

**做法**
1. `check.yml` 加一步 `npm ci`（有 `package-lock.json`，约 10 秒；项目只有 esbuild + typescript 两个包）。
2. `check.mjs` 把「环境没准备好」和「代码坏了」分开：`tsc` 不存在时打印 `SKIP JSDoc 类型检查（未装依赖，先 npm ci）`，不计入 `failed`。这样本地没装 node_modules 也不会误报红。

**验收**：本地 `mv node_modules node_modules.bak && node tools/check.mjs` 应出现 SKIP 而不是 FAIL；GitHub 上第一次出现绿色 check。

**风险**：无。回滚 = `git revert`。

### R2. 存量改动与未跟踪产物

**现状**：`PRODUCT_INTRO.md` 有 135 行新增未提交（内容已改成 12-10 实况）；`_verify/` 9 张验证截图 3.9MB 未跟踪。

**做法**
- `_verify/` 加进 `.gitignore`（它是 `?t=devtoken` 本地无头 Chrome 的验证产物，和 `.tmp/` 同类）。
- `PRODUCT_INTRO.md` 单独一次提交，提交信息说明「按 12-10 实况重写，补十个模块」。

**注意**：**显式列路径，禁止 `git add -A`**（12-10 曾把 3MB 截图带进提交）。

**验收**：`git status --short` 只剩预期的改动。

### R3. 三份文档在互相打架

| 文档 | 问题 |
|---|---|
| `docs/archive/OPTIMIZATION_PLAN_2026-12-07.md`（12-07） | 13 项里只做了 12 项中的 2 项，但正文还写着「Batch 2 待做」，读者会以为它仍是当前计划 |
| `docs/NOTES.md`（821 行） | 没有目录；时间线到「十三、图片直连（12-08）」就断了，**12-12 的签名事故、12-13 的账本/探测两节完全没有** |
| `PRODUCT_INTRO.md` | 描述 12-10 状态：不含「签名过期自愈」「源账本」，测试数 88 |

**做法**
- 旧方案移到 `docs/archive/OPTIMIZATION_PLAN_2026-12-07.md`，顶部加一行「已被 `UPGRADE_PLAN_2026-12-13.md` 取代，未完成项（2.1/2.2/3.1/3.2）并入新方案」。
- `NOTES.md` 开头加一段 TOC（按现有 H2 生成，13 条）；补三节：
  - **十四、图床签名过期**：`e` 是「当天 0 点 UTC」、过期返 410、去签名返 200、为什么必须出口治而不是一次性迁移、`canonical()` 也要剥。
  - **十五、源账本口径**：只记 `MISS` / `KV-STALE`；`HIT` / `STALE` / `KV` 不记；read-modify-write 会丢计数。
  - **十六、源准入探测**：`/api/srcprobe` 与 `npm run probe` 的分工（一个从边缘打、一个从本机打），以及「我不认识 ≠ 它没有」这条教训。
- `PRODUCT_INTRO.md`：测试数改 185；能力表补两行（图片签名自愈、源健康账本）。

**验收**：文档里出现的每个数字，都能用一条命令复现（测试数→`npm test`；模块数→`ls src/web | wc -l`）。

---

## 3. 第二批 · 收口（~1 天，有用户可感知收益）

### U1. 源账本的最后一环：让它有地方看（半天）

**证据**：`src/srclog.js`（158 行，12-13）已经把「哪个源哪天哪个 op 失败几次」写进 KV，`index.js` L1076–1078 也已支持 `/api/sources?history=7`。
但前端 `src/web/api.js` L170 只调**不带 history** 的版本，且只用来渲染书架顶部那条「源状态」横幅（只在真故障时出现）。`debug.js` 是阅读器面板，不含源历史。
**结论**：账本目前只能靠手开接口看 —— 它存在的唯一目的（回答「上周三 wmanhua 搜索失败是偶发还是持续」）没有兑现。

**做法**
- 新增只读区块「源健康」，挂在阅读设置/诊断入口下，`?src=1` 或 localStorage 开关触发（**默认不请求**，避免首页多读几十个 KV 键）。
- 渲染最近 7 天：行 = 源，列 = 日期，格子 = 失败次数 + 最严重状态（复用 `FAIL_CN`），点击展开 `last` 原文。
- 数据只用已有的 `/api/sources?history=7`，**后端零改动**。

**验收**：本地 `wrangler dev --local` 制造一次失败（改错 `origin` 或断网），隔天能看到该格 +1；连续三天看到趋势。
**风险**：低。只读接口、开关关闭时不存在请求路径。回滚 = 删区块 + 那一行 import。

### U2. 换源候选按同名聚类排序（半天）

**证据**：`src/web/comic.js` 的 `openSwitch` 用 `lists.flat()` 原样拼接，按源分段。而后端搜索早在 `index.js` L1125 就用了 `clusterByTitle`，`titles.js` L186 也已导出 —— **能力现成，只是换源这条路径没接**。
后果：与当前书同名的候选可能排第 5 位，第 1 位是同源不相关的模糊命中；弹层文案自己都写着「译名不同也算搜不到」。

**做法**
- `items` 拼接后过一遍 `clusterByTitle()`；
- 与当前书名归一后**完全相等**的组整体提到最前；组内取话号最大者，复用 `.badge.pick` 标「最新」；
- 空结果文案改成「没搜到同名（译名不同也算没搜到）→ 粘地址」（入口已在，不用改）。

**验收**：三例 —— 跨源同名（应首位即目标源）、同源 4 条同名子串（应同组相邻）、译名不同（应仍分离，不误并）。
**风险**：`clusterByTitle` 是纯函数，前端多引一个已存在的模块，打包体积增量可忽略。回滚 = 去掉那层调用。

---

## 4. 第三批 · 结构（~1–1.5 天，纯搬家不改逻辑）

### H1. 拆 `index.js`：745 行的 `dispatch` 已经越过「改起来会出错」的线

**证据**：`dispatch` 876–1621 行，20 个 `pathname ===` 分支串在一个 try 里；12-08 已经成功拆出 `auth.js`（135 行 + 独立单测），路径是通的。

**做法（按域拆文件，只搬家）** —— ✅ 已完成（`6242e8f`），实际落地的比草案少两个文件：
草案按端点拆（comic / chapter 各一个文件），实际按**域**拆：comic 与 chapter 共用 src 校验、
`cacheTag` 缓存键与 KV 兜底，拆开只会在两个文件里各抄一遍。

```
src/app.js             共享逻辑（806 行）：解析 / 回源 / 健康度 / 缓存键 / 章节清单 / 聚合抓取
src/routes/static.js   manifest / icon.svg / icon-180 / robots / sw.js / 410
src/routes/pages.js    解锁 POST / 首页壳 / ETag 304 / 会话换发 / ping
src/routes/ops.js      /api/health /api/sources
src/routes/discover.js /api/search / /api/recent / /api/updates
src/routes/sync.js     /api/sync
src/routes/media.js    /img / /api/imgprobe / /api/srcprobe
src/routes/reading.js  src 校验 + /api/comic / /api/chapter + 未知路径 404
```
`index.js` 1675 → 161 行，只剩鉴权关卡、路由顺序（`ops → discover → sync → media → reading`）、
`tallySourceOutcomes` 包装与 Cron。

**实测结论（两处与草案相反，都是实际跑出来才知道的）**
- 草案约束 3 说「这批不动 rules.js，边缘缓存不会冷」——**不成立**。`PARSER_SIG` 是 `String(fn)`
  算的，拿的是打包后源码文本，模块图一变指纹就变：`chapters.js` 一字未改，`APP_EPOCH`
  从 `p1blvy86` 变 `paqkes0`，`cacheTag` 跟着变。边缘缓存与浏览器目录缓存各冷一次。
- 验收方式换成了更强的：改前采 **29 项接口快照**（状态码 / 关键头 / body 哈希，只抹 ts/age/ms），
  拆后逐行 diff → **27 项逐字节一致**，只有页面 200/304 两行因上一条而变；另做「旧 index.js
  每一行是否逐字出现在新文件里」的核对，未出现的 19 行全是旧 import 与两个被重写的段落注释。

**四条不能碰的约束（写进代码注释）**
1. 账本靠 `fetch` 外层包装 `tallySourceOutcomes` 记账 —— **别把 `export default` 的 fetch 换回直接路由**，否则账本静默失效。
2. `PARSER_SIG` 占位符在页面里必须恰好出现一次（构建脚本有断言）。
3. `cacheTag()` 由 `rules.js` 的函数源码算哈希 —— 这批不动 `rules.js`，**边缘缓存不会冷**。
4. `x-cache` 的 `HIT / STALE / MISS / KV-STALE` 语义不变（前端和账本都读它）。

**验收**：拆前 `npm run check && npm test` 存快照；拆后对 `/api/comic`、`/api/chapter`、`/api/search` 的响应 JSON 逐字比对（fixtures 回放），并确认 `x-cache` 头行为一致。
**风险**：纯移动代码，语义等价可验证；回滚 = `git revert` 单个提交（拆成一个提交，不要拆散）。

### H2. 路由层补测试（半天）

**证据**：14 个测试文件全是纯函数模块（titles / chapters / sync / imgsig / srclog / srcprobe …），`dispatch` 的分支**一条都没测**：403 / 401 / 429 / 404 / 410 / 304 / ETag / 302 换发全靠手测。

**结果（`6242e8f`，193 → 209 项）**：`test/routes.test.mjs` 16 条，覆盖 404 带路由清单、
`missing_src` 与 `bad_src` 分开报、`bad_id` 在回源前拦住、`/img` 缺参 400 与白名单外 403、
缺 `q` / 坏 `list`、`/api/sources` 无记录时全 `unknown`、`/api/health` 没 KV 时 `stale`、
`/api/sync` 的 500 / 200 / 400 / 413 / 合并写入，以及「每个 handler 不命中必须 return null」。
**仍靠本地 dev 手测的**：401 / 429 / 304 / 410 / 302 换发 —— 它们在 `dispatch` 与 `pages.js` 里，
需要 `page.html` 与鉴权状态，要么上 `vitest-pool-workers`（新增依赖），要么保持现状。
按「测试空白优先于整洁」的原则，先补能补的，这一条留在待办。

**做法**：`test/routes.test.mjs`，最小 fake env（`SITE_TOKEN`、`FEED` 用 Map stub、`caches` 用 Map 模拟 Cache API），断言：
- 无令牌 `/api/ping` 通、`/api/comic` 403；
- `POST /unlock` 错令牌 401、对令牌 303 + `__Host-mk`；
- 未知路径 404 JSON、`/gdamh-decoder.js` 410；
- `if-none-match` 命中 304 且 body 为空。

依赖 H1 拆完更好写（直接 import handler），但不强依赖（可先把 `dispatch` export 出来）。
**风险**：仅新增测试文件。

---

## 5. 挂起项与「不做」清单（都带触发条件，避免以后重复讨论）

| 项 | 裁决 | 触发条件 |
|---|---|---|
| 译名别名表（旧 2.1） | **挂起**，需你人工核封面 + 作者 | 候选只有 `药苍传` ↔ `药老传奇` 一条，**误并比漏并更伤**；真被译名分裂烦到再加一行 |
| 直链首屏预热（旧 3.2） | **挂起** | 只影响「书签/分享直进阅读页」这一条路径（12-07 实测 206ms），日常从书架点进去不吃这个亏；先做 U1/U2 |
| 真机性能采样（旧 3.1） | **挂起** | 用户抱怨手机翻页卡再上，否则是「为测量而测量」 |
| `srclog` 改 Durable Object 精确计数 | **不做** | 单用户、每天几十次写，丢几个计数只影响趋势判断，不影响结论；真要做先证明它在骗人 |
| 章节 SWR / 目录虚拟化 / KV 命中率观测 | **不做**（沿用 12-07 算过的账） | `content-visibility` 已在 grid 里实测无收益（53→60ms）；省 30ms 换「可能看到旧图」不划算 |
| 图片落 R2/D1、按尺寸取图、上框架、公开化、AI 推荐、扩展搬迁 | **不做**（架构底线 / 前提不存在 / 已否决） | 见 `NOTES.md` 与 12-07 方案第 10 节，不重复讨论 |

---

## 6. 排期与发布纪律

| 批次 | 内容 | 预估 | 门禁 | 部署 |
|---|---|---|---|---|
| 一 | R1 CI 修好 + R2 存量提交 + R3 文档归位 | 1 小时 | `npm run check` | 不需要 |
| 二 | U1 源健康 + U2 换源聚类 | 1 天 | check + test + 本地三例 | 需要；**缓存不冷** |
| 三 | H1 拆分 + H2 路由测试 | 1–1.5 天 | check + test + 响应逐字等价 | 需要；`cacheTag` 不变 |

**每批照旧**：一步一动 → 一步一验证 → 一步一提交（提交信息写「为什么」）→ 部署前贴回滚命令 → 部署后自己验 `/api/health` 与关键页面，把结果报给你。

**两个要提前打招呼的副作用**
1. 二批不动 `rules.js`，`cacheTag()` 不变，**部署后立刻生效，不用等边缘缓存重建**。
2. 三批只是搬文件，但**如果顺手改了 `rules.js` 的任何一行**（哪怕注释），`String(fn)` 会变、全站边缘缓存冷一次 —— 想改就单独一批。

---

## 7. 需要你拍板的三件事

1. **要不要我现在就动第一批**（CI + 提交存量 + 文档归位）？纯整理，不部署，风险为零。
2. **U2 换源聚类做不做**？它需要你确认「同名不同译名」在这两源之间实际出现得有多频繁 —— 如果你从没遇到过，这项可以再挂。
3. **H1 拆分现在做，还是等下次改 `/api/chapter` 或 `/img` 时顺带**？12-07 的判断是「不为拆而拆」，但当时 `dispatch` 还没到今天这个体量（745 行 / 20 端点）。
