/* ============================================================
   预加载：在网页脚本之前执行，只做外壳自己的事，不改网页逻辑
   - 外壳版本变化时清掉网页的「记住密码」记录（PRD §6.2）
   - 向页面暴露最小桥接：更新弹窗的按钮回调
   ============================================================ */
'use strict';

const { ipcRenderer, contextBridge } = require('electron');

let flags = {};
try { flags = ipcRenderer.sendSync('xc:boot') || {}; } catch (e) { /* 主进程未就绪时忽略 */ }

if (flags.clearLogin) {
  try {
    localStorage.removeItem('collectionLibrary.access');        // js/app.js 的 ACCESS_KEY
  } catch (e) { /* 隐私模式等异常忽略 */ }
}

try {
  contextBridge.exposeInMainWorld('xcShell', {
    /** 更新弹窗按钮：update / skip / retry / later */
    chooseUpdate(action) { ipcRenderer.send('xc:update-choice', String(action || '')); }
  });
} catch (e) { /* 重复注册等异常忽略 */ }
