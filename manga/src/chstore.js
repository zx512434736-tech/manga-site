/**
 * 章节图片清单的持久层（KV）
 *
 * 边缘缓存只保 30 分钟（外加 6 小时滞留），源站一抖动——超时、502、干脆下线——就彻底读不到。
 * 过去一周已经发生过三次（漫画1234 无响应、漫士多/异次元整站失效），表现都是「以前能看的
 * 章节突然打不开」，而这批图片其实还好好躺在源站 CDN 上。
 *
 * 所以这里把「哪一话由哪几张图组成」写进 KV，存 30 天：
 *   - 只存 URL 数组，不存图片、不存正文（一话 100 张约 10KB，远低于 KV 单值 25MB 上限）
 *   - 章节 id 与图片序列是固定的，清单不会随时间变化，所以命中即用，不做 SWR
 *   - 图片地址保持源站原样，读的时候再走 imgPath()：改代理路径或加版本号不必清 KV
 *
 * 键里带 alt（同话的不同副本）：副本图片可能不同，混了会串图。
 */

export const CH_STORE_TTL = 30 * 24 * 3600; // 秒

const PREFIX = 'chv1';
const MAX_IMAGES = 300;

/**
 * KV 键。用 `-` 占位而不是省略字段，避免「有 comic 和没 comic」撞到同一个键。
 * @param {{src:string, comicId?:string, id:string, alt?:string}} x
 */
export function chStoreKey({ src, comicId, id, alt }) {
  const c = comicId || '-';
  const a = alt ? ':' + alt : '';
  return `${PREFIX}:${src}:${c}:${id}${a}`;
}

/** 只留 http(s) 地址：清单里混进空串/相对路径会让阅读器整页空白 */
export function packChapter({ src, title, images }) {
  const list = (Array.isArray(images) ? images : [])
    .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))
    .slice(0, MAX_IMAGES);
  if (!list.length) return null;
  return { v: 1, src, title: String(title || ''), images: list, ts: Date.now() };
}

/**
 * 校验并还原。形状不对（手工改过、旧格式、被别的东西覆盖）就当没存过，
 * 宁可回源，也不要拿半份清单把阅读器画成白屏。
 * @returns {null | {title:string, images:string[], ts:number, ageSec:number}}
 */
export function unpackChapter(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.v !== 1) return null;
  if (!Array.isArray(raw.images)) return null;
  const images = raw.images.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u));
  if (!images.length) return null;
  const ts = Number(raw.ts) || 0;
  const ageSec = ts ? Math.max(0, Math.round((Date.now() - ts) / 1000)) : 0;
  return { title: String(raw.title || ''), images, ts, ageSec };
}
