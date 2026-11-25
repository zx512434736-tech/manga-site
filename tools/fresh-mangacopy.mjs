// 拷贝漫画：抽样热门作品详情页的「最後更新」，判断更新活跃度
const PROBE = 'https://manga-probe.pages.dev/?u=';
const UA = encodeURIComponent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
const KWS = ['海贼', '火影', '咒术', '进击', '间谍过家家', '链锯', '芙莉莲', '一拳超人', '灌篮', '龙珠', '葬送', '鬼灭', '排球', '我的英雄', '蓝色监狱'];
const enc = s => encodeURIComponent(s);
const grab = async url => (await fetch(PROBE + enc(url) + '&ua=' + UA, { headers: {} })).text();

const paths = [];
for (const kw of KWS) {
  const api = `https://www.mangacopy.com/api/kb/web/searchcl/comics?platform=2&limit=6&offset=0&q_type=name&q=${enc(kw)}`;
  const t = await grab(api);
  try {
    const j = JSON.parse(t);
    for (const it of j.results.list || []) {
      if (!paths.find(p => p.w === it.path_word)) paths.push({ w: it.path_word, n: it.name, pop: it.popular });
    }
  } catch { console.log('搜索失败', kw, t.slice(0, 80)); }
}
console.log('候选', paths.length);
const rows = [];
for (const p of paths.slice(0, 30)) {
  const t = await grab(`https://www.mangacopy.com/comic/${p.w}`);
  const d = (t.match(/最後更新：<\/span>\s*<span[^>]*>([\d-]+)</) || [])[1] || (t.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  rows.push({ 名称: p.n, 最后更新: d, 热度: p.pop });
}
rows.sort((a, b) => (b.最后更新 || '').localeCompare(a.最后更新 || ''));
console.table(rows);
const now = Date.now();
const stat = { 今天: 0, '近3天': 0, '近7天': 0, '近30天': 0, 更早: 0, 无: 0 };
for (const r of rows) {
  if (!r.最后更新) { stat['无']++; continue; }
  const days = (now - new Date(r.最后更新 + 'T00:00:00+08:00').getTime()) / 86400000;
  if (days < 1) stat['今天']++;
  else if (days < 3) stat['近3天']++;
  else if (days < 7) stat['近7天']++;
  else if (days < 30) stat['近30天']++;
  else stat['更早']++;
}
console.log('分布', JSON.stringify(stat));
