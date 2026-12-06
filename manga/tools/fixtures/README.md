# fixtures：源站页面快照

这些 HTML 是「某一刻的真实源站页面」，`tools/check-rules.mjs` 用它们跑真实规则。
用途：源站改版时**在本地先报警**，而不是等用户点进去发现一片空白。

| 文件 | 对应 | 断言内容 |
|---|---|---|
| `wmh-recent.html` / `wmanhua-recent.html` | 最近更新列表页 | 条数 ≥ 8、id / 标题 / 封面基本完整 |
| `wmh1234-comic.html` | 详情页（海贼王，2556 条） | 标题、封面、章数 ≥ 500 |
| `wmanhua-comic.html` | 详情页（星甲魂将传，只嵌最新 12 话） | 标题、封面、目录区还在（≥ 8 条） |
| `wmanhua-chapters.json` | 目录接口 `POST /comic/623` 的返回 | 444 话、旧→新有序、公告已过滤 |
| `wmanhua-search.html` | 搜索页（星甲） | 24 条、首条有封面 |
| `wmanhua-chapter.html` | 章节页 | 明文拼出 100 张 `image4.wmanhua.com/.../N.webp`（且首张地址形状正确） |

## 怎么更新（源站改版后）

规则改完、或者源站页面变了，重新抓一份就行。**用 curl 带上源站的 UA 和 Referer**：

```bash
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

# W漫画详情页 / 章节页 / 首页更新榜 / 搜索页
curl -sL -A "$UA" -H 'Referer: https://www.wmanhua.com/' \
  'https://www.wmanhua.com/comic/623.html' -o wmanhua-comic.html
curl -sL -A "$UA" -H 'Referer: https://www.wmanhua.com/' \
  'https://www.wmanhua.com/chapter/623-1058025.html' -o wmanhua-chapter.html
curl -sL -A "$UA" 'https://www.wmanhua.com/' -o wmanhua-recent.html
curl -sL -A "$UA" 'https://www.wmanhua.com/search?query=%E6%98%9F%E7%94%B2' -o wmanhua-search.html
```

漫画1234 用移动端 UA，详情页地址带 `.html`：

```bash
curl -sL -A 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' \
  -H 'Referer: https://m.wmh1234.com/' 'https://m.wmh1234.com/comic/8942.html' -o wmh1234-comic.html
```

抓完跑一遍：

```bash
cd manga && npm run rules
```

W漫画的目录接口不是 GET 页面，要单独存一份 JSON：

```bash
curl -s -X POST -A "$UA" -H 'Referer: https://www.wmanhua.com/' \
  'https://www.wmanhua.com/comic/623' -o wmanhua-chapters.json
```

## 注意

- fixture 里**不含任何密钥**：站点令牌在 `.dev.vars` / `wrangler secret` 里，页面快照里只有公开 HTML。
- 文件别太大：详情页动辄 300KB，是因为源站把整份目录都放在 HTML 里；这属于正常大小。
- 源下线后，对应的 fixture 一起删掉，别留着让检查工具给「已经不通的源」发 PASS。
  （漫士多 / 异次元 / 包子漫画的快照就是这么删的。）