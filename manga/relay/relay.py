#!/usr/bin/env python3
"""搜索中转 relay

【当前状态：无人使用】2026-12-06 漫士多、异次元下线后，Worker 里对 relay 的调用已删除
（src/index.js 的 searchFetch 不再有 relay 分支）。本文件保留作为参考——VPS 上的
systemd 服务可以停掉（systemctl disable --now manga-relay）。想重新启用时，除了跑起本服务，
还要在 Worker 里把「searchFetch 走 RELAY_URL」那段加回来。

背景：异次元（ycymh）这类站的搜索接口按 IP 封了 Cloudflare 出境 IP，但普通机房 IP 正常。
这个脚本跑在自己的服务器上，只做一件事：
    GET /search?token=xxx&src=ycymh&key=海贼
→ 用移动端 UA + POST 请求源站 /search，把 HTML 原样回给调用方。

限制：
  - 必须带 token（环境变量 RELAY_TOKEN）
  - 只允许 SOURCES 里登记过的源、只允许 /search 路径
  - 上游 10 秒超时，响应最多 2MB
因此它不是一个开放代理，被扫到也只能搜漫画。

启动：RELAY_TOKEN=xxx RELAY_PORT=8787 python3 relay.py
"""

import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlparse
from urllib.request import Request, urlopen

TOKEN = os.environ.get("RELAY_TOKEN", "")
PORT = int(os.environ.get("RELAY_PORT", "8787"))

MOBILE_UA = (
    "Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
)

# 加新源只需要在这里补一行；search 是站内搜索路径
SOURCES = {
    "ycymh": {"origin": "https://www.ycymh.com", "search": "/search"},
}

MAX_BYTES = 2 * 1024 * 1024
TIMEOUT = 10


class Handler(BaseHTTPRequestHandler):
    server_version = "manga-relay/1.0"
    sys_version = ""

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    def send_all(self, code, ctype, body):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(body)))
        self.send_header("cache-control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self.handle_request()

    def do_POST(self):
        self.handle_request()

    def handle_request(self):
        u = urlparse(self.path)
        if u.path == "/ping":
            return self.send_all(200, "application/json", json.dumps({"ok": True}))
        if u.path != "/search":
            return self.send_all(404, "text/plain; charset=utf-8", "not found")

        q = parse_qs(u.query)
        if not TOKEN or (q.get("token") or [""])[0] != TOKEN:
            return self.send_all(403, "text/plain; charset=utf-8", "forbidden")

        src = SOURCES.get((q.get("src") or ["ycymh"])[0])
        if not src:
            return self.send_all(400, "text/plain; charset=utf-8", "unknown src")

        keyword = (q.get("key") or [""])[0].strip()
        if not keyword:
            return self.send_all(400, "text/plain; charset=utf-8", "missing key")

        body = urlencode({"key": keyword, "search": ""}).encode()
        req = Request(
            src["origin"] + src["search"],
            data=body,
            method="POST",
            headers={
                "user-agent": MOBILE_UA,
                "content-type": "application/x-www-form-urlencoded",
                "referer": src["origin"] + "/",
                "accept-language": "zh-CN,zh;q=0.9",
            },
        )
        try:
            with urlopen(req, timeout=TIMEOUT) as r:
                data = r.read(MAX_BYTES)
                ctype = r.headers.get("content-type", "text/html; charset=utf-8")
                return self.send_all(200, ctype, data)
        except HTTPError as e:
            return self.send_all(502, "text/plain; charset=utf-8", "upstream %d" % e.code)
        except Exception as e:  # 连不上 / 超时 / 读断
            return self.send_all(502, "text/plain; charset=utf-8", "upstream error: %s" % e)


if __name__ == "__main__":
    if not TOKEN:
        sys.exit("请先设置环境变量 RELAY_TOKEN，例如：RELAY_TOKEN=xxx python3 relay.py")
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print("relay listening on 0.0.0.0:%d" % PORT)
    srv.serve_forever()
