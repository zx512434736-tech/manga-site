# fixtures：源站页面快照

这些文件是「某一刻的真实源站页面」，`tools/check-rules.mjs` 用它们跑真实规则。
用途：源站改版或规则写错时**在本地先报警**，而不是等用户点进去发现一片空白。

## 命名约定

```
{源key}-{类型}.{扩展名}
```

| 文件 | 类型 | 断言内容 |
|---|---|---|
| `<src>-recent.html` | `recent` | 更新榜条数、id / 标题 / 封面完整、id 与标题不错位 |
| `<src>-comic.html` | `comic` | 标题、封面、章节链接数 |
| `<src>-chapter.html` | `chapter` | 图片钩子拼出的张数（跳转壳只验钩子不抛错） |
| `<src>-search.html` | `search` | 搜索条数、字段完整 |
| `<src>-chapters.json` | `chaptersApi` | 目录接口话数、旧→新顺序、公告已过滤、无话号条目数 |

`baseline.json` 存每份快照的**期望值**，是精确比对而不是「≥ 某个阈值」：
快照是冻结的，同一份 HTML 用同一套规则解析出的数字必须恒定。
数字变了，说明规则坏了或源站改版了。

## 怎么更新

不用手写 curl 了，一条命令按规则推导地址和请求头：

```bash
cd manga
npm run capture -- wmanhua          # 抓一个源
npm run capture -- all              # 抓全部在线源
```

样本 id 默认从更新榜里挑（抓 4 本、选章节最多的一本，避免拿到只有两三话的新书）。
认错了就手动指定：

```bash
npm run capture -- wmanhua --comic 623 --chapter 1058025 --q 星甲
npm run capture -- wmanhua --only recent,comic     # 只抓其中几类
```

抓完会同时更新 `baseline.json`。**解析结果为 0 的页面不会被写成基线**——
否则「规则坏了 → 解析 0 条 → 基线写 0 → 回归永远通过」，等于把故障固化成正确。

只改了规则、想按现有快照重算期望值（不联网）：

```bash
npm run capture -- --baseline
```

然后跑回归：

```bash
npm run rules
```

## 注意

- 快照里**不含任何密钥**：站点令牌在 `.dev.vars` / `wrangler secret` 里，页面快照里只有公开 HTML。
- 文件别太大：详情页动辄 300KB，是因为源站把整份目录都放在 HTML 里；这属于正常大小。
- 源下线后，**快照文件和 baseline.json 里的条目要一起删**，别留着让检查工具给
  「已经不通的源」发 PASS。少删哪一边 `npm run rules` 都会报出来。
- 需要特殊请求头的源（`searchInit`、POST 搜索）脚本可能抓不到，那就退回手写 curl，
  把文件按上面的命名规则存进来，再跑 `npm run capture -- --baseline` 补期望值。
