/* ============================================================
   主进程：窗口 / 单实例 / 本地服务 / 快捷键 / 关闭等待在途写
   PRD 1.0.7：系统标题栏 + 「⋯」菜单（shell-ui.js 注入）、关于 / 配置飞书 /
   大图加载弹窗 IPC、在线状态 R1–R7（online.js，修订 2 口径）
   ============================================================ */
'use strict';

const { app, BrowserWindow, Menu, dialog, session, ipcMain, shell } = require('electron');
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
const ShellUI = require('./shell-ui');
const { createBigImages } = require('./bigimages');

const PKG = require('../package.json');
const ARGS = new Set(process.argv.slice(1).filter(a => a.startsWith('--')));
const SMOKE = ARGS.has('--smoke') || ARGS.has('--smoke-app');
const DEEP_SMOKE = ARGS.has('--smoke-app');
const UPDATE_SMOKE = ARGS.has('--smoke-update');
/* UI 证据冒烟（PRD 1.0.7 修订1）：标题栏/「⋯」菜单/弹窗/toast 截图与断言 */
const UI_SMOKE = ARGS.has('--smoke-ui');

/* Chromium 磁盘缓存上限 1GB（PRD §2.3）：必须在 app ready 之前设置 */
app.commandLine.appendSwitch('disk-cache-size', String(1024 * 1024 * 1024));

let win = null;
let server = null;
let forceClose = false;
let online = null;          // 在线状态监测（PRD 1.0.5：本地服务健康探针 + 分档提示条）
let bootstrapping = false;   // 首启加载页阶段：真实页面还没就绪
let bootstrap = null;
let pageReadyRan = false;
let pageLoadedOk = false;    // 最近一次主文档是否加载成功（PRD 1.0.7 §6 R4 pageReady）
let bigimages = null;        // 大图加载（PRD 1.0.7 §5）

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
  /* 慢线路 / 首次失败注入（§6.3 验收用例 1/2/3/4/15）；未打包不读，正式版恒关闭 */
  const cfDelayMs = !app.isPackaged ? Math.max(0, Number(process.env.XC_CF_DELAY_MS) || 0) : 0;
  const cfFailFirst = !app.isPackaged && process.env.XC_CF_FAIL_FIRST === '1';
  if (cfDelayMs || cfFailFirst) {
    P.log('在线探针测试注入：XC_CF_DELAY_MS=' + cfDelayMs + ' XC_CF_FAIL_FIRST=' + (cfFailFirst ? 1 : 0) + '（仅测试构建）');
  }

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
    cfDelayMs,
    cfFailFirst,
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
    /* PRD 1.0.7 §2 修订1：系统标题栏（不设自定义高度），叠加系统三按钮；
       外壳自绘品牌（icon+标题）与「⋯」菜单按钮由 shell-ui.js 注入；
       PRD 1.0.8：外框改标题色 #222933，系统三按钮符号改浅背景色 #EEF0F6 */
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#222933', symbolColor: '#EEF0F6' },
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
    reload: () => { if (win && !win.isDestroyed()) win.reload(); },
    /* PRD 1.0.7 §6 R4：全断恢复时页面未就绪才自动重载 */
    pageReady: () => pageLoadedOk,
    /* PRD 1.0.7 修订2③：外壳三弹窗（关于/配置飞书/大图加载，含清除确认）打开、
       网页弹窗打开或输入框聚焦，都算「编辑中」，恢复时跳过自动刷新只撤条记日志 */
    isEditing: async () => {
      const w = win;
      if (!w || w.isDestroyed()) return false;
      try {
        return await w.webContents.executeJavaScript(`(() => {
          if (document.querySelector('.xc-dlg-mask')) return true;
          if (document.body && document.body.classList.contains('ck-modal-open')) return true;
          const a = document.activeElement;
          return !!(a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable));
        })()`);
      } catch (e) { return false; }
    }
  });
  U.onPromptChange(() => (online ? online.refreshBanner() : null));
  ipcMain.on('xc:online-retry', e => {
    if (!win || win.isDestroyed() || e.sender !== win.webContents) return;
    if (online) online.retry();
  });

  /* 大图加载（PRD 1.0.7 §5）：预载 item.poster 大图进 Chromium 磁盘缓存；
     账本 data\bigimages.json 只记已完成条目；关弹窗不打断后台下载 */
  bigimages = createBigImages({ win, log: P.log });

  /* ---------- PRD 1.0.7 §3/§4/§5 外壳菜单弹窗 IPC ---------- */
  const fromShell = e => !win || win.isDestroyed() || e.sender !== win.webContents;

  /** §3 关于：三版本信息（缺省由前端映射为 — / 读取失败 / 未安装） */
  ipcMain.handle('xc:about-info', async e => {
    if (fromShell(e)) return null;
    const resV = R.installedVersion();
    return {
      shell: PKG.version,
      web: readWebVersion(),
      res: resV === '0.0.0' ? '' : resV
    };
  });

  /** §3 关于：后台检查更新（只查不下载）；进行中的检查复用不并发，15 秒超时 */
  ipcMain.handle('xc:about-check', async e => {
    if (fromShell(e)) return null;
    try { return await U.checkForUpdatesNow(); } catch (err) { return { state: 'failed' }; }
  });

  /** §3 关于：状态行点击后再次唤起更新弹窗（稍后关闭后仍可重看） */
  ipcMain.handle('xc:about-reshow', async e => {
    if (fromShell(e)) return false;
    return U.reshowUpdatePrompt();
  });

  /** §4 配置飞书：只回 configured + appId，绝不回 secret */
  ipcMain.handle('xc:feishu-info', async e => {
    if (fromShell(e)) return null;
    const cur = P.readConfig();
    const f = (cur.feishu && typeof cur.feishu === 'object') ? cur.feishu : {};
    return {
      configured: !!(String(f.app_id || '') && String(f.app_secret || '')),
      appId: String(f.app_id || '')
    };
  });

  /* §4.3 失败原因白名单（五选一）：白名单外一律按「飞书服务异常」上报 */
  const FEISHU_REASONS = ['凭据无效或已过期', '应用未开通多维表格权限', 'App ID 或 App Secret 为空', '网络不可用或超时', '飞书服务异常'];

  /** §4 配置飞书：测试连接（只测不写）。凭据仅在本请求内使用，绝不进日志/回报。
      App ID 未变且 Secret 留空 → 复用已存 secret；App ID 变了且 Secret 留空 → 保持为空
      （服务端会报「App ID 或 App Secret 为空」，保存按钮不会解锁）。 */
  ipcMain.handle('xc:feishu-test', async (e, payload) => {
    if (fromShell(e)) return { ok: false, reason: '飞书服务异常' };
    /* 测试注入（仅未打包构建）：XC_FEISHU_TEST_FAKE=ok | fail:<白名单原因>
       —— UI 冒烟用假凭据走通成功/失败路径，不真正请求飞书，也不涉及任何真实凭据 */
    if (!app.isPackaged) {
      const fake = String(process.env.XC_FEISHU_TEST_FAKE || '');
      if (fake === 'ok') return { ok: true, reason: '' };
      if (fake.indexOf('fail:') === 0) {
        const r = fake.slice(5);
        return { ok: false, reason: FEISHU_REASONS.indexOf(r) >= 0 ? r : '飞书服务异常' };
      }
    }
    payload = payload || {};
    const cur = P.readConfig();
    const saved = (cur.feishu && typeof cur.feishu === 'object') ? cur.feishu : {};
    const appId = String(payload.appId || '').trim();
    let appSecret = String(payload.appSecret || '');
    if (!appSecret && appId && appId === String(saved.app_id || '')) appSecret = String(saved.app_secret || '');
    if (!server || !server.port) return { ok: false, reason: '网络不可用或超时' };
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), 25000);   // 服务端两段各 10 秒超时，留余量
    try {
      const r = await fetch(server.url + '/api/feishu-test', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          cookie: 'xc_shell=' + token,
          referer: server.url + '/'
        },
        body: JSON.stringify({ appId, appSecret }),
        signal: ac.signal
      });
      if (!r.ok) return { ok: false, reason: '飞书服务异常' };
      const j = await r.json();
      const ok = !!(j && j.ok);
      const reason = ok ? '' : (FEISHU_REASONS.indexOf(j && j.reason) >= 0 ? j.reason : '飞书服务异常');
      return { ok, reason };
    } catch (err) {
      return { ok: false, reason: '网络不可用或超时' };
    } finally {
      clearTimeout(t);
    }
  });

  /** §4 配置飞书：保存（原子写，保留 window/port/cachedAppToken）→ 作废 token 缓存 → 强制重探。
      日志只记「飞书直连配置已更新」，凭据不进任何日志。 */
  ipcMain.handle('xc:feishu-save', async (e, payload) => {
    if (fromShell(e)) return { ok: false };
    payload = payload || {};
    try {
      const cur = P.readConfig();
      const saved = (cur.feishu && typeof cur.feishu === 'object') ? cur.feishu : {};
      const appId = String(payload.appId || '').trim();
      let appSecret = String(payload.appSecret || '');
      if (!appSecret && appId && appId === String(saved.app_id || '')) appSecret = String(saved.app_secret || '');
      if (!appId || !appSecret) return { ok: false };
      P.writeConfig({ feishu: Object.assign({}, saved, { app_id: appId, app_secret: appSecret }) });
      P.log('飞书直连配置已更新');
      if (server && server.invalidateHealth) server.invalidateHealth();
      if (online) online.forceReprobe();
      return { ok: true };
    } catch (err) {
      P.log('飞书直连配置保存失败：' + (err && err.message || err));
      return { ok: false };
    }
  });

  /** §4 配置飞书：清除（删 app_id/app_secret/cachedAppToken，改回云端通道 feishu:'na'） */
  ipcMain.handle('xc:feishu-clear', async e => {
    if (fromShell(e)) return { ok: false };
    try {
      const cur = P.readConfig();
      const saved = (cur.feishu && typeof cur.feishu === 'object') ? cur.feishu : {};
      P.writeConfig({ feishu: Object.assign({}, saved, { app_id: '', app_secret: '', cachedAppToken: '' }) });
      P.log('飞书直连配置已清除');
      if (server && server.invalidateHealth) server.invalidateHealth();
      if (online) online.forceReprobe();
      return { ok: true };
    } catch (err) {
      return { ok: false };
    }
  });

  /** §5 大图加载：打开弹窗即自动开始（幂等），返回 5 行快照 */
  ipcMain.handle('xc:bigimages-start', async e => {
    if (fromShell(e) || !bigimages) return { rows: [], ready: false };
    try { return await bigimages.open(); } catch (err) { return { rows: [], ready: false }; }
  });

  /** §5 大图加载：行操作 pause / continue（continue 重置 permanent） */
  ipcMain.handle('xc:bigimages-row', async (e, payload) => {
    if (fromShell(e) || !bigimages) return { rows: [], ready: false };
    payload = payload || {};
    try {
      return await bigimages.rowAction(String(payload.tab || ''), String(payload.action || ''));
    } catch (err) { return { rows: [], ready: false }; }
  });

  /** §4 配置飞书：系统浏览器打开外链（仅 https） */
  ipcMain.handle('xc:open-external', async (e, url) => {
    if (fromShell(e)) return { ok: false };
    const u = String(url || '');
    if (!/^https:\/\//i.test(u)) return { ok: false };
    try { await shell.openExternal(u); return { ok: true }; } catch (err) { return { ok: false }; }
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
    pageLoadedOk = false;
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
    pageLoadedOk = true;
    /* PRD 1.0.7 §2 修订1：标题栏拖拽区 / 「⋯」菜单 / 外壳弹窗（每次页面加载后注入，幂等；
       首启加载页同样注入，大图加载因数据未就绪自动置灰） */
    ShellUI.install(win.webContents);
    if (bootstrapping) {
      if (bootstrap) bootstrap.start();
      return;
    }
    if (bigimages) bigimages.resetHelper();   // 页面重载后大图预热 helper 需重新注入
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

  if (UI_SMOKE) return runUiSmoke();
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

/* ---------- UI 证据冒烟（--smoke-ui，仅开发/测试）：修订1 标题栏与「⋯」菜单、
   §3/§4/§5 弹窗、toast 的截图与断言。截图落 .dev\ui-smoke-1.0.8\，结果打 UI_SMOKE_RESULT。
   飞书路径用假凭据 + XC_FEISHU_TEST_FAKE 注入；大图加载在数据未就绪时用数据桩截版式。 ---------- */
async function runUiSmoke() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const shots = [];
  const checks = [];
  const check = (name, cond, detail) => checks.push({ name, ok: !!cond, detail: detail === undefined ? '' : String(detail) });
  const shot = async name => {
    const dir = path.join(app.getAppPath(), '.dev', 'ui-smoke-1.0.8');
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, name);
    /* mac 无头下 capturePage 偶发 UnknownVizError：重试两次再放弃 */
    let img = null;
    for (let i = 0; i < 3 && !img; i++) {
      try { img = await win.webContents.capturePage(); } catch (e) { await sleep(350); }
    }
    if (!img) throw new Error('capturePage 失败：' + name);
    fs.writeFileSync(p, img.toPNG());
    shots.push(p);
    return p;
  };
  const js = code => win.webContents.executeJavaScript(code);

  try {
    await new Promise(resolve => {
      if (!win.webContents.isLoading()) return resolve();
      win.webContents.once('did-finish-load', () => resolve());
      setTimeout(resolve, 30000);
    });
    if (!win.isVisible()) { win.showInactive(); await sleep(600); }
    await sleep(1200);
    check('外壳 UI 已注入', await js('!!window.__xcShellUI'));

    /* ---- 1.0.8：深色标题栏 + 左上品牌（icon+标题）+ 浅色「⋯」---- */
    const chrome = await js(`(() => {
      const tb = document.getElementById('xc-titlebar');
      const brand = document.getElementById('xc-brand');
      const img = brand ? brand.querySelector('img') : null;
      const txt = brand ? brand.querySelector('span') : null;
      const dots = document.querySelector('#xc-menu-btn svg circle');
      return {
        tbBg: tb ? getComputedStyle(tb).backgroundColor : '',
        tbH: tb ? Math.round(tb.getBoundingClientRect().height) : 0,
        brand: brand ? {
          text: txt ? txt.textContent : '',
          color: getComputedStyle(brand).color,
          left: Math.round(brand.getBoundingClientRect().left),
          imgOk: !!img && img.complete && img.naturalWidth > 0
        } : null,
        dotsFill: dots ? dots.getAttribute('fill') : ''
      };
    })()`);
    check('1.0.8 标题栏深色底 #222933', chrome.tbBg === 'rgb(34, 41, 51)' && chrome.tbH === 32, chrome.tbBg + ' h=' + chrome.tbH);
    check('1.0.8 标题栏左上品牌：icon 已加载 + 「小葱收藏册」浅背景色',
      chrome.brand && chrome.brand.imgOk && chrome.brand.text === '小葱收藏册'
      && chrome.brand.color === 'rgb(238, 240, 246)' && chrome.brand.left === 12,
      JSON.stringify(chrome.brand));
    check('1.0.8 「⋯」三点改浅背景色 #EEF0F6', chrome.dotsFill === '#EEF0F6', chrome.dotsFill);

    /* ---- 阶段 A：首启加载页（无 res\web）——修订1 要求的新截图之一 ---- */
    if (bootstrapping) {
      await shot('ui-loading.png');
      await js("document.getElementById('xc-menu-btn').click(); true");
      await sleep(400);
      const menu = await js(`(() => {
        const panel = document.getElementById('xc-menu-panel');
        const items = [...panel.querySelectorAll('.xc-menu-item')];
        return { open: panel.style.display !== 'none', texts: items.map(i => i.textContent.trim()),
                 bigimgDisabled: !!(items[2] && items[2].classList.contains('xc-disabled')),
                 icoCount: panel.querySelectorAll('.xc-menu-ico, .xc-menu-item svg, .xc-menu-item img').length };
      })()`);
      await shot('ui-loading-menu.png');
      check('加载页菜单展开：关于/配置飞书/大图加载', menu.open && menu.texts.join(',') === '关于,配置飞书,大图加载', menu.texts.join(','));
      check('加载页（数据未就绪）：大图加载置灰', menu.bigimgDisabled === true);
      check('1.0.8 菜单项无图标（仅文案）', menu.icoCount === 0, menu.icoCount);
      return finishUiSmoke(shots, checks);
    }

    /* ---- 阶段 B：标题栏几何（修订1）---- */
    const geo = await js(`(() => {
      const b = document.getElementById('xc-menu-btn');
      const r = b ? b.getBoundingClientRect() : null;
      const lock = document.querySelector('.lock-screen');
      return {
        btn: r ? { w: Math.round(r.width), h: Math.round(r.height), right: Math.round(window.innerWidth - r.right) } : null,
        bodyPad: getComputedStyle(document.body).paddingTop,
        lockVisible: !!lock && getComputedStyle(lock).display !== 'none',
        lockTop: lock ? getComputedStyle(lock).top : null
      };
    })()`);
    check('「⋯」按钮 46×32、右偏移 138（系统三按钮左侧）',
      geo.btn && geo.btn.w === 46 && geo.btn.h === 32 && geo.btn.right === 138, JSON.stringify(geo.btn));
    check('内容区避开标题栏：body padding-top 32px', geo.bodyPad === '32px', geo.bodyPad);
    if (geo.lockVisible) check('锁屏位于标题栏下方（top 32px）', geo.lockTop === '32px', geo.lockTop);
    await shot(geo.lockVisible ? 'ui-lock.png' : 'ui-page.png');

    /* ---- hover 态：真实鼠标移入「⋯」按钮（先聚焦窗口，:hover 才稳定触发） ---- */
    try { win.show(); win.focus(); } catch (e) { /* 忽略 */ }
    await sleep(250);
    const c = await js(`(() => {
      const r = document.getElementById('xc-menu-btn').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: c.x - 2, y: c.y });
    await sleep(120);
    win.webContents.sendInputEvent({ type: 'mouseMove', x: c.x, y: c.y });
    await sleep(350);
    const hoverBg = await js("getComputedStyle(document.getElementById('xc-menu-btn')).backgroundColor");
    check('hover 背景 rgba(238,240,246,.10)（深色标题栏上）', hoverBg === 'rgba(238, 240, 246, 0.1)', hoverBg);
    await shot('ui-menu-btn-hover.png');

    /* ---- 菜单展开 + 键盘选择 ---- */
    await js("document.getElementById('xc-menu-btn').click(); true");
    await sleep(400);
    await shot('ui-menu-open.png');
    const menuIco = await js("document.querySelectorAll('#xc-menu-panel .xc-menu-ico, #xc-menu-panel .xc-menu-item svg, #xc-menu-panel .xc-menu-item img').length");
    check('1.0.8 菜单项无图标（仅文案）', menuIco === 0, menuIco);
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })); true");
    await sleep(200);
    const sel = await js(`(() => {
      const s = document.querySelector('#xc-menu-panel .xc-menu-item.xc-sel');
      return s ? s.textContent.trim() : '';
    })()`);
    check('键盘 ↓ 选中第一项「关于」', sel === '关于', sel);
    await shot('ui-menu-keyboard.png');
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
    await sleep(300);

    /* ---- §3 关于弹窗 ---- */
    await js('window.__xcShellUI.openAbout(); true');
    await sleep(900);
    const about = await js(`(() => {
      const dlg = document.querySelector('.xc-dlg-about');
      if (!dlg) return null;
      const st = dlg.querySelector('.xc-about-status');
      return {
        rows: [...dlg.querySelectorAll('.xc-ver-row')].map(r => r.textContent.replace(/\\s+/g, ' ').trim()),
        status: st ? st.textContent : '', clickable: !!(st && st.classList.contains('xc-clickable'))
      };
    })()`);
    await shot('ui-about.png');
    check('关于弹窗：三版本行', about && about.rows.length === 3, about && about.rows.join(' | '));
    check('关于弹窗：状态行文案（三选一）', about && /当前已经是最新版本|发现新版本 v|检测更新失败，点击重试/.test(about.status), about && about.status);
    /* 状态行可点时再次唤起更新弹窗（§3）；notesFor 取改版要点最长 8 秒，轮询等蒙层 */
    if (about && about.clickable) {
      await js("document.querySelector('.xc-about-status').click(); true");
      let maskUp = false;
      for (let i = 0; i < 20 && !maskUp; i++) {
        await sleep(500);
        maskUp = await js("!!document.querySelector('.xc-upd-mask')");
      }
      if (maskUp) await shot('ui-update-reshow.png');
      check('状态行点击再次唤起更新弹窗', maskUp === true);
      await js("(() => { const b = document.querySelector('.xc-upd-mask button'); if (b) b.click(); return true; })()");
      await sleep(400);
    }
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
    await sleep(300);

    /* ---- §4 配置飞书弹窗 ---- */
    const fakeTest = String(process.env.XC_FEISHU_TEST_FAKE || '');
    await js('window.__xcShellUI.openFeishu(); true');
    await sleep(600);
    const fs0 = await js(`(() => {
      const dlg = document.querySelector('.xc-dlg-feishu');
      if (!dlg) return null;
      const save = [...dlg.querySelectorAll('.xc-btn')].find(b => b.textContent === '保存');
      return { status: dlg.querySelector('.xc-fs-status').textContent, saveDisabled: save ? save.disabled : true };
    })()`);
    await shot('ui-feishu-open.png');
    check('配置飞书：状态行文案', fs0 && /当前：(未配置（走云端通道）|已配置（直连飞书）)/.test(fs0.status), fs0 && fs0.status);
    check('配置飞书：未测试前保存禁用', fs0 && fs0.saveDisabled === true);
    /* 填假凭据 → 测试连接 */
    await js(`(() => {
      const inputs = document.querySelectorAll('.xc-dlg-feishu .xc-input');
      inputs[0].value = 'cli_uismoke0000';
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      inputs[1].value = 'fake_secret_uismoke';
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`);
    await js(`(() => {
      const b = [...document.querySelectorAll('.xc-dlg-feishu .xc-btn')].find(x => x.textContent.indexOf('测试') === 0);
      b.click(); return true;
    })()`);
    await sleep(700);
    const testRes = await js(`(() => {
      const dlg = document.querySelector('.xc-dlg-feishu');
      const r = dlg.querySelector('.xc-fs-result');
      const save = [...dlg.querySelectorAll('.xc-btn')].find(b => b.textContent === '保存');
      return { text: r ? r.textContent : '', saveDisabled: save ? save.disabled : true };
    })()`);
    await shot('ui-feishu-test.png');
    if (fakeTest === 'ok') {
      check('测试成功文案「✅ 连接成功，飞书直连可用」', testRes.text === '✅ 连接成功，飞书直连可用', testRes.text);
      check('测试通过后保存解锁', testRes.saveDisabled === false);
      /* 保存 → toast（§4.4） */
      await js(`(() => {
        const b = [...document.querySelectorAll('.xc-dlg-feishu .xc-btn')].find(x => x.textContent === '保存');
        b.click(); return true;
      })()`);
      await sleep(500);
      const toast1 = await js("(() => { const t = document.querySelector('#xc-toast-root .xc-toast'); return t ? t.textContent : ''; })()");
      await shot('ui-toast-saved.png');
      check('保存 toast「✅ 已保存，正在切换为飞书直连」', toast1 === '✅ 已保存，正在切换为飞书直连', toast1);
      /* 已配置态 → 清除确认 → 清除 toast（§4.5） */
      await js('window.__xcShellUI.openFeishu(); true');
      await sleep(600);
      const fs1 = await js("document.querySelector('.xc-dlg-feishu .xc-fs-status').textContent");
      await shot('ui-feishu-configured.png');
      check('保存后再开：已配置（直连飞书）、secret 不回显',
        fs1 === '当前：已配置（直连飞书）' &&
        (await js("document.querySelectorAll('.xc-dlg-feishu .xc-input')[1].value === ''")));
      await js(`(() => {
        const b = [...document.querySelectorAll('.xc-dlg-feishu .xc-btn')].find(x => x.textContent === '清除配置');
        b.click(); return true;
      })()`);
      await sleep(400);
      const confirmText = await js(`(() => {
        const d = document.querySelector('.xc-dlg-confirm .xc-fs-desc');
        return d ? d.textContent : '';
      })()`);
      await shot('ui-feishu-clear-confirm.png');
      check('清除确认文案（逐字）', confirmText === '清除后本机将改回云端通道，确定清除？', confirmText);
      await js(`(() => {
        const b = [...document.querySelectorAll('.xc-dlg-confirm .xc-btn')].find(x => x.textContent === '清除');
        b.click(); return true;
      })()`);
      await sleep(500);
      const toast2 = await js("(() => { const ts = [...document.querySelectorAll('#xc-toast-root .xc-toast')]; return ts.length ? ts[ts.length - 1].textContent : ''; })()");
      await shot('ui-toast-cleared.png');
      check('清除 toast「✅ 已清除，已改回云端通道」', toast2 === '✅ 已清除，已改回云端通道', toast2);
    } else {
      check('测试失败文案「⚠️ 连接失败：{白名单原因}」',
        testRes.text === '⚠️ 连接失败：' + fakeTest.slice(5), testRes.text);
      check('测试失败保存保持禁用', testRes.saveDisabled === true);
    }
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
    await sleep(300);

    /* ---- §5 大图加载弹窗（数据未就绪时用数据桩截 5 行版式） ---- */
    await js(`(() => {
      if (typeof Store === 'undefined' || !Store || !Store.db || !Store.db.items) {
        window.TABS = ['电影', '剧集', '综艺', '动画', '游戏'];
        window.Store = { db: { items: [] } };
      }
      const app = document.getElementById('app');
      if (app) app.hidden = false;
      return true;
    })()`);
    await js('window.__xcShellUI.openBigImages(); true');
    await sleep(1500);
    const bi = await js(`(() => {
      const rows = [...document.querySelectorAll('.xc-dlg-bigimg .xc-dl-row')];
      return {
        names: rows.map(r => r.querySelector('.xc-dl-name') ? r.querySelector('.xc-dl-name').textContent : ''),
        counts: rows.map(r => r.querySelector('.xc-dl-count') ? r.querySelector('.xc-dl-count').textContent : ''),
        acts: rows.map(r => { const a = r.querySelector('.xc-dl-act'); return a ? a.dataset.act : ''; })
      };
    })()`);
    await shot('ui-bigimages.png');
    check('大图加载弹窗：5 行（电影/剧集/综艺/动画/游戏）', bi.names.join(',') === '电影,剧集,综艺,动画,游戏', bi.names.join(','));
    check('大图加载行：计数与操作按钮渲染', bi.counts.length === 5 && bi.acts.every(a => ['download', 'pause', 'check'].indexOf(a) >= 0), JSON.stringify(bi.counts));
    await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true");
    await sleep(300);
    win.reload();            // 清掉数据桩，恢复真实页面
    await sleep(1500);

    /* ---- 最小尺寸 500×640（修订1） ---- */
    const prev = win.getBounds();
    win.setBounds({ x: Math.max(0, prev.x), y: Math.max(0, prev.y), width: C.WINDOW.minWidth, height: C.WINDOW.minHeight });
    await sleep(600);
    await shot('ui-min-size.png');
    const b2 = win.getBounds();
    check('最小尺寸 500×640 生效', b2.width >= C.WINDOW.minWidth && b2.height >= C.WINDOW.minHeight, JSON.stringify(b2));
    win.setBounds(prev);

    return finishUiSmoke(shots, checks);
  } catch (e) {
    checks.push({ name: '套件异常', ok: false, detail: String(e && e.stack || e) });
    return finishUiSmoke(shots, checks);
  }
}

function finishUiSmoke(shots, checks) {
  const failed = checks.filter(c => !c.ok);
  const result = { version: PKG.version, pass: checks.length - failed.length, fail: failed.length, shots, checks };
  /* 结果先落盘再打日志：mac 上 app.exit 偶发不退出时证据不丢 */
  try {
    const dir = path.join(app.getAppPath(), '.dev', 'ui-smoke-1.0.8');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'result-' + Date.now() + '.json'), JSON.stringify(result, null, 2));
  } catch (e) { /* 忽略 */ }
  console.log('UI_SMOKE_RESULT ' + JSON.stringify(result));
  try { if (server) server.close(); } catch (e) { /* 忽略 */ }
  /* 停掉大图抽验定时器与窗口状态定时器：mac 上进程退出前残留定时器会在窗口销毁后抛错弹窗 */
  try { if (bigimages) bigimages.stop(); } catch (e) { /* 忽略 */ }
  try { if (online) online.stop(); } catch (e) { /* 忽略 */ }
  /* 测试冒烟专用：直接进程级强退（mac 上 app.exit 偶发不退出，会挂住进程） */
  process.exit(failed.length ? 1 : 0);
}

function finishSmoke(code, payload) {
  console.log('SMOKE_RESULT ' + JSON.stringify(payload));
  try { if (server) server.close(); } catch (e) { /* 忽略 */ }
  app.exit(code);
}

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  if (online) online.stop();
  if (bigimages) bigimages.stop();
  try { if (server) server.close(); } catch (e) { /* 忽略 */ }
});
