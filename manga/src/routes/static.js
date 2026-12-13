/** 免鉴权的静态资源。
 *
 *  这一组必须排在鉴权关卡之前：解锁页自身要用图标和 manifest，
 *  先鉴权会导致「让你输令牌的那个页面」自己 401。
 */
import SW from '../sw.txt';
// iOS 加到主屏用的是 PNG（不认 SVG），这张是从 ICON 那张 SVG 渲染出来的 180×180
import ICON180 from '../icon-180.png';

const MANIFEST = {
  name: '漫栈',
  short_name: '漫栈',
  description: '自用漫画书架，聚合多个源，追更与阅读进度都在本地',
  start_url: '/',
  scope: '/',
  display: 'standalone',
  background_color: '#070a14',
  theme_color: '#070a14',
  icons: [
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    { src: '/icon-180.png', sizes: '180x180', type: 'image/png', purpose: 'any' },
  ],
};

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
<stop offset="0" stop-color="#5eead4"/><stop offset="1" stop-color="#a78bfa"/>
</linearGradient></defs>
<rect width="512" height="512" rx="110" fill="#0a0f1e"/>
<rect x="104" y="152" width="72" height="228" rx="20" fill="none" stroke="#5eead4" stroke-width="22"/>
<rect x="208" y="128" width="72" height="252" rx="20" fill="none" stroke="#a78bfa" stroke-width="22"/>
<rect x="312" y="168" width="96" height="212" rx="24" fill="url(#g)"/>
</svg>`;

/** 只认静态路径，其它一律 null（交给后面的页面 / 接口路由） */
export function handleStatic(url) {
  /* ---------- 静态资源（不需要令牌） ---------- */
  if (url.pathname === '/manifest.webmanifest') {
    return new Response(JSON.stringify(MANIFEST), {
      headers: {
        'content-type': 'application/manifest+json',
        'cache-control': 'public, max-age=86400',
      },
    });
  }
  if (url.pathname === '/icon.svg') {
    return new Response(ICON, {
      headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=604800' },
    });
  }
  if (url.pathname === '/icon-180.png') {
    return new Response(ICON180, {
      headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' },
    });
  }
  // 整站是私有的，别让搜索引擎爬
  if (url.pathname === '/robots.txt') {
    return new Response('User-agent: *\nDisallow: /\n', {
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=86400' },
    });
  }
  // 页面壳缓存脚本：不拦接口和图片，只让断网时还能打开书架
  if (url.pathname === '/sw.js') {
    return new Response(SW, {
      headers: {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-cache',
        'service-worker-allowed': '/',
      },
    });
  }

  // G站的图片清单解码器：只给浏览器用（Worker 里跑会撞 CPU 限制），当静态模块发出去
  if (url.pathname === '/gdamh-decoder.js') {
    return new Response('/* 该源已移除 */', {
      status: 410,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  return null;
}
