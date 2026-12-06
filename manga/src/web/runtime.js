/* 前端模块之一：由 src/page.html 的单体脚本拆分而来（2026-12-06），逻辑保持原样。
 * 构建见 tools/build-page.mjs，模块地图见 docs/NOTES.md。 */


/** 跨模块共享的少量可变状态。
 * 阅读器会往这里挂一个清理函数，路由切换时取出来执行；用对象包一层是为了让
 * ES 模块的 live binding 在打包成单文件 IIFE 后依然可靠。 */
export const runtime = { cleanup: null };

