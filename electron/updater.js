/* ============================================================
   通道 A：外壳更新（PRD §4.1 / §4.5）
   - 启动后后台检查（electron-updater + github provider），不阻塞首屏
   - 有新版：向页面注入外壳自有的弹窗（改版要点取同 Release 的 shell.json）
     【更新】→ 后台下载带进度 → 静默安装并自动拉起；【跳过】只记本次启动
   - 失败：弹窗里可重试，保持当前版本可用
   - 装完后由外壳版本变化清理「记住密码」（preload 负责），资源包更新不清
   开发模拟：XC_FAKE_UPDATE=1 走同一套弹窗/进度代码，不触碰真实更新器
   ============================================================ */
'use strict';

const { app, ipcMain } = require('electron');
const C = require('./config');
const P = require('./paths');

const FAKE = process.env.XC_FAKE_UPDATE === '1';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let win = null;
let skipped = false;
let busy = false;
let wiredAuto = false;
let ipcWired = false;
let fakeState = 'idle';
let promptVisible = false;
const promptListeners = new Set();
/* PRD 1.0.7 §3.2：【关于】弹窗的更新检查状态（只检查、不下载） */
let lastUpdateVersion = '';      // 最近一次发现的可用版本（供关于弹窗行点击再次唤起）
let aboutResolve = null;         // 当前关于检查的 { promise, resolve }（复用同一次请求，不并发）
let aboutTimer = null;
/* PRD §3.2：检查超时上限 15 秒；未打包构建可用 XC_ABOUT_TIMEOUT_MS 覆写（仅测试注入） */
const ABOUT_TIMEOUT_MS = (!app.isPackaged && Number(process.env.XC_ABOUT_TIMEOUT_MS) > 0)
  ? Math.min(Number(process.env.XC_ABOUT_TIMEOUT_MS), 60000)
  : 15000;

/* 更新弹窗可见性：在线提示条据此避让（弹窗优先，不叠加显示）。
   返回 Promise：等提示条隐藏/恢复完成后再继续，保证弹窗与提示条不会同时在 DOM 里 */
function setPromptVisible(v) {
  v = !!v;
  if (promptVisible === v) return Promise.resolve();
  promptVisible = v;
  const pending = [];
  for (const fn of promptListeners) {
    try { pending.push(Promise.resolve(fn(v))); } catch (e) { /* 忽略监听器异常 */ }
  }
  return Promise.all(pending).catch(() => {});
}

/* 注入的弹窗外壳：不依赖网页样式，全部内联；样式用 CSSOM 赋值，天然不受 CSP 限制 */
const UI_JS = String.raw`(function () {
  if (window.__xcUpdate) return true;
  var mask = document.createElement('div');
  mask.className = 'xc-upd-mask';
  mask.style.position = 'fixed';
  mask.style.inset = '0';
  mask.style.top = '32px';            /* PRD 1.0.7 §2.1 修订 1：蒙层只覆盖内容区，不盖系统标题栏 */
  mask.style.zIndex = '2147483600';
  mask.style.background = 'rgba(34,41,51,.28)';
  mask.style.display = 'flex';
  mask.style.alignItems = 'center';
  mask.style.justifyContent = 'center';
  mask.style.fontFamily = '"PingFang SC","Microsoft YaHei",system-ui,sans-serif';

  var card = document.createElement('div');
  card.style.width = '420px';
  card.style.maxWidth = 'calc(100vw - 48px)';
  card.style.boxSizing = 'border-box';
  card.style.background = '#FAFBFD';
  card.style.borderRadius = '24px';
  card.style.padding = '26px 28px 22px';
  card.style.boxShadow = 'inset 0 0 0 1px #fff, 0 24px 64px rgba(45,50,57,.18)';

  var title = document.createElement('div');
  title.textContent = '发现新版本';
  title.style.cssText = 'font-size:18px;font-weight:600;color:#222933;line-height:1.5';

  var ver = document.createElement('div');
  ver.style.cssText = 'margin:4px 0 14px;font-size:13px;color:#626D80';

  var notes = document.createElement('div');
  notes.style.cssText = 'font-size:13px;line-height:1.8;color:#4A5468;max-height:200px;overflow:auto';

  var progWrap = document.createElement('div');
  progWrap.style.cssText = 'display:none;margin-top:14px';
  var bar = document.createElement('div');
  bar.style.cssText = 'height:6px;border-radius:3px;background:#EEF0F6;overflow:hidden';
  var fill = document.createElement('div');
  fill.style.cssText = 'height:100%;width:0;background:#222933;transition:width .2s';
  bar.appendChild(fill);
  var progText = document.createElement('div');
  progText.style.cssText = 'margin-top:8px;font-size:12px;color:#626D80';
  progWrap.appendChild(bar);
  progWrap.appendChild(progText);

  var err = document.createElement('div');
  err.style.cssText = 'display:none;margin-top:12px;font-size:12px;color:#D14B4B';

  var foot = document.createElement('div');
  foot.style.cssText = 'display:flex;justify-content:flex-end;gap:10px;margin-top:20px';

  function mkBtn(label, primary) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.style.cssText = primary
      ? 'appearance:none;border:0;border-radius:12px;padding:9px 18px;font-size:13px;font-weight:500;color:#fff;background:#222933;cursor:pointer;font-family:inherit'
      : 'appearance:none;border:1px solid #D9DEE7;border-radius:12px;padding:9px 18px;font-size:13px;color:#4A5468;background:transparent;cursor:pointer;font-family:inherit';
    return b;
  }
  var skip = mkBtn('跳过', false);
  var go = mkBtn('更新', true);
  go.className = 'xc-upd-primary';
  skip.onclick = function () { try { window.xcShell.chooseUpdate('skip'); } catch (e) {} };
  go.onclick = function () { try { window.xcShell.chooseUpdate('update'); } catch (e) {} };

  foot.appendChild(skip);
  foot.appendChild(go);
  card.appendChild(title);
  card.appendChild(ver);
  card.appendChild(notes);
  card.appendChild(progWrap);
  card.appendChild(err);
  card.appendChild(foot);
  mask.appendChild(card);

  function mount() { if (!mask.isConnected) document.body.appendChild(mask); }
  function hide() { if (mask.isConnected) mask.remove(); }

  window.__xcUpdate = {
    show: function (info) {
      title.textContent = info.title || '发现新版本';
      ver.textContent = (info.version ? 'v' + String(info.version).replace(/^v/i, '') + ' · ' : '') + (info.subtitle || '应用外壳');
      notes.innerHTML = '';
      (info.notes || []).forEach(function (n) {
        var d = document.createElement('div');
        d.textContent = '· ' + n;
        notes.appendChild(d);
      });
      notes.style.display = (info.notes && info.notes.length) ? 'block' : 'none';
      progWrap.style.display = 'none';
      err.style.display = 'none';
      foot.style.display = 'flex';
      skip.style.display = '';
      skip.textContent = '跳过';
      go.style.display = '';
      go.textContent = '更新';
      mount();
    },
    progress: function (p, label) {
      progWrap.style.display = 'block';
      foot.style.display = 'none';
      fill.style.width = Math.max(1, Math.min(100, p)) + '%';
      progText.textContent = (label || '正在下载') + ' ' + Math.round(p) + '%';
    },
    installing: function () {
      progWrap.style.display = 'block';
      foot.style.display = 'none';
      fill.style.width = '100%';
      progText.textContent = '正在安装，应用即将重启…';
      mount();
    },
    fail: function (msg) {
      progWrap.style.display = 'none';
      err.style.display = 'block';
      err.textContent = msg || '下载失败，请重试';
      foot.style.display = 'flex';
      skip.style.display = '';
      skip.textContent = '稍后';
      go.style.display = '';
      go.textContent = '重试';
    },
    close: hide,
    visible: function () { return mask.isConnected; }
  };
  return true;
})();`;

function alive() {
  return !!(win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed());
}

function inject() {
  if (!alive()) return Promise.resolve(false);
  return win.webContents.executeJavaScript(UI_JS, true).catch(() => false);
}

function call(fn) {
  if (!alive()) return Promise.resolve();
  const args = Array.prototype.slice.call(arguments, 1)
    .map(a => JSON.stringify(a === undefined ? null : a)).join(',');
  return win.webContents.executeJavaScript('window.__xcUpdate && window.__xcUpdate.' + fn + '(' + args + ')')
    .catch(() => {});
}

async function notesFor(version) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    const r = await fetch(C.SHELL_MANIFEST_URL, { cache: 'no-store', signal: ac.signal });
    clearTimeout(timer);
    if (!r.ok) return [];
    const j = await r.json();
    if (String(j.version).replace(/^v/i, '') !== String(version).replace(/^v/i, '')) return [];
    return Array.isArray(j.notes) ? j.notes : [];
  } catch (e) {
    P.log('shell.json 读取失败：' + (e && e.message));
    return [];
  }
}

async function showPrompt(version, opts) {
  /* PRD 1.0.7 §3.2：启动检查的更新弹窗已显示时不重复弹出；
     【关于】行点击再次唤起（force）不受「本次已跳过」限制 */
  const force = !!(opts && opts.force);
  if (promptVisible) {
    P.log('外壳更新 ' + version + ' 弹窗已显示，不重复弹出');
    return;
  }
  if (skipped && !force) {
    P.log('外壳更新 ' + version + ' 本次已跳过，不再提示');
    return;
  }
  const notes = await notesFor(version);
  await setPromptVisible(true);      // 先让提示条隐藏，再注入弹窗（不叠加）
  await inject();
  await call('show', { title: '发现新版本', version, subtitle: '应用外壳', notes });
  P.log('外壳更新可用：' + version + '（改版要点 ' + notes.length + ' 条）');
}

async function onChoice(action) {
  if (!action) return;
  if (action === 'skip' || action === 'later') {
    skipped = true;
    await call('close');
    await setPromptVisible(false);
    P.log('用户跳过外壳更新（仅本次启动）');
    return;
  }
  if (busy) return;
  busy = true;

  if (FAKE) {
    fakeRun();
    return;
  }

  const { autoUpdater } = require('electron-updater');
  call('progress', 1, '正在下载');
  autoUpdater.downloadUpdate().catch(err => {
    busy = false;
    P.log('外壳更新下载失败：' + (err && err.message));
    call('fail', '下载失败：' + (err && err.message || err));
  });
}

async function fakeRun() {
  try {
    for (const p of [12, 46, 78, 100]) {
      call('progress', p, '正在下载');
      await sleep(250);
    }
    call('installing');
    fakeState = 'installing';
  } finally {
    busy = false;
  }
}

/* ================= PRD 1.0.7 §3.2：【关于】弹窗的更新检查 ================= */

/** 结束一次关于检查（超时 / 结果事件都会走这里，幂等） */
function settleAbout(state, version) {
  if (aboutTimer) { clearTimeout(aboutTimer); aboutTimer = null; }
  const r = aboutResolve;
  aboutResolve = null;
  /* aboutResolve 存的是 { promise, resolve } 包装对象（见 checkForUpdatesNow），
     不是函数本身；1.0.7 误写成 r(...) 导致超时/结果事件时主进程抛 TypeError 崩溃 */
  if (r && typeof r.resolve === 'function') r.resolve({ state: state || 'failed', version: version || '' });
}

/** 共享一次 checkForUpdates（启动检查与关于检查不并发） */
let sharedCheck = null;
function startCheck() {
  const { autoUpdater } = require('electron-updater');
  wireAuto(autoUpdater);
  if (!sharedCheck) {
    sharedCheck = Promise.resolve(autoUpdater.checkForUpdates())
      .catch(err => { settleAbout('failed'); P.log('外壳更新检查失败：' + (err && err.message)); })
      .finally(() => { sharedCheck = null; });
  }
  return sharedCheck;
}

/**
 * 【关于】弹窗打开时触发：只检查、不下载；15 秒超时；
 * 同一次检查进行中则复用结果（不并发）。
 * 返回 { state: 'checking'|'latest'|'available'|'failed', version }
 */
function checkForUpdatesNow() {
  /* 测试注入（仅未打包构建）：XC_ABOUT_FAKE=latest|available|fail */
  if (!app.isPackaged) {
    const st = String(process.env.XC_ABOUT_FAKE || '');
    if (st === 'latest') return Promise.resolve({ state: 'latest' });
    if (st === 'available') {
      const v = process.env.XC_ABOUT_VERSION || '0.0.0';
      lastUpdateVersion = v;
      return Promise.resolve({ state: 'available', version: v });
    }
    if (st === 'fail') return Promise.resolve({ state: 'failed' });
  }
  if (aboutResolve) return aboutResolve.promise;   // 复用同一次检查
  const entry = {};
  entry.promise = new Promise(resolve => { entry.resolve = resolve; });
  aboutResolve = entry;
  aboutTimer = setTimeout(() => settleAbout('failed'), ABOUT_TIMEOUT_MS);
  try {
    startCheck();
  } catch (e) {
    settleAbout('failed');
  }
  return entry.promise;
}

/** 【关于】状态行点击：重新唤起更新弹窗（跳过「本次已跳过」限制） */
async function reshowUpdatePrompt() {
  if (!lastUpdateVersion) return false;
  await showPrompt(lastUpdateVersion, { force: true });
  return true;
}

function wireAuto(autoUpdater) {
  if (wiredAuto) return;
  wiredAuto = true;
  autoUpdater.logger = {
    info: s => P.log('[updater] ' + s),
    warn: s => P.log('[updater] ' + s),
    error: s => P.log('[updater] ' + s),
    debug: () => {}
  };
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;

  autoUpdater.on('update-available', info => {
    const v = (info && info.version) || '';
    if (v) lastUpdateVersion = v;
    /* 启动检查弹窗已显示时不重复弹出，只记录版本供【关于】状态行使用 */
    showPrompt(v);
    settleAbout('available', v);
  });
  autoUpdater.on('update-not-available', info => {
    const v = (info && info.version) || '';
    P.log('外壳已是最新：' + v);
    settleAbout('latest', v);
  });
  autoUpdater.on('download-progress', p => {
    call('progress', Math.max(1, Math.round(p.percent || 0)), '正在下载');
  });
  autoUpdater.on('update-downloaded', () => {
    P.log('外壳更新下载完成，准备静默安装');
    call('installing');
    setTimeout(() => {
      try {
        autoUpdater.quitAndInstall(true, true);   // 静默安装 + 装完自动拉起
      } catch (e) {
        P.log('静默安装失败：' + (e && e.message));
      }
    }, 1500);
  });
  autoUpdater.on('error', err => {
    busy = false;
    P.log('外壳更新出错：' + (err && err.message));
    call('fail', '更新失败：' + (err && err.message || err));
    settleAbout('failed');
  });
}

/** 入口：窗口就绪后调用一次（重复调用安全） */
function init(window) {
  win = window;
  if (ipcWired) return;
  ipcWired = true;
  ipcMain.on('xc:update-choice', (e, action) => {
    if (!win || e.sender !== win.webContents) return;
    onChoice(String(action || ''));
  });
}

/** 启动后台检查（异步，不阻塞） */
function scheduleCheck() {
  setTimeout(() => {
    if (FAKE) { P.log('外壳更新：模拟模式（XC_FAKE_UPDATE=1）'); return; }
    if (!app.isPackaged || process.platform !== 'win32') {
      P.log('外壳更新检查跳过（' + (app.isPackaged ? '非 Windows' : '开发模式') + '）');
      return;
    }
    try {
      startCheck();
    } catch (e) {
      P.log('外壳更新器不可用：' + (e && e.message));
    }
  }, 6000);
}

/** 冒烟/联调用：直接按真实版式弹一次（不依赖更新器） */
async function simulatePrompt(info) {
  await setPromptVisible(true);
  await inject();
  await call('show', Object.assign({ title: '发现新版本', subtitle: '应用外壳', notes: [] }, info || {}));
}

/** 页面（重新）加载完成：弹窗 DOM 已被清掉，重置可见性 */
function notePageLoad() {
  setPromptVisible(false);
}

function onPromptChange(fn) {
  if (typeof fn === 'function') promptListeners.add(fn);
}

function isPromptVisible() {
  return promptVisible;
}

module.exports = {
  init, scheduleCheck, simulatePrompt, getFakeState: () => fakeState,
  isPromptVisible, onPromptChange, notePageLoad,
  checkForUpdatesNow, reshowUpdatePrompt,
  getLastUpdateVersion: () => lastUpdateVersion
};
