/* ============================================================
   窗口尺寸/位置记忆：存 data\config.json 的 window 字段
   ============================================================ */
'use strict';

const { screen } = require('electron');
const C = require('./config');

/** 保存的边框是否还能落在某块屏幕上（拔掉副屏/改分辨率后不能把窗口放到看不见的地方） */
function visibleOn(b) {
  if (!b || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return false;
  if (b.width < 200 || b.height < 200) return false;
  const x = Number.isFinite(b.x) ? b.x : 0;
  const y = Number.isFinite(b.y) ? b.y : 0;
  return screen.getAllDisplays().some(d => {
    const w = d.workArea;
    const ix = Math.max(0, Math.min(x + b.width, w.x + w.width) - Math.max(x, w.x));
    const iy = Math.max(0, Math.min(y + b.height, w.y + w.height) - Math.max(y, w.y));
    return ix >= 120 && iy >= 80;   // 至少露出一块可点的区域
  });
}

function loadState(cfg) {
  const w = (cfg && cfg.window) || {};
  const b = { x: w.x, y: w.y, width: w.width, height: w.height, maximized: !!w.maximized };
  if (!visibleOn(b)) {
    b.width = C.WINDOW.width;
    b.height = C.WINDOW.height;
    delete b.x; delete b.y;             // 交给 Electron 居中
    b.maximized = false;
  }
  b.width = Math.max(b.width, C.WINDOW.minWidth);
  b.height = Math.max(b.height, C.WINDOW.minHeight);
  return b;
}

/** 记住窗口状态：resize/move 去抖 500ms 写一次；最大化时记录还原后的边框 */
function attach(win, save) {
  let timer = null;
  const snapshot = () => {
    if (!win || win.isDestroyed()) return;   // 定时器可能在窗口销毁后才触发：跳过写状态
    try {
      const maximized = win.isMaximized();
      const b = maximized ? win.getNormalBounds() : win.getBounds();
      save({ x: b.x, y: b.y, width: b.width, height: b.height, maximized });
    } catch (e) { /* 窗口已销毁：不再写状态 */ }
  };
  const debounced = () => {
    clearTimeout(timer);
    timer = setTimeout(snapshot, 500);
  };
  win.on('resize', debounced);
  win.on('move', debounced);
  win.on('close', () => { clearTimeout(timer); snapshot(); });
}

module.exports = { loadState, attach, visibleOn };
