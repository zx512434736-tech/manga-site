# fixtures：源站页面快照

这些 HTML 是「某一刻的真实源站页面」，`tools/check-rules.mjs` 用它们跑真实规则。
用途：源站改版时**在本地先报警**，而不是等用户点进去发现一片空白。

| 文件 | 对应 | 断言内容 |
|---|---|---|
| `msd-recent.html` / `ycymh-recent.html` / `wmh-recent.html` | 最近更新列表页 | 条数 ≥ 8、id / 标题 / 封面基本完整 |
| `msd-comic.html` | 详情页（海贼王，624 条章节链接） | 标题、封面、章数 ≥ 300 |
| `ycymh-comic.html` | 详情页（绍宋，247 条） | 标题、封面、章数 ≥ 100 |
| `wmh1234-comic.html` | 详情页（海贼王，2556 条） | 标题、封面、章数 ≥ 500 |
| `msd-chapter.html` | 章节页 | 能抓到图片清单的 AES 加密参数 |

## 怎么更新（源站改版后）

规则改完、或者源站页面变了，重新抓一份就行。**用 curl 带上源站的 UA 和 Referer**：

```bash
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

# 详情页
curl -sL -A "$UA" -H 'Referer: https://manshiduo.org/' \
  'https://manshiduo.org/comic/exdV9DBRk1' -o msd-comic.html

# 章节页
curl -sL -A "$UA" -H 'Referer: https://manshiduo.org/' \
  'https://manshiduo.org/chapter/MOqRMHB2jB.html' -o msd-chapter.html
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

## 注意

- fixture 里**不含任何密钥**：AES 密钥在 `.dev.vars` / `wrangler secret` 里，页面里的加密参数是每话一次性的 base64 串。
- 文件别太大：详情页动辄 300KB，是因为源站把整份目录都放在 HTML 里；这属于正常大小。
- 覆盖源下线后，对应的 fixture 一起删掉，别留着让检查工具给「已经不通的源」发 PASS。