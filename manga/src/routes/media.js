/** 图片与探测：/img 代理、/api/imgprobe 看图床状态、/api/srcprobe 试候选源。 */
import { proxyImage, probeImage } from '../imgproxy.js';
import { sourceProbe } from '../srcprobe.js';

/** /img、/api/imgprobe、/api/srcprobe */
export async function handleMedia({ request, url, env, ctx }) {
  /* ---------- 图片代理 ----------
   * 必须排在下面的 pickSource 校验之前：/img 只带 u= 不带 src，
   * 而 DEFAULT_SRC 现在是 'unknown'（未知源占位），放后面会被 src 校验拦成 bad_src，
   * 全站封面直接变占位图。 */
  if (url.pathname === '/img') {
    return await proxyImage(url, request, env, ctx);
  }

  /* ---------- 图片探测（诊断用，只有阅读器面板会调） ----------
   * 前端只知道 <img> 报了 error，看不到状态码：失败到底是图床 403、防盗链占位、
   * 还是 Worker 这侧 15s 超时，以前只能猜。这个端点只问上游「这张图现在什么情况」，
   * 用 HEAD 拿响应头，不下载整图。 */
  if (url.pathname === '/api/imgprobe') {
    return await probeImage(url, env);
  }

  /* ---------- 源站准入探测（从边缘打候选源，见 src/srcprobe.js） ---------- */
  if (url.pathname === '/api/srcprobe') {
    return await sourceProbe(url);
  }
  return null;
}
