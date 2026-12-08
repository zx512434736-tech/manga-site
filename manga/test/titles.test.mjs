// 搜索结果同名聚类的单测。
// 这段逻辑决定「同一部作品在不同源的结果是否相邻、哪个源被标最新」，错一次读者就会
// 点错源，所以每条规则都锁一个断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { normTitle, relevance, lcs, chapRank, clusterByTitle, END_RANK } from '../src/titles.js';

test('normTitle：简繁折叠（少年佣兵 / 少年傭兵）', () => {
  assert.equal(normTitle('少年傭兵'), normTitle('少年佣兵'));
  assert.equal(normTitle('少年佣兵'), '少年佣兵');
});

test('normTitle：全角、大小写、标点空格都不参与比较', () => {
  assert.equal(normTitle('Ｆａｔｅ／ｚｅｒｏ'), normTitle('fate/zero'));
  assert.equal(normTitle('少年 READOM'), normTitle('少年readom'));
  assert.equal(normTitle('「少年」佣兵！'), normTitle('少年佣兵'));
  assert.equal(normTitle('VOL03'), normTitle('vol03'));
});

test('normTitle：只差一个「之/的」也算同名', () => {
  assert.equal(normTitle('斗破苍穹·药老传奇'), normTitle('斗破苍穹之药老传奇'));
  assert.equal(normTitle('火影忍者之疾风传'), normTitle('火影忍者 疾风传'));
});

test('normTitle：形近但不同的字不折叠（宁可漏合并，不能误并）', () => {
  assert.notEqual(normTitle('少年佣兵'), normTitle('少年骑兵'));
  assert.notEqual(normTitle('龙王'), normTitle('龙王传说'));
  // 一字对多繁的（干/乾/幹 等）故意不收，折叠后应当仍有差别
  assert.notEqual(normTitle('干物妹'), normTitle('乾物妹'));
});

test('normTitle：空标题返回空串（不参与合并）', () => {
  assert.equal(normTitle(''), '');
  assert.equal(normTitle(null), '');
  assert.equal(normTitle('  ...  '), '');
});

test('chapRank：常见「最新话」文案', () => {
  assert.equal(chapRank('第280话'), 280);
  assert.equal(chapRank('第280話'), 280);
  assert.equal(chapRank('第09话 沼泽歌声2'), 9);
  assert.equal(chapRank('第04卷'), 4);
  assert.equal(chapRank('VOL03'), 3);
  assert.equal(chapRank('vol_05'), 5);
  assert.equal(chapRank('全一卷'), 1);
});

test('chapRank：多段话号取最后一个（季 + 话）', () => {
  assert.equal(chapRank('[第3季] 第235话 - 裂纹扩散2'), 235);
});

test('chapRank：完结类排在所有具体话号之前', () => {
  assert.equal(chapRank('最终话'), END_RANK);
  assert.equal(chapRank('最終話'), END_RANK);
  assert.equal(chapRank('完结'), END_RANK);
  assert.ok(chapRank('最终话') > chapRank('第280话'));
});

test('chapRank：拿不到序号返回 null', () => {
  assert.equal(chapRank('待浏览'), null);
  assert.equal(chapRank('后续'), null);
  assert.equal(chapRank('番外'), null);
  assert.equal(chapRank(''), null);
  assert.equal(chapRank(null), null);
});

test('clusterByTitle：同一部作品跨源相邻，组内最新在前并标 pick', () => {
  // 取自线上真实搜索「少年佣兵」：三源混排，其中 W漫画 自己还重复收录了两条
  const items = [
    { src: 'wmh1234', label: '漫画1234', id: '22081', title: '少年佣兵', latest: '第260话' },
    { src: 'wmh1234', label: '漫画1234', id: '2', title: '神奇女侠海克提亚誓约', latest: '待浏览' },
    { src: 'wmh1234', label: '漫画1234', id: '3', title: '纳命来吧！', latest: '第11话' },
    { src: 'wmanhua', label: 'W漫画', id: '584', title: '少年佣兵', latest: '第280話' },
    { src: 'wmanhua', label: 'W漫画', id: '8662', title: '少年傭兵', latest: '第280話' },
    { src: 'wmanhua', label: 'W漫画', id: '9', title: '少年READOM', latest: '第04卷' },
  ];
  const out = clusterByTitle(items);

  // 同名的两条被收到最前面，且相邻（8662 与 584 同源同话号，被当成重复收录去掉）
  assert.deepEqual(out.slice(0, 2).map((c) => c.id), ['584', '22081']);
  // 更新更多的那条排组首并标 pick；其余不标
  assert.equal(out[0].pick, true);
  assert.equal(out[1].pick, undefined);
  // 组与组之间保持原标题第一次出现的位次
  assert.deepEqual(out.slice(2).map((c) => c.id), ['2', '3', '9']);
  // 原文没被改写
  assert.equal(out[0].latest, '第280話');
  assert.equal(out[1].title, '少年佣兵');
});

test('clusterByTitle：话号并列时不标 pick（避免误导演示「这边更好」）', () => {
  const out = clusterByTitle([
    { src: 'wmh1234', id: '1', title: '少年佣兵', latest: '第280话' },
    { src: 'wmanhua', id: '2', title: '少年傭兵', latest: '第280話' },
  ]);
  assert.equal(out.length, 2);
  assert.equal(out[0].pick, undefined);
  assert.equal(out[1].pick, undefined);
});

test('clusterByTitle：同源同话号只留一条（源站重复收录）', () => {
  const out = clusterByTitle([
    { src: 'wmanhua', id: '584', title: '少年佣兵', latest: '第280話' },
    { src: 'wmanhua', id: '8662', title: '少年傭兵', latest: '第280話' },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['584']);
});

test('clusterByTitle：同源但话号不同都保留（可能是不同版本）', () => {
  const out = clusterByTitle([
    { src: 'wmanhua', id: 'a', title: '少年佣兵', latest: '第280話' },
    { src: 'wmanhua', id: 'b', title: '少年傭兵', latest: '第200話' },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['a', 'b']);
});

test('clusterByTitle：没有话号的排组尾，组内原序不变', () => {
  const out = clusterByTitle([
    { src: 'a', id: '1', title: 'X', latest: '后续' },
    { src: 'b', id: '2', title: 'X', latest: '第5话' },
    { src: 'c', id: '3', title: 'X', latest: '待浏览' },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['2', '1', '3']);
  // 对手没有话号（待浏览/后续）就无从比较，不标「最新」
  assert.equal(out[0].pick, undefined);
});

test('clusterByTitle：没有标题的各自成组，不会被并到一起', () => {
  const out = clusterByTitle([
    { src: 'a', id: '1', title: '', latest: '第1话' },
    { src: 'b', id: '2', title: '', latest: '第2话' },
  ]);
  assert.deepEqual(out.map((c) => c.id), ['1', '2']);
});

test('clusterByTitle：空输入与单条输入不炸', () => {
  assert.deepEqual(clusterByTitle([]), []);
  const one = [{ src: 'a', id: '1', title: '少年佣兵', latest: '第1话' }];
  assert.deepEqual(clusterByTitle(one), one);
});

/* ---------------- 相关度打分 ---------------- */

test('lcs：只认连续重合的子串', () => {
  assert.equal(lcs('海贼王', '海贼王'), 3);
  assert.equal(lcs('海贼王', 'CROWS海贼版'), 2); // 只有「海贼」连续
  assert.equal(lcs('海贼王', '我的种马'), 0);
  assert.equal(lcs('', '海贼王'), 0);
  assert.equal(lcs('abcabc', 'abc'), 3);
});

test('relevance：完全相同给满分，标点简繁不影响', () => {
  assert.equal(relevance('海贼王', '海贼王'), 1);
  assert.equal(relevance('海贼王', '海賊王'), 1);
  assert.equal(relevance('「海贼王」', '海贼王'), 1);
  assert.equal(relevance('fate/zero', 'Ｆａｔｅ／ＺＥＲＯ'), 1);
});

test('relevance：包含查询但多出字，越短分越高（剧场版系列排在正片之后）', () => {
  const exact = relevance('海贼王', '海贼王');
  const sub = relevance('海贼王', '海贼王剧场版 红发歌姬');
  const vs = relevance('海贼王', '海贼王X七龙珠');
  assert.ok(sub < exact && sub > 0.5, `剧场版应落在 0.5–1 之间，实际 ${sub}`);
  assert.ok(vs > sub, '「海贼王X七龙珠」比剧场版短，应更靠前');
});

test('relevance：查询包含标题（「猎人」能搜到「全职猎人」）', () => {
  assert.equal(relevance('全职猎人', '猎人'), 0.7);
});

test('relevance：只重合两个字时给低分，但不为 0', () => {
  const s = relevance('海贼王', 'CROWS海贼版');
  assert.ok(s > 0 && s < 0.5, `实际 ${s}`);
});

test('relevance：字面无关一律 0（线上真实噪声条目）', () => {
  for (const junk of ['我的种马', '家养闷油瓶', '绝世开挂驯兽师', '痴汉男', '因为爱着你', '十字魔法少年']) {
    assert.equal(relevance('海贼王', junk), 0, junk + ' 不该得分');
  }
});

test('relevance：空查询/空标题不炸', () => {
  assert.equal(relevance('', '海贼王'), 0);
  assert.equal(relevance('海贼王', ''), 0);
  assert.equal(relevance(null, null), 0);
});
