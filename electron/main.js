/* ============================================================
   主进程：窗口 / 单实例 / 本地服务 / 快捷键 / 关闭等待在途写
   ============================================================ */
'use strict';

const { app, BrowserWindow, Menu, dialog, session, ipcMain } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const C = require('./config');
const P = require('./paths');
const W = require('./window-state');
const R = require('./res-updater');
const U = require('./updater');
const { createOnlineStatus } = require('./online');
const CacheCap = require('./cache-cap');
const createBootstrap = require('./bootstrap');

const PKG = require('../package.json');
const ARGS = new Set(process.argv.slice(1).filter(a => a.startsWith('--')));
const SMOKE = ARGS.has('--smoke') || ARGS.has('--smoke-app');
const DEEP_SMOKE = ARGS.has('--smoke-app');
const UPDATE_SMOKE = ARGS.has('--smoke-update');

/* Chromium 磁盘缓存上限 1GB（PRD §2.3）：必须在 app ready 之前设置 */
app.commandLine.appendSwitch('disk-cache-size', String(1024 * 1024 * 1024));

let win = null;
let server = null;
let forceClose = false;
let online = null;          // 在线状态监测（PRD 1.0.5：本地服务健康探针 + 分档提示条）
let bootstrapping = false;   // 首启加载页阶段：真实页面还没就绪
let bootstrap = null;
let pageReadyRan = false;

/* res\web\VERSION（如 v3.3.2）：随 xc:boot 下发给 preload 做版本对齐 */
function readWebVersion() {
  try { return fs.readFileSync(path.join(P.webDir(), 'VERSION'), 'utf8').trim(); } catch (e) { return ''; }
}

app.setAppUserModelId(C.APP_ID);

/* 热更后的本地服务优先从 res\local-server 加载；没有则用安装包内副本。
   1.0.5 起本地服务带 /api/health：旧资源包的 local-server 没有 health.js，
   先回退到安装包内副本；等后续资源包把 health.js 一起带上再恢复热更优先。 */
function resolveServerEntry() {
  const hotDir = P.localServerDir();
  const hot = path.join(hotDir, 'index.js');
  if (fs.existsSync(hot) && fs.existsSync(path.join(hotDir, 'health.js'))) return hot;
  return path.join(__dirname, '..', 'server', 'index.js');
}

/* 首次运行在 data\config.json 建飞书凭证模板；只建字段，不覆盖已有值 */
function ensureFeishuTemplate() {
  const cfg = P.readConfig();
  if (!cfg.feishu || typeof cfg.feishu !== 'object') {
    P.writeConfig({ feishu: { app_id: '', app_secret: '', cachedAppToken: '' } });
    P.log('已生成 data\\config.json 的 feishu 凭证模板（app_id / app_secret）');
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(boot).catch(err => {
    P.log('boot failed: ' + (err && err.stack || err));
    dialog.showErrorBox('小葱收藏册启动失败', String(err && err.message || err));
    app.exit(1);
  });
}

async function boot() {
  P.ensureDirs();
  ensureFeishuTemplate();
  Menu.setApplicationMenu(null);

  /* 外壳版本变化（通道 A 更新）→ 本次启动清掉网页的「记住密码」（PRD §6.2）；
     资源包更新不触发（只认 PKG.version）。
     webVersion 随包下发：preload 用它把已有登录记录续期为长期并做版本对齐 */
  const cfg0 = P.readConfig();
  const shellChanged = !!cfg0.shellVersion && cfg0.shellVersion !== PKG.version;
  const webVersion = readWebVersion();
  ipcMain.on('xc:boot', e => { e.returnValue = { clearLogin: shellChanged, webVersion }; });
  if (shellChanged) P.log('外壳版本 ' + cfg0.shellVersion + ' → ' + PKG.version + '，已清除记住密码');
  P.log('网页版本：' + (webVersion || '未读取到 VERSION'));

  /* data\cache 容量上限：启动时清理到 2GB 以内（最久未用先删），只记汇总日志 */
  CacheCap.enforce(P.cacheDir(), P.log);
  P.log('磁盘缓存上限：' + (app.commandLine.getSwitchValue('disk-cache-size') || '未设置') + ' 字节');

  /* 通道 B：先应用/回滚上次准备好的资源包，再起本地服务 */
  R.applyPendingRes();
  /* 首装：res\web 缺失 → 加载页模式，后台下载资源包后自动进入 */
  const hasWeb = fs.existsSync(path.join(P.webDir(), 'index.html'));

  const cfg = P.readConfig();
  const token = crypto.randomBytes(16).toString('hex');
  const { startServer } = require(resolveServerEntry());

  /* 故障注入（PRD 1.0.5 §7）：仅开发/测试构建（未打包）读取；正式版恒关闭 */
  const probeForce = !app.isPackaged ? String(process.env.XC_PROBE_FORCE || '') : '';
  if (/^(cf-fail|feishu-fail|all-fail)$/.test(probeForce)) {
    P.log('在线状态故障注入：XC_PROBE_FORCE=' + probeForce + '（仅测试构建）');
  }
  /* 飞书探针地址覆盖（仅测试用，如本地翻转代理）；未打包不读，正式版恒为空 */
  const probeFeishuBase = !app.isPackaged ? String(process.env.XC_FEISHU_BASE || '') : '';
  if (probeFeishuBase) P.log('在线探针测试：飞书探针地址已覆盖（仅测试构建）');

  server = await startServer({
    webDir: P.webDir(),
    port: Number(cfg.port) || C.DEFAULT_PORT,
    cfBase: C.CF_BASE,
    token,
    log: P.log,
    timeoutMs: C.FORWARD_TIMEOUT_MS,
    /* M2 直连飞书：凭证由用户填 data\config.json，shell 只读不打印 */
    feishu: () => {
      const f = (P.readConfig().feishu) || {};
      return { appId: f.app_id || '', appSecret: f.app_secret || '', appToken: f.cachedAppToken || '' };
    },
    /* 配置链接跟随 CF：把读到的 app_token 缓存回本机，离线时也能直连 */
    saveAppToken: t => {
      const c = P.readConfig();
      P.writeConfig({ feishu: Object.assign({}, c.feishu || {}, { cachedAppToken: t }) });
    },
    functionsDir: path.join(P.localServerDir(), 'functions'),
    probeForce: /^(cf-fail|feishu-fail|all-fail)$/.test(probeForce) ? probeForce : '',
    feishuBase: probeFeishuBase
  });

  if (cfg.port !== server.port) P.writeConfig({ port: server.port });
  P.writeCurrent(Object.assign(P.readCurrent(), {
    shellVersion: PKG.version,
    port: server.port,
    updatedAt: new Date().toISOString()
  }));

  const state = W.loadState(cfg);

  win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: C.WINDOW.minWidth,
    minHeight: C.WINDOW.minHeight,
    show: false,
    title: '小葱收藏册',
    backgroundColor: '#EEF0F6',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  if (state.maximized) win.maximize();

  // 会话 cookie：只有本窗口带得动本地服务，外部浏览器打开 127.0.0.1 会被 403
  await session.defaultSession.cookies.set({
    url: server.url,
    name: 'xc_shell',
    value: token,
    httpOnly: true,
    sameSite: 'lax'
  });

  W.attach(win, patch => { P.writeConfig({ window: patch }); });

  /* 在线状态监测（PRD 1.0.5）：外壳主进程探本地服务 /api/health，
     按四档显示提示条；首启加载页期间不显示，A 通道更新弹窗优先不叠加 */
  online = createOnlineStatus({
    log: P.log,
    local: () => (server && server.port ? { port: server.port, token } : null),
    win: () => win,
    bootstrapping: () => bootstrapping,
    promptVisible: () => U.isPromptVisible(),
    reload: () => { if (win && !win.isDestroyed()) win.reload(); }
  });
  U.onPromptChange(() => (online ? online.refreshBanner() : null));
  ipcMain.on('xc:online-retry', e => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    if (online) online.retry();
  });

  /* F5 刷新 / DevTools（正式版也保留，验收与排错用） */
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key;
    if (key === 'F5' || ((input.control || input.meta) && key.toLowerCase() === 'r')) {
      event.preventDefault();
      win.reload();
    } else if (key === 'F12' || ((input.control || input.meta) && input.shift && key.toLowerCase() === 'i')) {
      event.preventDefault();
      win.webContents.toggleDevTools();
    }
  });

  /* 加载失败（本地服务异常等）：不弹模态，按全断档注入红条 + 重试，
     后台复核本地服务恢复后自动重载（PRD 1.0.5 §6） */
  win.webContents.on('did-fail-load', (e, code, desc, url, isMainFrame) => {
    if (isMainFrame === false) return;
    P.log(`did-fail-load ${code} ${desc} ${url}`);
    if (SMOKE) return finishSmoke(1, { error: `${code} ${desc}` });
    if (bootstrapping) return;             // 首启加载页期间不显示提示条
    if (online) online.markLoadFailed();
  });

  /* 关闭时等待在途写：有未完成的保存先等，20s 封顶后询问 */
  win.on('close', e => {
    if (forceClose) return;
    if (!server || server.inflightCount() === 0) return;
    e.preventDefault();
    waitThenClose();
  });

  const waitThenClose = async () => {
    const idle = await server.waitForIdle(C.CLOSE_WAIT_MS);
    if (idle) {
      forceClose = true;
      win.close();
      return;
    }
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      title: '有修改尚未保存',
      message: '仍有修改正在保存到收藏表。',
      detail: '继续等待会再等一会儿；强制退出可能丢失尚未保存的修改。',
      buttons: ['继续等待', '强制退出'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    });
    if (response === 1) {
      P.log('user forced close with in-flight writes');
      forceClose = true;
      win.close();
    } else {
      waitThenClose();
    }
  };

  win.once('ready-to-show', () => { if (!SMOKE && !UPDATE_SMOKE) win.show(); });

  /* 页面每次加载完成：加载页阶段只推进首启下载；真实页面首次就绪时
     落外壳版本、确认资源包健康、起在线监测与两条更新通道的后台检查；
     之后每次重载（F5 / 自动刷新）把当前档位提示条补注入 */
  win.webContents.on('did-finish-load', () => {
    if (bootstrapping) {
      if (bootstrap) bootstrap.start();
      return;
    }
    U.notePageLoad();                        // 新页面里更新弹窗 DOM 已不存在
    if (pageReadyRan) {
      if (online) online.resyncBanner();
      return;
    }
    pageReadyRan = true;
    P.writeConfig({ shellVersion: PKG.version });
    R.markResHealthy(win).catch(() => {});
    online.start();
    const wantA = (!SMOKE && !UPDATE_SMOKE) || process.env.XC_FAKE_UPDATE === '1';
    const wantB = (!SMOKE && !UPDATE_SMOKE) || !!process.env.XC_RES_MANIFEST;
    if (wantA) { U.init(win); U.scheduleCheck(); }
    if (wantB) R.scheduleResCheck(PKG.version);
  });

  if (!hasWeb) {
    bootstrapping = true;
    bootstrap = createBootstrap(win, {
      onReady: () => {
        if (fs.existsSync(path.join(P.webDir(), 'index.html'))) {
          bootstrapping = false;
          P.log('首启资源就绪，进入应用');
          win.reload();
        } else {
          P.log('首启：资源仍未就绪，稍后自动重试');
          setTimeout(() => { if (bootstrap) bootstrap.retry(); }, 5000);
        }
      }
    });
    ipcMain.on('xc:bootstrap-retry', () => { if (bootstrapping && bootstrap) bootstrap.retry(); });
  }

  win.loadURL(server.url + '/');

  if (SMOKE) {
    if (ARGS.has('--smoke-window')) return runWindowSmoke();
    runSmoke();
  }
  if (UPDATE_SMOKE) runUpdateSmoke();
}

/* ---------- 冒烟模式：验证页面与控制台无致命错误，截图后退出 ---------- */
async function runWindowSmoke() {
  await new Promise(r => setTimeout(r, 800));
  win.setBounds({ x: 120, y: 140, width: 1100, height: 720 });
  await new Promise(r => setTimeout(r, 1200));   // 等去抖写盘
  console.log('WINDOW_SMOKE bounds=' + JSON.stringify(win.getBounds()));
  win.close();                                    // 走正常关闭路径，落盘窗口状态
}

async function runSmoke() {
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('load timeout')), 30000);
      win.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
    });
    // 隐藏窗口截图会得到空白，冒烟时短暂显示
    if (!win.isVisible()) { win.showInactive(); await new Promise(r => setTimeout(r, 600)); }
    await new Promise(r => setTimeout(r, 1200));

    const info = await win.webContents.executeJavaScript(`(() => {
      const card = document.querySelector('.lock-card');
      const css = [...document.querySelectorAll('link[rel=stylesheet]')].map(l => l.href.split('/').pop());
      const cover = document.querySelector('.lock-cover img');
      return {
        title: document.title,
        hasLockCard: !!card,
        lockWidth: card ? getComputedStyle(card).width : null,
        stylesheets: css,
        coverComplete: cover ? cover.complete : null,
        coverW: cover ? cover.naturalWidth : null,
        loginRemembered: !!localStorage.getItem('collectionLibrary.access'),
        bounds: { x: window.screenX, y: window.screenY, w: window.outerWidth, h: window.outerHeight }
      };
    })()`);

    let api = null;
    try {
      api = await win.webContents.executeJavaScript(`fetch('/api/collection?tab=%E7%94%B5%E5%BD%B1', {cache:'no-store'})
        .then(async r => ({ status: r.status, bytes: (await r.arrayBuffer()).byteLength }))
        .catch(e => ({ error: String(e && e.message || e) }))`);
    } catch (e) {
      api = { error: String(e && e.message || e) };
    }

    const img = await win.webContents.capturePage();
    const outDir = path.join(app.getAppPath(), '.dev');
    fs.mkdirSync(outDir, { recursive: true });
    const png = path.join(outDir, 'smoke.png');
    fs.writeFileSync(png, img.toPNG());

    let appState = null;
    let appShot = null;
    if (DEEP_SMOKE) {
      await win.webContents.executeJavaScript(`(() => {
        const i = document.getElementById('lockPassword');
        i.value = '4759';
        document.getElementById('lockSubmit').click();
        return true;
      })()`);
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        appState = await win.webContents.executeJavaScript(`(() => ({
          entered: document.getElementById('app') ? !document.getElementById('app').hidden : false,
          cards: document.querySelectorAll('.ck-ticket').length
        }))()`);
        if (appState.entered && appState.cards > 0) break;
        await new Promise(r => setTimeout(r, 500));
      }
      await new Promise(r => setTimeout(r, 1000));   // 等合成器把新帧画出来再截
      const img2 = await win.webContents.capturePage();
      appShot = path.join(outDir, 'smoke-app.png');
      fs.writeFileSync(appShot, img2.toPNG());
    }

    const ok = info.hasLockCard && info.coverComplete === true && info.coverW > 0
      && (!DEEP_SMOKE || (appState && appState.entered && appState.cards > 0));
    finishSmoke(ok ? 0 : 1, { info, api, appState, screenshot: png, appScreenshot: appShot });
  } catch (e) {
    finishSmoke(1, { error: String(e && e.stack || e) });
  }
}

/* ---------- 更新弹窗冒烟（模拟模式）：验证注入弹窗、跳过、下载进度与安装态 ---------- */
async function runUpdateSmoke() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let smokeNotes = [];
  try {
    const allNotes = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build', 'shell-notes.json'), 'utf8'));
    smokeNotes = Array.isArray(allNotes[PKG.version]) ? allNotes[PKG.version] : [];
  } catch (e) { /* 缺文案时仍跑版式冒烟 */ }
  const smokeInfo = { version: PKG.version, notes: smokeNotes };
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('load timeout')), 30000);
      win.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
    });
    if (!win.isVisible()) { win.showInactive(); await sleep(600); }
    U.init(win);
    await sleep(400);

    U.simulatePrompt(smokeInfo);
    await sleep(500);
    const first = await win.webContents.executeJavaScript(`(() => {
      const m = document.querySelector('.xc-upd-mask');
      const card = m ? m.querySelector('div') : null;
      const notes = m ? [...m.querySelectorAll('div')]
        .filter(d => d.children.length === 0 && d.textContent.indexOf('· ') === 0)
        .map(d => d.textContent.slice(2)) : [];
      return {
        visible: !!(m && m.isConnected),
        hasPrimary: !!document.querySelector('.xc-upd-primary'),
        title: card && card.children[0] ? card.children[0].textContent : '',
        version: card && card.children[1] ? card.children[1].textContent : '',
        notes,
        text: m ? m.innerText.slice(0, 600) : ''
      };
    })()`);
    const shotDir = path.join(app.getAppPath(), 'out', PKG.version);
    fs.mkdirSync(shotDir, { recursive: true });
    const promptShot = path.join(shotDir, 'update-prompt-v' + PKG.version + '.png');
    fs.writeFileSync(promptShot, (await win.webContents.capturePage()).toPNG());

    // 跳过：弹窗应立即消失
    await win.webContents.executeJavaScript("document.querySelector('.xc-upd-mask button').click(); true");
    await sleep(350);
    const afterSkip = await win.webContents.executeJavaScript("(() => !!document.querySelector('.xc-upd-mask'))()");

    // 再弹一次 → 更新：走模拟下载进度，最终停在「正在安装」
    U.simulatePrompt(smokeInfo);
    await sleep(400);
    await win.webContents.executeJavaScript("document.querySelector('.xc-upd-primary').click(); true");
    await sleep(1700);
    const afterUpdate = await win.webContents.executeJavaScript(`(() => {
      const m = document.querySelector('.xc-upd-mask');
      return { visible: !!(m && m.isConnected), text: m ? m.innerText.slice(0, 200) : '' };
    })()`);

    const ok = first.visible && first.hasPrimary
      && first.title === '发现新版本'
      && first.version.indexOf('v' + PKG.version) === 0
      && smokeNotes.length === 3
      && first.notes.length === smokeNotes.length
      && smokeNotes.every((n, i) => first.notes[i] === n)
      && afterSkip === false
      && afterUpdate.visible && afterUpdate.text.indexOf('正在安装') >= 0
      && U.getFakeState() === 'installing';
    finishSmoke(ok ? 0 : 1, {
      mode: 'update-sim', version: PKG.version, notes: smokeNotes,
      first, promptScreenshot: promptShot, afterSkip, afterUpdate, fakeState: U.getFakeState()
    });
  } catch (e) {
    finishSmoke(1, { mode: 'update-sim', error: String(e && e.stack || e) });
  }
}

function finishSmoke(code, payload) {
  console.log('SMOKE_RESULT ' + JSON.stringify(payload));
  try { if (server) server.close(); } catch (e) { /* 忽略 */ }
  app.exit(code);
}

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  if (online) online.stop();
  try { if (server) server.close(); } catch (e) { /* 忽略 */ }
});
