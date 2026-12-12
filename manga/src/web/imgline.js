/* 图片线路开关：站内代理（默认，/img）还是直连图床。
 *
 * 为什么要有这个开关：两条链路各有胜负，谁也说不准对某个读者谁更快——
 *   代理：多了边缘缓存（热点图命中约 2–9ms）和「补 Referer」，但冷启动多一跳
 *        （Worker 回源收下整张图再回传），而且每张图都要占一次 Worker 子请求。
 *   直连：少一跳，直接问图床 CDN 要图；但没有边缘缓存，速度完全看读者到图床的
 *        线路，也可能撞上图床对「无 Referer」请求的限流。
 * 所以不猜，做成开关让人在实际网络上 A/B，数据好看的那条再扶正成默认。
 *
 * 生效范围：只影响阅读器里的正文图。封面和书架缩略图仍走代理——它们小、重复率高，
 * 边缘缓存的收益比省一跳大得多。
 *
 * 开关存在 localStorage('mk.imgline')；地址栏 ?direct=1 / ?direct=0 能一次性改，
 * 改完就从 URL 上摘掉（见 initImgLine），免得链接被分享出去时把别人也切走。
 */

import { load, save } from './store.js';
import { toast } from './env.js';
import { healSig, stripSig } from '../imgsig.js';

const KEY = 'mk.imgline';
export const PROXY = 'proxy';
export const DIRECT = 'direct';

/** 当前线路 */
export function imgLine() {
  return load(KEY, PROXY) === DIRECT ? DIRECT : PROXY;
}

export function setImgLine(v) {
  save(KEY, v === DIRECT ? DIRECT : PROXY);
}

/** 从代理地址里取出上游真实地址（/img?u=<编码后的上游>）。
 *  本来就是原图地址（直连模式、data:、blob:）就原样返回。
 *  解析规则只写这一处：切换线路和诊断面板的「探测上游」都必须用同一套。 */
export function upstreamOf(src) {
  if (!src || typeof src !== 'string') return '';
  if (src.indexOf('/img?') !== 0 && src.indexOf('http') !== 0) return src; // data: / blob:
  try {
    const u = new URL(src, location.origin);
    if (u.origin !== location.origin || u.pathname !== '/img') return src;
    return u.searchParams.get('u') || '';
  } catch {
    return '';
  }
}

/** 尺寸表、预取去重用的稳定键：不管走哪条线路，同一张图都是同一个原图地址。
 *  换了线路还能复用之前记下的宽高，页面不会因为「比例未知」重新跳一次。
 *  这里连 st/e 签名一起剥掉：签名每天换一次，留着它当键等于每天把尺寸表作废一遍。 */
export function canonical(src) {
  return stripSig(upstreamOf(src) || '');
}

/** 按当前线路给出真正填进 <img src> 的地址。
 *  直连时上游签名若已过期就先剥掉：图床对过期签名回 410，去掉反而 200（见 imgsig.js）。
 *  直连失败后 reader 会退回 psrc（站内代理），那边同样会治签名，两条链路都不会黑。 */
export function imgSrc(src) {
  if (!src) return src;
  return imgLine() === DIRECT ? healSig(upstreamOf(src) || src) : src;
}

/** 读地址栏的一次性开关：?direct=1 切直连，?direct=0 回代理。
 *  读完成即把这个参数从 URL 摘掉（其他参数如 dbg 原样保留），免得刷新和分享一直带着。 */
export function initImgLine() {
  let p;
  try { p = new URLSearchParams(location.search); } catch { return; }
  if (!p.has('direct')) return;
  const v = p.get('direct');
  const next = v === '0' || v === 'off' || v === 'proxy' ? PROXY : DIRECT;
  setImgLine(next);
  p.delete('direct');
  const q = p.toString();
  try {
    history.replaceState(null, '', location.pathname + (q ? '?' + q : '') + location.hash);
  } catch {}
  toast(next === DIRECT ? '图片线路：直连图床（实验）' : '图片线路：站内代理');
}
