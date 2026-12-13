// 接口行为快照：改动前后各跑一次，逐行 diff。用来证明「纯搬家」没有改变行为。
//
// 为什么需要它：`npm run check` 只验语法/产物/规则正则，跑不到路由分支。
// 2026-12-13 拆 dispatch 时，29 项快照 diff 是「只搬不改」的唯一硬证据
// （结果：27 项逐字节一致，只有页面 ETag 因 PARSER_SIG 随打包形状变化而变）。
//
// 用法（需要本地 dev 在 8801 上跑，令牌是 .dev.vars 里的 devtoken）：
//   cd manga && npx wrangler dev --local --port 8801     # 另一个终端
//   node tools/snapshot-api.mjs > .tmp/after.txt
//   diff .tmp/before.txt .tmp/after.txt
//
// 只抹掉真会随时间变的字段（ts / at / age / ms / stale），其余一律保留——
// 抹多了就证明不了「没变」。
import { createHash } from 'node:crypto';

const BASE = 'http://127.0.0.1:8801';
const TOKEN = 'devtoken';
let cookie = '';

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 12);

// 只抹掉真正会随时间变的值，其它一概保留 —— 抹多了就证明不了「没变」
function norm(s) {
  if (!s) return s;
  let out = s;
  try {
    const j = JSON.parse(s);
    const strip = (o) => {
      if (!o || typeof o !== 'object') return o;
      if (Array.isArray(o)) return o.map(strip);
      const r = {};
      for (const [k, v] of Object.entries(o)) {
        if (['ts', 'at', 'ageSec', 'age', 'ms', 'stale'].includes(k) && typeof v !== 'object') r[k] = `<${typeof v}>`;
        else if (k === 'sources' && Array.isArray(v)) r[k] = v.map((x) => ({ ...x, ts: '<n>' }));
        else if (k === 'deep') r[k] = '<deep>';
        else r[k] = strip(v);
      }
      return r;
    };
    out = JSON.stringify(strip(j));
  } catch {
    /* 非 JSON：原样保留 */
  }
  return out;
}

const rows = [];
async function hit(name, path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (cookie && opts.auth !== false) headers.cookie = cookie;
  const r = await fetch(BASE + path, { method: opts.method || 'GET', headers, body: opts.body, redirect: 'manual' });
  const setCookie = r.headers.get('set-cookie') || '';
  if (setCookie && !cookie) cookie = setCookie.split(';')[0];
  const buf = Buffer.from(await r.arrayBuffer());
  const isText = /text|json|javascript|xml/.test(r.headers.get('content-type') || '');
  const body = isText ? norm(buf.toString('utf8')) : `<binary ${buf.length}B>`;
  rows.push({
    name,
    status: r.status,
    ctype: (r.headers.get('content-type') || '').split(';')[0],
    location: r.headers.get('location') || '',
    xcache: r.headers.get('x-cache') || '',
    etag: r.headers.get('etag') || '',
    cc: r.headers.get('cache-control') || '',
    len: isText ? body.length : buf.length,
    hash: isText ? sha(body) : sha(String(buf.length)),
    body: body.length > 420 ? body.slice(0, 420) + '…' : body,
  });
}

await hit('robots', '/robots.txt', { auth: false });
await hit('manifest', '/manifest.webmanifest', { auth: false });
await hit('icon.svg', '/icon.svg', { auth: false });
await hit('icon-180', '/icon-180.png', { auth: false });
await hit('sw.js', '/sw.js', { auth: false });
await hit('decoder-410', '/gdamh-decoder.js', { auth: false });
await hit('unlock-get-405', '/unlock', { auth: false });
await hit('home-401', '/', { auth: false });
await hit('home-unlock-302', '/?t=' + TOKEN, { auth: false });
cookie = cookie || 'mk=dev';
await hit('home-200', '/');
// 页面 ETag 协商：带 If-None-Match 必须回 304，且 ETag 与上面一致（指纹没变）
{
  const etag = rows[rows.length - 1].etag;
  await hit('home-304', '/', { headers: { 'if-none-match': etag } });
}
await hit('ping', '/api/ping', { auth: false });
await hit('sources-403', '/api/sources', { auth: false, headers: { cookie: '' } });
await hit('sources-200', '/api/sources');
await hit('sources-history', '/api/sources?history=7');
await hit('health', '/api/health');
await hit('nope-404', '/api/nope');
await hit('comic-missing-src', '/api/comic?id=50947');
await hit('comic-bad-src', '/api/comic?id=50947&src=bogus');
await hit('chapter-bad-src', '/api/chapter?id=1&src=bogus');
await hit('search-missing-q', '/api/search');
await hit('updates-bad-list', '/api/updates?list=x');
await hit('sync-get', '/api/sync');
await hit('sync-post-bad-json', '/api/sync', { method: 'POST', body: '{', headers: { 'content-type': 'application/json' } });
await hit('img-no-u', '/img');
await hit('img-not-allowed', '/img?u=' + encodeURIComponent('https://evil.example.com/a.jpg'));
await hit('imgprobe-not-allowed', '/api/imgprobe?u=' + encodeURIComponent('https://evil.example.com/a.jpg'));
await hit('srcprobe-bad', '/api/srcprobe?u=' + encodeURIComponent('https://evil.example.com/x'));

for (const r of rows) {
  console.log(
    [r.name, r.status, r.ctype, r.location, r.xcache, r.cc, r.etag, r.len, r.hash].join(' | ') +
      '\n    ' +
      r.body.replace(/\n/g, ' ')
  );
}
