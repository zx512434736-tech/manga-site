// 鉴权：会话签名、老 cookie 兼容、失败限流。
// 用假的 Cache Storage 和真实的 WebCrypto（Node 18+ 自带），不需要起 Worker。
import test from 'node:test';
import assert from 'node:assert/strict';

class FakeCache {
  constructor() {
    this.map = new Map();
  }
  async match(req) {
    return this.map.get(req.url);
  }
  async put(req, res) {
    this.map.set(req.url, new Response(await res.text(), { status: res.status, headers: res.headers }));
  }
}

globalThis.caches = { default: new FakeCache() };

// 动态 import：上面要先装好 caches
const {
  makeSession, sessionOk, tokenEq, readCookie, authState, sessionCookie,
  authThrottled, SESSION_TTL, AUTH_FAIL_LIMIT, COOKIE,
} = await import('../src/auth.js');

const env = { SITE_TOKEN: 'secret-token' };
const req = (cookie) => new Request('https://manga.example/', { headers: cookie ? { cookie } : {} });
const url = (query = '') => new URL('https://manga.example/' + query);

/* ---------------- 令牌比较 ---------------- */

test('tokenEq：相同为 true，差一个字符为 false', async () => {
  assert.equal(await tokenEq('abc123', 'abc123'), true);
  assert.equal(await tokenEq('abc123', 'abc124'), false);
  // 长度不同也不能靠「前缀相同」蒙过去
  assert.equal(await tokenEq('abc123', 'abc1234'), false);
});

test('tokenEq：空值与非字符串一律 false', async () => {
  assert.equal(await tokenEq('', ''), false);
  assert.equal(await tokenEq('abc', ''), false);
  assert.equal(await tokenEq(null, 'abc'), false);
  assert.equal(await tokenEq(undefined, undefined), false);
  assert.equal(await tokenEq(123, 123), false);
});

/* ---------------- 会话串 ---------------- */

test('makeSession / sessionOk：刚造的会话能用', async () => {
  const s = await makeSession(env);
  assert.match(s, /^\d{13,}\.[A-Za-z0-9_-]+$/);
  assert.equal(await sessionOk(env, s), true);
});

test('sessionOk：签名被改一位就失效', async () => {
  const s = await makeSession(env);
  const [exp, sig] = s.split('.');
  const flipped = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
  assert.equal(await sessionOk(env, `${exp}.${flipped}`), false);
});

test('sessionOk：过期会话不认（exp 是自己签的，但已经过去了）', async () => {
  const s = await makeSession(env, -60);
  assert.equal(await sessionOk(env, s), false);
});

test('sessionOk：换掉 SITE_TOKEN，旧会话立刻失效', async () => {
  const s = await makeSession({ SITE_TOKEN: 'old-token' });
  assert.equal(await sessionOk({ SITE_TOKEN: 'old-token' }, s), true);
  assert.equal(await sessionOk({ SITE_TOKEN: 'new-token' }, s), false);
});

test('sessionOk：形状不对的串一律 false，不抛异常', async () => {
  for (const bad of ['', 'abc', '123', '1.2.3', '.', '12345.', '12345.***', null, undefined, 42]) {
    assert.equal(await sessionOk(env, bad), false, `应拒掉 ${String(bad)}`);
  }
});

/* ---------------- cookie ---------------- */

test('readCookie：从多个 cookie 里取指定那个', () => {
  const r = req('a=1; __Host-mk=xyz; b=2');
  assert.equal(readCookie(r, '__Host-mk'), 'xyz');
  assert.equal(readCookie(r, 'a'), '1');
  assert.equal(readCookie(r, 'nope'), '');
  assert.equal(readCookie(req(), '__Host-mk'), '');
});

test('sessionCookie：带 __Host- 前缀所需的 Secure / Path / 无 Domain，且带一年 Max-Age', async () => {
  const c = sessionCookie(await makeSession(env));
  assert.ok(c.startsWith(COOKIE + '='), c);
  assert.match(c, /Path=\//);
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.match(c, /SameSite=Lax/);
  assert.match(c, new RegExp('Max-Age=' + SESSION_TTL));
  assert.doesNotMatch(c, /Domain=/); // __Host- 不允许带 Domain
});

/* ---------------- authState：四条放行路径 ---------------- */

test('authState：新会话 cookie → 通过，且不需要换发', async () => {
  const s = await makeSession(env);
  assert.deepEqual(await authState(req(`${COOKIE}=${s}`), url(), env), { ok: true, upgrade: false });
});

test('authState：老 mk= 里的签名会话 → 通过，并要求换发成 __Host-', async () => {
  const s = await makeSession(env);
  assert.deepEqual(await authState(req(`mk=${s}`), url(), env), { ok: true, upgrade: true });
});

test('authState：老 mk= 里存的是明文令牌（更早的版本）→ 通过并要求换发', async () => {
  assert.deepEqual(await authState(req('mk=secret-token'), url(), env), { ok: true, upgrade: true });
});

test('authState：?t= 正确 → 通过并要求换发（首次解锁）', async () => {
  assert.deepEqual(await authState(req(), url('?t=secret-token'), env), { ok: true, upgrade: true });
});

test('authState：没有凭证 / 令牌错 / 会话被篡改 → 拒绝', async () => {
  assert.deepEqual(await authState(req(), url(), env), { ok: false, upgrade: false });
  assert.deepEqual(await authState(req(), url('?t=wrong'), env), { ok: false, upgrade: false });
  const s = await makeSession(env);
  assert.deepEqual(await authState(req(`${COOKIE}=${s}x`), url(), env), { ok: false, upgrade: false });
});

test('authState：站点没配 SITE_TOKEN 时，?t= 不能顶用（不能拿空令牌进站）', async () => {
  assert.deepEqual(await authState(req(), url('?t='), {}), { ok: false, upgrade: false });
  assert.deepEqual(await authState(req(), url('?t=x'), {}), { ok: false, upgrade: false });
});

/* ---------------- 失败限流 ---------------- */

test('authThrottled：没有 cf-connecting-ip 就不计数（本地直连不该被锁）', async () => {
  const r = new Request('https://manga.example/', { headers: {} });
  for (let i = 0; i < 3; i++) assert.equal(await authThrottled(r), false);
});

test('authThrottled：同一 IP 连续失败到上限后开始拒绝，换 IP 不受影响', async () => {
  const mk = (ip) => new Request('https://manga.example/', { headers: { 'cf-connecting-ip': ip } });
  for (let i = 0; i < AUTH_FAIL_LIMIT; i++) {
    assert.equal(await authThrottled(mk('1.2.3.4')), false, `第 ${i + 1} 次不该被拦`);
  }
  assert.equal(await authThrottled(mk('1.2.3.4')), true, '超过上限应拦');
  assert.equal(await authThrottled(mk('5.6.7.8')), false, '别的 IP 不受影响');
});
