/** 书架 / 阅读进度同步：单用户，KV 分区键由 SITE_TOKEN 派生。 */
import { json } from '../http.js';
import {
  SYNC_MAX_BYTES,
  cleanSyncDoc,
  mergeSyncDocs,
  syncDocEqual,
  syncStoreKey,
} from '../app.js';

/** /api/sync（GET 拉 / POST 合并提交） */
export async function handleSync({ request, url, env }) {
  /* ---------- 书架 / 进度同步 ---------- */
  if (url.pathname === '/api/sync') {
    const key = await syncStoreKey(env);
    if (!key || !env.FEED) {
      return json({ error: 'sync_unavailable', hint: '同步需要 KV 绑定和 SITE_TOKEN' }, 500);
    }

    if (request.method === 'GET') {
      const doc = await env.FEED.get(key, 'json');
      if (!doc || typeof doc !== 'object') {
        return json({ ok: true, empty: true, at: 0, shelf: [], hist: {}, gone: {} });
      }
      return json({
        ok: true,
        empty: false,
        at: doc.at || 0,
        shelf: doc.shelf || [],
        hist: doc.hist || {},
        gone: doc.gone || {},
      });
    }

    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    const raw = await request.text();
    if (new TextEncoder().encode(raw).length > SYNC_MAX_BYTES) {
      return json({ error: 'too_large', hint: '同步数据超过 256KB，先清理一下书架' }, 413);
    }
    let body = null;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: 'bad_json' }, 400);
    }

    // 先读旧文档：读不到就宁可不写，也不能拿一份可能过期的本地书架去覆盖云端
    let prev = null;
    try {
      prev = await env.FEED.get(key, 'json');
    } catch {
      return json({ error: 'sync_unavailable', hint: '这次没读到云端书架，为避免覆盖，本次没有写入。稍后再试。' }, 503);
    }

    // POST 是「合并提交」而不是整份覆盖：两台设备一前一后关页都不会丢书
    const incoming = cleanSyncDoc(body);
    const doc = cleanSyncDoc(mergeSyncDocs(prev, incoming));
    const changed = !prev || !syncDocEqual(prev, doc);
    if (changed) await env.FEED.put(key, JSON.stringify(doc));

    return json({
      ok: true,
      written: changed,
      at: (prev && prev.at) || doc.at,
      books: doc.shelf.length,
      hist: Object.keys(doc.hist).length,
      // 把合并后的结果带回去，客户端就地并进本地 —— 「推」顺带完成一次「拉」
      doc: { at: doc.at, shelf: doc.shelf, hist: doc.hist, gone: doc.gone },
    });
  }
  return null;
}
