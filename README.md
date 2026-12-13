# 漫栈 · 自用漫画阅读站

一个只给自己用的漫画追更站：**不存图片、不存漫画**，只做「前端 + 源解析 + 图片转发」。
浏览器打开就是书架，追更、阅读进度全在本地 localStorage。

- 线上：Cloudflare Worker（单文件 Worker + 单页 PWA）
- 源：漫画1234 / W漫画（解析规则驱动，加源只写正则）
- 成本：Workers 免费额度内，无 R2 / 无 D1 / 无数据库

---

## 目录结构

```
manga/                     ← 实际部署的 Worker 项目
  src/index.js             Worker 入口：鉴权关卡 + 路由顺序 + 账本外壳（161 行）
  src/app.js               共享的后端逻辑：解析 / 回源 / 健康度 / 缓存键 / 聚合抓取
  src/routes/*.js          端点实现，按域拆：static / pages / ops / discover / sync / media / reading
  src/rules.js             解析规则表（源站改版只改这里）
  src/sources.js           源清单（全站唯一一份，前后端共用）
  src/chapters.js          章号解析 / 目录清洗（纯函数，各源共用）
  src/titles.js            标题归一 / 话号排序 / 跨源同名聚类（纯函数）
  src/sync.js              书架同步文档的清洗 / 合并 / 比较（纯函数）
  src/cache.js             目录 / 章节的响应缓存 + 过期后台刷新
  src/chstore.js           章节图片清单的 KV 留存（30 天）
  src/ua.js                请求源站用的 UA（index / rules 共用）
  src/http.js              出口请求：超时、并发闸门、响应封装
  src/auth.js              令牌准入 / 会话签名 / 失败限流（有单测）
  src/imgproxy.js          图片代理：主机白名单、逐源 Referer、占位图识别
  src/imgsig.js            图床签名过期判定与剥离（全站唯一一处实现）
  src/srclog.js            按天按源记账，/api/sources?history=N 读它
  src/srcprobe.js          源站准入探测（/api/srcprobe，从边缘实地打）
  src/web/*.js             前端源码（按功能拆成多个 ES 模块，模块地图见 docs/NOTES.md）
  src/web/index.template.html  前端模板（HTML + CSS + __APP_JS__ 占位）
  src/page.html            前端构建产物（npm run build 生成，不要手改）
  src/sw.txt               Service Worker（壳缓存 + 接口 SWR）
  test/                    node:test 单测（npm test）
  tools/build-page.mjs     esbuild 打包 src/web → src/page.html
  tools/check.mjs          语法 + 规则 + 产物新鲜度自检（npm run check）
  tools/check-rules.mjs    用真实页面快照跑解析规则
  tools/fixtures/          源站页面快照 + 更新方法（见该目录 README）
  relay/relay.py           自建搜索中转（绕开 CF 出口被源站封禁，可选）
  wrangler.toml            Worker 配置（KV、Cron、白名单）
  .dev.vars.example        本地开发的环境变量样例（真实 .dev.vars 不入库）

.github/workflows/check.yml  push / PR 自动跑 check + 单测（纯离线）

design/                    早期 UI 方向稿（ui-directions.html 是源文件）
scripts/probe-2026-11-25/  一次性的源站体检脚本与产物，仅作历史记录
docs/NOTES.md              架构决策、踩坑清单、七步优化演进记录、改动方法论（脱敏）
```

## 本地开发

**改前端之前先看这条**：`src/page.html` 是构建产物，源码在 `src/web/*.js`。
直接编辑 `page.html` 会在下次 `npm run build` 时被整段覆盖（`npm run check` 也会因为
「产物与源码不一致」直接 FAIL）。

```bash
cd manga
npm ci                             # 首次：装 esbuild / typescript
npm run build                      # 改完 src/web/ 必须跑，否则线上跑的还是旧页面
cp .dev.vars.example .dev.vars     # 填 SITE_TOKEN
npx wrangler dev --port 8799       # 等价于 npm run dev（= build + wrangler dev --local）
# 打开 http://127.0.0.1:8799/ ，在页面上输入 SITE_TOKEN（旧的 /?t=令牌 仍然兼容）
```

自检（改完代码先跑这个，`deploy` 也会自动跑）：

```bash
cd manga
npm run check     # 全量语法（23 个 worker 模块）+ 规则冒烟 + 产物新鲜度 + 源码 LF
npm run rules     # 用 fixtures 跑真实解析
npm test          # 解析 / 清洗 / 同步 / 聚类 / 签名 / 账本 / 路由层（209 项）
node tools/snapshot-api.mjs            # 可选：抓 29 项接口行为快照，重构前后 diff 用（需本地 dev 在 8801）
```

## 部署

```bash
cd manga
npm run deploy
```

部署后自检：

```bash
npm run online    # 查 /api/ping、/sw.js 逐字节比对、首页路由
SITE_TOKEN=你的令牌 npm run online:ui   # 真浏览器：首屏指标 + 阅读器懒加载
```

`/sw.js` 与仓库里的 `src/sw.txt` 哈希一致，才算「线上跑的就是当前这份代码」。
其它端点（需已解锁的 cookie）：

```
GET /api/ping      → {"ok":true}
GET /api/health    → 更新榜 Cron 心跳（feed.ageSec / stale）+ 各源健康度
GET /robots.txt    → Disallow: /
```

**入口有两个，日常用自定义域名**：

| 入口 | 本机可达 | 说明 |
|---|---|---|
| https://manga.bg365.dpdns.org | ✅ 直连 | 已绑自定义域名，写进 `wrangler.toml` 的 `routes` |
| https://manga.zx5124347365313.workers.dev | ❌ 需代理 | DNS 被污染，解析到 `128.242.240.212` 这类非 Cloudflare 地址 |

`*.workers.dev` 换真 IP 用 `--resolve` 也连不上——连接本身被断，不只是 DNS 错，
所以 hosts 固定 IP 没用。两个验收脚本默认打自定义域名，只有把 `ONLINE_BASE`
指到 workers.dev 时才走代理（`ONLINE_PROXY=` 可改端口）。

**注意本机的一个坑**：wrangler 的授权凭证写在真实用户目录
（`C:\Users\<你>\AppData\Roaming\xdg.config\.wrangler\`），而 CLI 会话有时用的是另一个
`USERPROFILE`。如果 `wrangler whoami` 说没登录、但浏览器里明明授权过，就显式指定配置目录：

```powershell
$env:XDG_CONFIG_HOME="C:\Users\<你>\AppData\Roaming\xdg.config"
npm run deploy
```

首次登录如果卡在 `localhost:8976` 回调（本机开着代理常见），改用设备码登录：

```bash
npx wrangler login --device
```

## 加一个新源

先跑准入体检，别等规则写完才发现这个源根本不适合接：

```bash
npm run probe -- https://www.example.com \
  --comic https://www.example.com/comic/623.html \
  --chapter https://www.example.com/chapter/623-1.html
```

它检查可达性、反爬拦截、图链是否明文、图床防盗链、是否把最新话锁在 App 里，
最后直接打印一段可粘贴的元数据和建议的下一步。结论是「不建议接」就别浪费时间了
（包子漫画当年就是规则写完才发现最新话只在 App 里）。

然后：

1. `src/sources.js` 加一条元数据（origin / referer / 图床白名单 / 是否可读可搜）。
   **清单全站只有这一份**，前端 import 的是同一个文件，不用再改 `src/page.html`。
2. `src/rules.js` 加一份规则（`paths` / `comic` / `chapter` / `search` / `recent`）
3. 抓快照并生成回归基线：`npm run capture -- <key>`（地址、请求头、样本 id 都自动推导，
   抓完顺手更新 `tools/fixtures/baseline.json`）
4. `npm run build && npm run check && npm run deploy`

规则字段的完整说明写在 `src/rules.js` 顶部注释里。
`npm run check` 里的「来源配置自洽」会拦住三类问题：又手写第二份清单、
元数据加了规则没写、下线时忘删规则。

## 设计约束（别轻易推翻）

- **图片绝不落地**：任何「抓下来存 R2/D1/服务器」的方案都被否定过——自用站不需要留档，
  而图片走自有服务器出口会被上行带宽卡死。
- **图片走 Worker 转发 + Cache API（immutable 一年）**：不是存储，是减少重复请求。
- **前端只有一次打包**：`src/web/*.js` 由 esbuild 打成单段脚本内联进 `src/page.html`，
  产物入库，`wrangler dev/deploy` 不需要任何前置命令（见 `tools/build-page.mjs` 顶部）。
- **解析失败要能自解释**：错误分 `source_blocked / throttled / timeout / down / unreachable / changed`，
  前端翻译成人话，而不是干巴巴一个 502。

## 状态

- 已验证：搜索（两源聚合，同名作品跨源相邻）、目录、章节、图片代理、更新角标、换源、离线壳
- 已知风险：源站改版 → 跑 `npm run rules` 会先报警；源站封 CF 出口 → 换源或走 relay