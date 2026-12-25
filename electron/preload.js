/* ============================================================
   预加载：在网页脚本之前执行，只做外壳自己的事，不改网页逻辑
   - 外壳版本变化时清掉网页的「记住密码」记录（PRD §6.2）
   - 已有登录记录 → 续期为长期（180 天，每次启动续），并把当前
     网页版本写进 collectionLibrary.accessVersion，避免网页发版
     触发它自己的 _syncAccessVersion 清记录；没有记录不伪造
   - 向页面暴露最小桥接：更新弹窗的按钮回调
   ============================================================ */
'use strict';

const { ipcRenderer, contextBridge } = require('electron');

const ACCESS_KEY = 'collectionLibrary.access';            // js/app.js 的 ACCESS_KEY，值 {until: 时间戳}
const ACCESS_VERSION_KEY = 'collectionLibrary.accessVersion';
const LONG_TTL = 180 * 24 * 3600 * 1000;                  // 180 天；每次启动续期，实际等于"长期记住"

let flags = {};
try { flags = ipcRenderer.sendSync('xc:boot') || {}; } catch (e) { /* 主进程未就绪时忽略 */ }

if (flags.clearLogin) {
  try {
    localStorage.removeItem(ACCESS_KEY);
  } catch (e) { /* 隐私模式等异常忽略 */ }
} else if (flags.webVersion) {
  try {
    const rec = JSON.parse(localStorage.getItem(ACCESS_KEY) || 'null');
    if (rec && rec.until && rec.until > Date.now()) {
      rec.until = Date.now() + LONG_TTL;
      localStorage.setItem(ACCESS_KEY, JSON.stringify(rec));
      localStorage.setItem(ACCESS_VERSION_KEY, flags.webVersion);
    }
    /* 无记录 / 已过期：什么都不写，让网页走正常登录流程 */
  } catch (e) { /* 异常忽略 */ }
}

try {
  contextBridge.exposeInMainWorld('xcShell', {
    /** 更新弹窗按钮：update / skip / retry / later */
    chooseUpdate(action) { ipcRenderer.send('xc:update-choice', String(action || '')); },
    /** 首启加载页：重试下载界面资源 */
    bootstrapRetry() { ipcRenderer.send('xc:bootstrap-retry'); },
    /** 在线状态提示条：右侧「重试」按钮立即复核 */
    retryOnline() { ipcRenderer.send('xc:online-retry'); },

    /* ---- PRD 1.0.7 外壳菜单 / 弹窗 ---- */
    /** 关于：三版本信息 */
    aboutInfo() { return ipcRenderer.invoke('xc:about-info'); },
    /** 关于：后台检查更新（不下载），返回 {state, version} */
    aboutCheck() { return ipcRenderer.invoke('xc:about-check'); },
    /** 关于：状态行点击后再次唤起更新弹窗 */
    aboutReshow() { return ipcRenderer.invoke('xc:about-reshow'); },
    /** 配置飞书：读取已保存状态（只回 configured + appId，不回 secret） */
    feishuInfo() { return ipcRenderer.invoke('xc:feishu-info'); },
    /** 配置飞书：测试连接（不写配置） */
    feishuTest(payload) { return ipcRenderer.invoke('xc:feishu-test', payload || {}); },
    /** 配置飞书：保存（先测后存由前端把关） */
    feishuSave(payload) { return ipcRenderer.invoke('xc:feishu-save', payload || {}); },
    /** 配置飞书：清除配置 */
    feishuClear() { return ipcRenderer.invoke('xc:feishu-clear'); },
    /** 大图加载：打开即自动开始，返回 5 行快照 */
    bigimagesStart() { return ipcRenderer.invoke('xc:bigimages-start'); },
    /** 大图加载：行操作 pause / continue */
    bigimagesRow(payload) { return ipcRenderer.invoke('xc:bigimages-row', payload || {}); },
    /** 外壳 → 页面事件订阅（大图加载进度等） */
    onShellEvent(cb) {
      if (typeof cb !== 'function') return;
      ipcRenderer.on('xc:shell-event', (e, data) => { try { cb(data); } catch (err) { /* 忽略 */ } });
    },
    /** 系统浏览器打开外链（仅 https） */
    openExternal(url) { return ipcRenderer.invoke('xc:open-external', String(url || '')); }
  });
} catch (e) { /* 重复注册等异常忽略 */ }
