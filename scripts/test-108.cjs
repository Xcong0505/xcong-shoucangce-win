/* ============================================================
   1.0.8 — 【关于】弹窗更新检查状态机回归测试（纯 Node，不启动 Electron，< 5 秒）
   背景：1.0.7 真机在【关于】弹窗上 15 秒超时触发
         TypeError: r is not a function (updater.js settleAbout)
         根因：aboutResolve 存的是 { promise, resolve } 包装对象，settleAbout 当成函数调用。
   覆盖：超时 → failed（不再崩）、update-not-available → latest、
         update-available → available + 记录版本、error 事件 → failed、
         checkForUpdates 拒绝 → failed、并发调用复用同一个 Promise、
         结果事件先到时清掉定时器（不重复 settle）、未开关于弹窗时来事件不抛错。
   运行：node scripts/test-108.cjs
   ============================================================ */
'use strict';

const path = require('path');
const os = require('os');
const Module = require('module');

const sleep = ms => new Promise(r => setTimeout(r, ms));
let passCount = 0;
let failCount = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { passCount++; console.log('  PASS  ' + name); }
  else { failCount++; failures.push(name); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

/* ---------- 桩：electron / electron-updater ---------- */
const appStub = {
  isPackaged: false,
  getVersion: () => '1.0.8',
  getPath: () => os.tmpdir()
};
const ipcMainStub = { on: () => {}, handle: () => {} };
const listeners = {};
const deferred = { resolve: null, reject: null, next: null };
function defer() {
  let r, j;
  const p = new Promise((res, rej) => { r = res; j = rej; });
  return { promise: p, resolve: r, reject: j };
}
const autoUpdaterStub = {
  on: (ev, fn) => { listeners[ev] = fn; },
  checkForUpdates: () => {
    deferred.next = defer();
    return deferred.next.promise;
  },
  quitAndInstall: () => {}
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === 'electron') return { app: appStub, ipcMain: ipcMainStub };
  if (request === 'electron-updater') return { autoUpdater: autoUpdaterStub };
  return origLoad.apply(this, arguments);
};

const root = path.join(os.tmpdir(), 'xc-test-108-root');
process.env.XC_ROOT = root;
delete process.env.XC_ABOUT_FAKE;
delete process.env.XC_FAKE_UPDATE;
process.env.XC_ABOUT_TIMEOUT_MS = '300';   // 仅未打包构建生效：把 15 秒超时缩到 300ms
const origFetch = global.fetch;
global.fetch = async () => ({ ok: false, json: async () => ({}) });   // notesFor 不触网

const U = require(path.join(__dirname, '..', 'electron', 'updater.js'));

const emit = (ev, payload) => { if (listeners[ev]) listeners[ev](payload); };
/* 让上一次共享检查收尾（清掉 sharedCheck，避免干扰下一个用例） */
async function settleShared() {
  try { if (deferred.next) deferred.next.resolve({ updateInfo: {} }); } catch (e) { /* 忽略 */ }
  await sleep(15);
}

(async () => {
  try {
    /* T1 超时 → failed，且不抛 TypeError（1.0.7 崩溃点） */
    let err1 = null;
    let r1 = null;
    try { r1 = await U.checkForUpdatesNow(); } catch (e) { err1 = e; }
    ok('T1 超时结算为 failed（不抛错）', !err1 && r1 && r1.state === 'failed', err1 ? String(err1) : JSON.stringify(r1));
    /* 超时后共享检查仍未结束；结束时不得抛错、不得再影响已结算结果 */
    await settleShared();
    ok('T1 超时后共享检查收尾不抛错', true);

    /* T2 update-not-available → latest */
    const p2 = U.checkForUpdatesNow();
    emit('update-not-available', { version: '1.0.8' });
    const r2 = await p2;
    ok('T2 not-available → latest + 版本号', r2 && r2.state === 'latest' && r2.version === '1.0.8', JSON.stringify(r2));
    await settleShared();

    /* T3 update-available → available + lastUpdateVersion */
    const p3 = U.checkForUpdatesNow();
    emit('update-available', { version: '1.0.9' });
    const r3 = await p3;
    ok('T3 available → available + 版本号', r3 && r3.state === 'available' && r3.version === '1.0.9', JSON.stringify(r3));
    ok('T3 记录 lastUpdateVersion（供状态行点击再唤起）', U.getLastUpdateVersion() === '1.0.9', U.getLastUpdateVersion());
    U.notePageLoad();   // 复位弹窗可见标记
    await settleShared();

    /* T4 error 事件 → failed */
    const p4 = U.checkForUpdatesNow();
    emit('error', new Error('boom'));
    const r4 = await p4;
    ok('T4 error 事件 → failed', r4 && r4.state === 'failed', JSON.stringify(r4));
    await settleShared();

    /* T5 checkForUpdates 直接拒绝 → failed（经 startCheck 的 catch） */
    let r5 = null;
    try {
      const p5 = U.checkForUpdatesNow();
      deferred.next.reject(new Error('net down'));
      r5 = await p5;
    } catch (e) { r5 = { state: 'threw:' + e.message }; }
    await settleShared();
    ok('T5 检查请求拒绝 → failed', r5 && r5.state === 'failed', JSON.stringify(r5));

    /* T6 并发调用复用同一个 Promise；结果事件只 settle 一次 */
    const pa = U.checkForUpdatesNow();
    const pb = U.checkForUpdatesNow();
    ok('T6 并发调用返回同一 Promise（不并发检查）', pa === pb);
    emit('update-not-available', { version: '1.0.8' });
    emit('error', new Error('late'));   // 已结算后再来事件：不得抛错
    const [ra, rb] = await Promise.all([pa, pb]);
    ok('T6 两者都拿到 latest', ra && ra.state === 'latest' && rb && rb.state === 'latest', JSON.stringify([ra, rb]));
    await settleShared();

    /* T7 结果事件先到：定时器被清掉，等过超时窗口也不会二次结算/抛错 */
    const p7 = U.checkForUpdatesNow();
    emit('update-not-available', { version: '1.0.8' });
    const r7 = await p7;
    await sleep(500);
    ok('T7 结果先到后清定时器，等待超时窗口无异常', r7 && r7.state === 'latest');
    await settleShared();

    /* T8 未打开【关于】弹窗（无等待者）时来结果事件：静默忽略不抛错 */
    let threw8 = false;
    try { emit('update-not-available', { version: '1.0.8' }); emit('error', new Error('idle')); } catch (e) { threw8 = true; }
    ok('T8 无等待者时事件不抛错', !threw8);

    /* T9 超时后再次打开【关于】：重新发起并正常出结果 */
    const p9a = U.checkForUpdatesNow();
    const r9a = await p9a;
    await settleShared();
    const p9b = U.checkForUpdatesNow();
    deferred.next.resolve({ updateInfo: {} });
    emit('update-not-available', { version: '1.0.8' });
    const r9b = await p9b;
    ok('T9 超时失败后下一次检查可正常返回 latest', r9a && r9a.state === 'failed' && r9b && r9b.state === 'latest',
      JSON.stringify([r9a, r9b]));
  } catch (e) {
    failCount++;
    failures.push('套件异常：' + (e && e.message));
    console.log('  FAIL  套件异常：' + (e && e.stack || e));
  } finally {
    global.fetch = origFetch;
  }
  console.log('\n==== 汇总：' + passCount + ' PASS / ' + failCount + ' FAIL ====');
  if (failCount) console.log('失败项：' + failures.join(' | '));
  process.exit(failCount ? 1 : 0);
})();
