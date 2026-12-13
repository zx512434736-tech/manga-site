/** 读书：目录与章节图片清单。
 *
 *  这两个端点必须带 src，所以「src 校验 + 未知路径 404」也归这里：
 *  校验放前面会把 /img（只带 u=）一起拦成 bad_src，那正是全站封面变占位图的原因。
 */
import { cacheGet, cachePut, refreshLater, STALE_TTL } from '../cache.js';
import { chStoreKey, packChapter } from '../chstore.js';
import { SOURCE_TIMEOUT, fetchT, json } from '../http.js';
import { UA } from '../ua.js';
import { PARSER_SIG } from '../chapters.js';
import {
  CHAPTER_TTL,
  COMIC_TTL,
  SRC_REQUIRED,
  badSrc,
  cacheTag,
  chapterPath,
  chapterPayload,
  comicPath,
  fetchSourceSafe,
  getRule,
  kvGetChapter,
  kvPutChapter,
  markHealth,
  missingSrc,
  parseComic,
  pickSource,
  routesIndex,
  sourceFailure,
} from '../app.js';

/** src 校验 + /api/comic、/api/chapter + 未知路径 404 */
export async function handleReading({ url, env, ctx }) {
  /* 走到这里的只剩 /api/comic 和 /api/chapter（其它路由都在前面），
   * 三个分支必须分开，否则未知路径会被谎报成「源写错了」：
   *   带了 src 但不认识  → 400 bad_src（打错源名，别静默退回默认源）
   *   该带 src 却没带    → 400 missing_src（提示可用源清单）
   *   其它路径          → 404 + 路由清单（原来这里也报 bad_src，浏览器打错
   *                       一个地址会看到「没有这个源」，指向完全错误的方向） */
  const src = pickSource(url);
  if (!src) {
    if ((url.searchParams.get('src') || '').trim()) return badSrc(url);
    if (SRC_REQUIRED.includes(url.pathname)) return missingSrc(url);
    return routesIndex();
  }

  /* ---------- 目录 ---------- */
  if (url.pathname === '/api/comic') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[A-Za-z0-9_-]{2,40}$/.test(id)) return json({ error: 'bad_id' }, 400);

    const common = { comicId: id, src: src.key, label: src.label, readable: src.readable };

    // ?fresh=1 跳过后端缓存（排查/强制刷新用）；前端平时不带，走 10 分钟缓存
    const forceFresh = url.searchParams.get('fresh') === '1';
    const ck = new Request(
      `https://manga-cache.internal/comic?${await cacheTag()}&src=${src.key}&id=${encodeURIComponent(id)}`
    );
    /** 回源 + 解析：缓存未命中和后台刷新都走这一条，保证两边结果一致 */
    const load = async () => {
      const res = await fetchSourceSafe(src, comicPath(src, id));
      if (res.status === 404) {
        // 站点是活的，只是没有这一部；不写健康度（既不是故障，也不是「源站能用」的证据）
        return json(
          {
            error: 'dead_link',
            src: src.key,
            label: src.label,
            hint: '源站上没有这一部（搜索结果是死链，或已下架/换地址）',
          },
          404
        );
      }
      if (!res.ok) {
        const fail = sourceFailure(src, res.status);
        await markHealth(src, 'comic', fail.error, 'HTTP ' + res.status);
        return json(fail, 502);
      }
      await markHealth(src, 'comic', 'ok', '');

      const text = await res.text();
      let data;
      try {
        // 目录走页面正则还是二次接口，由规则声明（见 parseComic），这里不再按源分叉
        data = await parseComic(src, text, id);
      } catch (e) {
        if (e && e.fail) {
          await markHealth(src, 'comic', e.fail.error, e.message);
          return json(e.fail, 502);
        }
        throw e;
      }
      if (!data.total) {
        await markHealth(src, 'comic', 'source_changed', '目录解析出 0 话');
        return json(
          {
            error: 'source_changed',
            src: src.key,
            label: src.label,
            hint: `${src.label}的页面能打开，但一话都没解析出来——多半是源站改版了，需要更新解析规则。`,
          },
          404
        );
      }
      const out = json({ ok: true, v: PARSER_SIG, ...common, origin: src.origin, series: null, ...data });
      out.headers.set('x-cache', 'MISS');
      return out;
    };

    if (!forceFresh) {
      const hit = await cacheGet(ck, COMIC_TTL);
      if (hit) {
        // 过期但条目还在：先把旧的给出去，后台回源刷新（下次打开就是新的）
        if (hit.stale) refreshLater(ck, load, COMIC_TTL, ctx);
        return hit.res;
      }
    }
    const out = await load();
    cachePut(ck, out, COMIC_TTL, ctx, STALE_TTL);
    return out;
  }

  /* ---------- 阅读 ---------- */
  if (url.pathname === '/api/chapter') {
    const id = (url.searchParams.get('id') || '').trim();
    if (!/^[A-Za-z0-9_-]{1,20}$/.test(id)) return json({ error: 'bad_id' }, 400);
    if (!src.readable) {
      return json(
        { error: 'not_readable', src: src.key, hint: `${src.label}的章节图片不在页面里，只能跳回源站阅读` },
        400
      );
    }

    // 漫画 id / 副本候选都参与缓存键：同一话的不同副本（alt）图片可能不一样，混了就会串图
    const comicId = (url.searchParams.get('comic') || '').trim();
    const rawAlt = (url.searchParams.get('alt') || '').trim();
    const forceFresh = url.searchParams.get('fresh') === '1';
    const ck = new Request(
      `https://manga-cache.internal/chapter?${await cacheTag()}&src=${src.key}&id=${id}` +
        `&comic=${encodeURIComponent(comicId)}&alt=${encodeURIComponent(rawAlt)}`
    );
    if (!forceFresh) {
      const hit = await cacheGet(ck, CHAPTER_TTL);
      if (hit) return hit.res; // 章节不做 SWR：30 分钟后回源一次，代价可控
    }

    /* L2：KV 里 30 天的清单。命中就不再打扰源站——同一话的图片序列是固定的，
     * 这也让「边缘缓存被逐出」之后的冷启动不必重走一遍源站。 */
    const kvKey = chStoreKey({ src: src.key, comicId, id, alt: rawAlt });
    const stored = await kvGetChapter(env, kvKey);
    if (stored && !forceFresh) {
      /* 命中 KV 顺手把结果写回边缘缓存。
       * 以前这里直接 return：边缘 30 分钟一过期，下一次打开又得读一次 KV（一次跨区往返），
       * 而这一话的清单根本不会变。回填之后同一次阅读会话里翻回来看，就是纯边缘命中。
       * 注意 KV 命中也可能来自「源站已挂、用本地清单」的场景，所以这里不带 stale 标记，
       * 前端拿到的仍是正常的一话；真要源站数据，请求里带 fresh=1 即可绕过。 */
      const out = chapterPayload(src, id, stored, 'KV');
      cachePut(ck, out, CHAPTER_TTL, ctx);
      return out;
    }

    // 漫画1234 的章节地址是 /comic/<漫画id>/<章节id>.html，需要前端把 comic 带过来
    // 10 秒而不是 12 秒：后面还要再跳一次阅读页，两边加起来必须留在 Workers 的 30 秒内
    const res = await fetchSourceSafe(src, chapterPath(src, id, comicId), { timeout: 10000 });
    if (res.status === 404) {
      /* 源站活着，只是这一话没了。但「没了」对读者不等于「看不了」：
       * 图还在 CDN 上，KV 里也有清单，先把旧清单给出去，比一个 404 有用。 */
      if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail: '源站已无这一话，用本地清单' });
      return json(
        {
          error: 'dead_link',
          src: src.key,
          label: src.label,
          hint: '源站上没有这一话（可能被删了或换了地址）。',
        },
        404
      );
    }
    if (!res.ok) {
      const fail = sourceFailure(src, res.status);
      await markHealth(src, 'chapter', fail.error, 'HTTP ' + res.status);
      if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail: '源站 HTTP ' + res.status });
      return json(fail, 502);
    }
    await markHealth(src, 'chapter', 'ok', '');

    const text = await res.text();
    const rule = getRule(src);
    const hook = rule.chapter && rule.chapter.images;

    /* 自定义取图：图库（章节页直链）、漫画1234（再跳一次阅读页）、
     * MangaBZ（逐页调 chapterimage.ashx 解 packer）都不走 AES 参数那套。 */
    if (typeof hook === 'function') {
      const get = (u, ref, extra, ms) =>
        fetchT(
          u,
          {
            headers: {
              'user-agent': UA,
              referer: ref || src.referer,
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'accept-language': 'zh-CN,zh;q=0.9',
              ...(extra || {}),
            },
            redirect: 'follow',
          },
          ms || SOURCE_TIMEOUT
        ).then((r) => r.text());

      let got = null;
      let hookErr = null;
      try {
        /* 取图钩子最多给 16 秒：阅读页偶尔会「连上了但正文慢慢挤」，fetch 的
         * abort 只管到响应头，body 读取不受它约束（实测跑过 40 秒）。
         * 加上前面章节页的 10 秒，总时长压在 Workers 的 30 秒限制以内。 */
        got = await Promise.race([
          hook({ src, id, comicId, text, env, get }),
          new Promise((_, rej) =>
            setTimeout(
              () => rej(Object.assign(new Error('取图超过 16 秒'), { timeout: true, detail: 'hook deadline' })),
              16000
            )
          ),
        ]);
      } catch (e) {
        // 下游源站挂了/改版了，统一走下面的 no_images 文案，但把原因留下
        hookErr = e;
        got = null;
      }
      const images = Array.isArray(got) ? got : (got && got.images) || [];
      const title =
        (got && got.title) || unesc(pick(text, (rule.chapter || {}).title)) || '';
      if (!images.length) {
        const detail = hookErr
          ? String((hookErr && (hookErr.detail || hookErr.message)) || hookErr).slice(0, 120)
          : '钩子跑完了但没解析出图片';
        console.log('[chapter-no-images]', src.key, id, detail);
        // 超时要说「超时」：原来一律报「清单是空的」，看起来像源站没这一话，实际只是没等够
        if (hookErr && hookErr.timeout) {
          await markHealth(src, 'chapter', 'source_timeout', '阅读页超时');
          if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail: '阅读页超时，用本地清单' });
          return json(
            {
              error: 'source_timeout',
              src: src.key,
              label: src.label,
              hint: `${src.label}这一话的阅读页超过 15 秒没响应（源站在限流），过一会儿再试，或换个源。`,
              detail,
            },
            504
          );
        }
        await markHealth(src, 'chapter', 'source_changed', '章节页取图失败');
        if (stored) return chapterPayload(src, id, stored, 'KV-STALE', { stale: true, detail });
        return json(
          {
            error: 'no_images',
            src: src.key,
            label: src.label,
            hint: `${src.label}这一话的图片清单没取到（源站改版或图片接口暂时不可用），换一话或等会儿再试。`,
            // 排查用：网页上看不到，wrangler tail 里能直接读到是哪一步失败的
            detail,
          },
          404
        );
      }
      // 这两个站的「上一章/下一章」要么没有、要么是试看版，交给前端按目录顺序推
      const out = chapterPayload(src, id, { title, images }, 'MISS');
      cachePut(ck, out, CHAPTER_TTL, ctx);
      // 清单同时进 KV：下次边缘缓存过期/被逐出时，这一话不用再问源站
      kvPutChapter(env, ctx, kvKey, packChapter({ src: src.key, title, images }));
      return out;
    }

    // 走到这里说明规则里没配 chapter.images：现在四个源都配了，
    // 真掉进来就是加源时漏了规则（比静默返回空更该报警）
    await markHealth(src, 'chapter', 'source_changed', '规则里没有取图钩子');
    return json(
      {
        error: 'source_changed',
        src: src.key,
        label: src.label,
        hint: `${src.label}的取图规则不完整（缺 chapter.images），需要更新解析。`,
      },
      502
    );
  }

  // 兜底：正常不会走到（未知路径与缺 src 已在上面的分支处理完）
  return routesIndex();
  return null;
}
