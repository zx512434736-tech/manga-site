/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。
 *
 * 无障碍三件小事，都只影响键盘和读屏，不改视觉：
 *   1. 弹层当对话框：Tab 圈在弹层里、Esc 关闭、关掉后焦点回到打开它的按钮；
 *   2. 分段按钮的选中态：看得见的 .on 和读屏听的 aria-pressed 一起改；
 *   3. toast 的礼貌播报（标在模板的 #toast 上，这里不管）。
 */

import { APP } from './env.js';

/** 弹层里能接 Tab 的元素。列选择器而不是维护清单：弹层内容是内联 HTML，
 *  以后加个按钮不用回来改这里。tabindex="-1" 的容器（弹层自己）不算。 */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** 可见的可聚焦元素。display:none 的（比如分享图里那个隐藏按钮）不该接 Tab：
 *  浏览器自己的 Tab 顺序也是这么算的，抢过来就得跟着一致。 */
const focusablesIn = (box) =>
  Array.from(box.querySelectorAll(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);

/** 打开的弹层，末尾是顶层。正常只用得到一层（多层时 Esc 只关最上面那层） */
const open = [];

/* Tab / Esc 挂在 document 上而不是弹层上：弹层内容会被整体重画
 * （分享图生成完要换一份 HTML），绑在节点上的监听会随节点一起消失。 */
function onKey(e) {
  const top = open[open.length - 1];
  if (!top) return;
  if (e.key === 'Escape') {
    // 中文输入法正在选词时 Esc 是「取消输入」，别抢
    if (e.isComposing) return;
    e.preventDefault();
    // 这个 Esc 已经被弹层用掉了：别让同一按键再触发页面自己的快捷键
    // （阅读器的 Esc 是「退回目录页」，不停下来就会关掉弹层的同时退出整章）
    e.stopPropagation();
    top.close();
    return;
  }
  if (e.key !== 'Tab') return;
  const list = focusablesIn(top.mask);
  if (!list.length) { e.preventDefault(); top.mask.focus(); return; }
  const first = list[0];
  const last = list[list.length - 1];
  const cur = document.activeElement;
  // 焦点跑到弹层外（内容被重画、或用户点了地址栏又按 Tab 回来）→ 先拉回弹层
  if (!cur || !top.mask.contains(cur)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
    return;
  }
  if (e.shiftKey && cur === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && cur === last) { e.preventDefault(); first.focus(); }
}

/**
 * 把一个已经挂到 body 上的 .mask 变成对话框。
 * 关闭后焦点回到打开它的那个按钮——纯键盘用户唯一的「回到原处」线索。
 * @param {HTMLElement} mask
 * @param {{ label?: string, initial?: string, onClose?: () => void }} [opts]
 *   label 不给就取弹层里的 h3；initial 是打开时先聚焦的选择器（不给就聚焦弹层本身）
 * @returns {() => void} 关闭函数：自己 remove 遮罩、还焦点，调用方不要再 remove 一次
 */
function openDialog(mask, opts = {}) {
  const h3 = mask.querySelector('h3');
  const label = String(opts.label || (h3 && h3.textContent) || '对话框').trim();
  /** @type {HTMLElement|null} 打开前的焦点，关掉时要还回去 */
  const prev = document.activeElement;

  mask.setAttribute('role', 'dialog');
  mask.setAttribute('aria-modal', 'true');
  mask.setAttribute('aria-label', label);
  // 让弹层自己可聚焦：读屏会先念出对话框的名字，再按 Tab 进内容。
  // 直接聚焦第一个按钮（「关闭」）听着更突兀，也丢掉了「这是个什么弹层」。
  mask.tabIndex = -1;

  let done = false;
  /** @type {{ mask: HTMLElement, close: () => void }} */
  const entry = { mask, close: () => close() };
  function close() {
    if (done) return;
    done = true;
    const i = open.indexOf(entry);
    if (i >= 0) open.splice(i, 1);
    if (!open.length) {
      document.removeEventListener('keydown', onKey, true);
      if (APP) APP.removeAttribute('aria-hidden');
    }
    mask.remove();
    if (prev && prev !== document.body && document.contains(prev)) prev.focus();
    if (opts.onClose) opts.onClose();
  }

  open.push(entry);
  document.addEventListener('keydown', onKey, true);
  // 背景对读屏隐形：Tab 圈得住键盘，圈不住虚拟光标（NVDA / VoiceOver 仍能读到后面的书架）
  if (APP && open.length === 1) APP.setAttribute('aria-hidden', 'true');

  const target = (opts.initial && mask.querySelector(opts.initial)) || mask;
  /** @type {HTMLElement} */ (target).focus();
  return close;
}

/**
 * 分段按钮（.seg）的选中态：给眼睛的 .on 和给读屏的 aria-pressed 必须一起改。
 * 只改一个就会「看起来选中了、读屏说没选」，或者反过来。
 * @param {ArrayLike<Element>} buttons
 * @param {Element|null} active
 */
function setPressed(buttons, active) {
  Array.from(buttons).forEach((b) => {
    const on = b === active;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

export { openDialog, setPressed };
