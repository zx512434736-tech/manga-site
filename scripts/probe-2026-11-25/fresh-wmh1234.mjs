// 漫画1234：从「最新更新」页取前 N 部，逐部看详情页的「X 更新」日期
const UA = 'Mozilla/5.0 (Linux; Android 12; Pixel 5) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36';
const N = 20;

const r0 = await fetch('https://m.wmh1234.com/custom/update', { headers: { 'user-agent': UA } });
const home = await r0.text();
const ids = [...new Set([...home.matchAll(/href="\/comic\/(\d+)\.html"/g)].map(m => m[1]))].slice(0, N);
console.log('取到漫画', ids.length, '部');

const rows = [];
for (const id of ids) {
  try {
    const r = await fetch(`https://m.wmh1234.com/comic/${id}.html`, { headers: { 'user-agent': UA } });
    const t = await r.text();
    const title = (t.match(/id="mintWorkTitle">([^<]+)</) || [])[1] || '';
    const upd = (t.match(/(\d{2}-\d{2})\s*更新/) || [])[1] || '';
    const last = (t.match(/最新：([^<]+)</) || [])[1] || '';
    rows.push({ id, title, upd, last });
  } catch (e) {
    rows.push({ id, err: e.message });
  }
}
console.table(rows);
const days = {};
for (const x of rows) if (x.upd) days[x.upd] = (days[x.upd] || 0) + 1;
console.log('按更新日期:', JSON.stringify(days));
