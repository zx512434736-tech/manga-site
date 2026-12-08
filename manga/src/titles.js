/* 搜索结果的「同名聚类」。
 *
 * 跨源搜同一部作品时，两个源的书名经常只差简繁（少年佣兵 / 少年傭兵）或标点，
 * 直接按字符串相等比较会把同一部作品拆到结果列表的两端（原来的顺序是「按源分段」，
 * 漫画1234 的全部在前、W漫画的全部在后），读者没法一眼看出哪个源更新得更多。
 *
 * 这里做四件事：
 *   1. 标题归一：全角转半角、去掉标点空格、把常见繁体字折成简体；
 *   2. 相关度打分：按标题与查询的重合程度给 0–1 分，供聚合搜索排序/过滤；
 *   3. 同名归一组，组内按最新话号从新到旧排，把「更新最多的源」顶到组首并标「最新」；
 *   4. 同一个源里标题与话号都相同的条目只留一条（源站自己重复收录，如 W漫画的
 *      584「少年佣兵」与 8662「少年傭兵」都是第280話）。
 *
 * 取舍：宁可漏合并，也不要把两部作品并到一起。繁简表只收「一简对一繁」且无歧义的
 * 字，干/乾/幹、后/後、里/裡、台/臺、只/隻 这类一字对多繁的故意不收。
 */

/* 「繁→简」对照，空格分隔。改这里请顺手在 test/titles.test.mjs 补一条断言。 */
const PAIRS =
  '傭佣 偵侦 銀银 與与 計计 劃划 機机 獨独 龍龙 劍剑 戰战 門门 學学 園园 國国 圖图 ' +
  '書书 話话 語语 說说 讀读 記记 論论 誰谁 過过 還还 這这 進进 遠远 邊边 問问 間间 ' +
  '陰阴 陽阳 險险 際际 陸陆 隊队 難难 雞鸡 鳥鸟 魚鱼 馬马 車车 長长 東东 亞亚 見见 ' +
  '讓让 愛爱 兒儿 獸兽 靈灵 島岛 風风 雲云 飛飞 醫医 師师 強强 點点 樣样 實实 對对 ' +
  '頭头 體体 開开 關关 無无 為为 將将 軍军 帶带 張张 夢梦 鄉乡 親亲 覺觉 聽听 響响 ' +
  '頁页 願愿 額额 題题 類类 顯显 驚惊 驗验 鬥斗 亂乱 爭争 爾尔 塵尘 盡尽 層层 歲岁 ' +
  '歷历 歸归 殘残 殺杀 氣气 漢汉 滿满 漸渐 灣湾 烏乌 熱热 燈灯 營营 爺爷 牆墙 獎奖 ' +
  '現现 環环 產产 畫画 異异 當当 療疗 癡痴 發发 監监 盤盘 眾众 確确 礎础 禮礼 禪禅 ' +
  '離离 種种 積积 稱称 穩稳 窮穷 競竞 筆笔 節节 範范 簡简 籃篮 紀纪 純纯 級级 紙纸 ' +
  '緊紧 線线 練练 總总 績绩 繼继 續续 罷罢 羅罗 義义 習习 聖圣 聞闻 聯联 聲声 職职 ' +
  '脫脱 腦脑 臉脸 臨临 舉举 舊旧 艦舰 藝艺 藥药 蘇苏 蘭兰 處处 號号 蟲虫 術术 衛卫 ' +
  '裝装 複复 觀观 規规 視视 覽览 觸触 訂订 訊讯 討讨 訓训 託托 訪访 設设 許许 訴诉 ' +
  '診诊 詞词 試试 詩诗 詳详 認认 誕诞 誠诚 誌志 誤误 課课 調调 談谈 請请 諾诺 謀谋 ' +
  '講讲 謝谢 證证 識识 譯译 護护 變变 讚赞 貝贝 負负 財财 責责 貴贵 買买 費费 資资 ' +
  '賊贼 賞赏 質质 購购 賽赛 贊赞 贈赠 趕赶 趙赵 趨趋 跡迹 踐践 蹤踪 躍跃 軀躯 輔辅 ' +
  '輕轻 載载 較较 輛辆 輪轮 輸输 轉转 轟轰 辦办 農农 迴回 週周 遊游 運运 達达 違违 ' +
  '遙遥 適适 選选 遺遗 遷迁 鄰邻 鄭郑 釋释 針针 鈴铃 鉛铅 銅铜 鋼钢 錄录 錢钱 錦锦 ' +
  '鍾钟 鐘钟 鐵铁 閃闪 閉闭 閒闲 閱阅 闊阔 陣阵 階阶 隨随 隱隐 雖虽 雙双 雜杂 霧雾 ' +
  '靜静 頂顶 項项 順顺 須须 頓顿 領领 頻频 顆颗 顧顾 飯饭 飲饮 養养 餓饿 館馆 駐驻 ' +
  '騎骑 騰腾 驅驱 髒脏 鬧闹 鬱郁 麗丽 黨党 齒齿';

const FOLD = Object.create(null);
for (const p of PAIRS.split(' ')) {
  // 防御：写错的条目（长度不是 2）直接跳过，不要让一个笔误把标题折成别的东西
  if (p.length === 2) FOLD[p[0]] = p[1];
}

/** 标题归一：全角转半角、去标点空格、小写、繁折简、去掉「之/的」这类可有可无的虚字。 */
function normTitle(s) {
  const t = String(s == null ? '' : s)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
  if (!t) return '';
  let out = '';
  for (const ch of t) out += FOLD[ch] || ch;
  /* 「斗破苍穹之药老传奇」「斗破苍穹·药老传奇」是同一部：标点去掉后还差一个「之」。
   * 只去这两个虚字，不动实词——去多了会把「龙王」并进「龙王传说」。 */
  return out.replace(/[之的]/g, '');
}

/** 最长公共子串长度（必须连续）。a/b 都已归一，长度上限是标题长度，O(n·m) 够用。 */
function lcs(a, b) {
  if (!a || !b) return 0;
  let best = 0;
  let prev = new Array(b.length + 1).fill(0);
  let cur = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : 0;
      if (cur[j] > best) best = cur[j];
    }
    const t = prev;
    prev = cur;
    cur = t;
  }
  return best;
}

/** 查询与标题的相关度，0–1。0 表示「一个字都不重合」。
 *
 * 源站搜索普遍偏宽（W漫画会凑满 24 条），搜「海贼王」也会带出「我的种马」这类
 * 只因站内标签命中的条目。这里只做一件最保守的事：按标题重合程度打分，
 * 让真正同名的排前面、字面无关的沉底（或按调用方的规则丢弃）。
 *
 *   海贼王 / 海贼王                → 1
 *   海贼王 / 海贼王剧场版 红发歌姬  → 0.64（包含查询，但多出的字越多越低）
 *   海贼王 / 海贼王X七龙珠          → 0.66
 *   猎人   / 全职猎人              → 0.7（标题是查询的一部分）
 *   海贼王 / CROWS海贼版           → 0.4（只重合「海贼」两个字）
 *   海贼王 / 我的种马              → 0
 *
 * 只按字面，不做别名——「one piece」搜不到「海贼王」是已知且接受的代价：
 * 那种情况所有条目都接近 0 分，调用方会整体不过滤（见 FILTER_TRIGGER）。 */
function relevance(q, title) {
  const a = normTitle(q);
  const b = normTitle(title);
  if (!a || !b) return 0;
  if (b === a) return 1;
  if (b.includes(a)) return 0.85 - (0.3 * (b.length - a.length)) / b.length;
  if (a.includes(b)) return 0.7;
  return (lcs(a, b) / a.length) * 0.6;
}

/* 判定「算搜索结果」的地板分，以及「可以开始过滤」的前提。
 *
 * 地板取 0.3：只重合一个虚字（搜「星甲魂将传」带出的「星武神诀」，1/5 字符 → 0.12）
 * 落在下面；而日文/繁体标题的字面重合（「進擊的巨人」对「进击的巨人」→ 0.36）留在上面。
 *
 * 前提取 2：至少两条过线才敢丢，否则原样返回。用英文名/别名搜时所有标题都接近 0 分，
 * 这时候如果照过滤就会变成「没搜到」——那会被理解成源站挂了，比多几条无关结果糟得多。 */
const RELEVANT_FLOOR = 0.3;
const FILTER_TRIGGER = 2;

/* 话号上限，用来表示「已经完结」：「最终话」比任何具体话号都新。 */
const END_RANK = 1e6;

/** 从「最新话」文案里取一个可比较的序号；取不到返回 null。
 *
 *  第280话 → 280      第280話 → 280
 *  [第3季] 第235话 - 裂纹扩散2 → 235（取最后一个「第N话」，不是第一个）
 *  VOL03 / vol_05 → 3 / 5      全一卷 → 1
 *  最终话 / 完结 → END_RANK     待浏览 / 后续 / 番外 → null（不参与排序）
 */
function chapRank(latest) {
  const t = String(latest == null ? '' : latest);
  if (!t) return null;
  const hits = [...t.matchAll(/第\s*([0-9]+(?:\.[0-9]+)?)\s*[话話回章集卷]/g)];
  if (hits.length) return Number(hits[hits.length - 1][1]);
  if (/最終話|最终话|完[结結]/.test(t)) return END_RANK;
  if (/全\s*一\s*[卷話话]/.test(t)) return 1;
  const n = /([0-9]+)/.exec(t);
  return n ? Number(n[1]) : null;
}

/**
 * 把聚合搜索的 items 重排成「同名相邻、组内最新在前」。
 * 组与组之间保持「该标题第一次出现的位次」，也就是各源自己的相关度顺序不被搅乱。
 * @param {Array} items 已带 src / label 的条目
 */
function clusterByTitle(items) {
  const groups = new Map();
  const order = [];
  let anon = 0;

  (items || []).forEach((it, i) => {
    // 没有标题的（极少）各自成组，不参与合并
    const key = normTitle(it.title) || '\u0000' + anon++;
    let g = groups.get(key);
    if (!g) {
      g = { rows: [] };
      groups.set(key, g);
      order.push(g);
    }
    g.rows.push({ it, i, rank: chapRank(it.latest) });
  });

  const out = [];
  for (const g of order) {
    // 同源 + 同话号 = 源站自己重复收录，留先出现的那条
    const seen = new Set();
    const rows = g.rows.filter((r) => {
      if (r.rank == null) return true;
      const k = r.it.src + '|' + r.rank;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    rows.sort((a, b) => {
      if (a.rank == null && b.rank == null) return a.i - b.i;
      if (a.rank == null) return 1; // 没有话号的（待浏览/后续）排在组尾
      if (b.rank == null) return -1;
      return b.rank - a.rank || a.i - b.i;
    });

    const list = rows.map((r) => r.it);
    // 只有「确实存在一个源更新更多」才标最新；并列不标，免得看着像另一部更好
    if (rows.length > 1 && rows[0].rank != null && rows[1].rank != null && rows[0].rank > rows[1].rank) {
      list[0] = { ...list[0], pick: true };
    }
    out.push(...list);
  }
  return out;
}

export { normTitle, relevance, lcs, chapRank, clusterByTitle, FOLD, END_RANK, RELEVANT_FLOOR, FILTER_TRIGGER };
