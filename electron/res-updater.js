/* ============================================================
   通道 B：资源包静默热更新（PRD §4.2 / §4.5）
   - 后台查 res.json：本地版本 < 清单版本 且 minShell ≤ 当前外壳 → 静默下载
   - 校验 size + sha256 → 解压到 res\.next → 写 .res-pending.json
   - 下次启动前原子切换：res → res\.prev，.next → res；校验启动健康后标 ok
   - 上次切换后未通过启动校验 → 自动回滚 res\.prev（一次）
   - 全程无 UI；失败静默，保留当前版本
   测试开关：XC_RES_MANIFEST（清单地址覆盖）、XC_RES_DELAY_MS（检查延迟）
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./config');
const P = require('./paths');

const PENDING_NAME = '.res-pending.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 语义版本比较（忽略前导 v，缺失段按 0）：a>b 返 1，a<b 返 -1 */
function cmpVer(a, b) {
  const norm = v => String(v || '0').trim().replace(/^v/i, '').split(/[.+-]/).slice(0, 3)
    .map(n => parseInt(n, 10) || 0);
  const x = norm(a), y = norm(b);
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}

const pendingFile = () => path.join(P.rootDir(), PENDING_NAME);
const nextDir = () => path.join(P.rootDir(), '.res-next');
const prevDir = () => path.join(P.rootDir(), '.res-prev');

/** 已安装资源包版本：current.json 优先，其次包内 web/VERSION，最后 0.0.0 */
function installedVersion() {
  const cur = P.readCurrent();
  if (cur.resVersion) return cur.resVersion;
  try { return fs.readFileSync(path.join(P.webDir(), 'VERSION'), 'utf8').trim() || '0.0.0'; } catch (e) { return '0.0.0'; }
}

/** 启动时调用：先处理上次异常，再应用已就绪的新包（同步，必须在起服务之前） */
function applyPendingRes() {
  const cur = P.readCurrent();

  /* 1) 上次切换后未通过启动校验 → 回滚 */
  if (cur.resState === 'applying' && fs.existsSync(path.join(prevDir(), 'web'))) {
    try {
      fs.rmSync(P.resDir(), { recursive: true, force: true });
      fs.renameSync(prevDir(), P.resDir());
      P.writeCurrent(Object.assign(P.readCurrent(), {
        resVersion: cur.resPrevVersion || '0.0.0',
        resState: 'ok'
      }));
      P.log('资源包启动校验失败，已回滚到 ' + (cur.resPrevVersion || '上一版'));
    } catch (e) {
      P.log('资源包回滚失败：' + (e && e.message));
    }
  }

  /* 2) 应用已就绪的新包 */
  const pending = P.readJson(pendingFile(), null);
  const ready = pending && pending.version && fs.existsSync(path.join(nextDir(), 'web', 'index.html'));
  if (ready) {
    try {
      if (fs.existsSync(P.resDir())) {
        fs.rmSync(prevDir(), { recursive: true, force: true });
        fs.renameSync(P.resDir(), prevDir());
      }
      fs.renameSync(nextDir(), P.resDir());
      fs.rmSync(pendingFile(), { force: true });
      P.writeCurrent(Object.assign(P.readCurrent(), {
        resVersion: pending.version,
        resPrevVersion: cur.resVersion || '0.0.0',
        resState: 'applying',
        resAppliedAt: new Date().toISOString()
      }));
      P.log('已应用资源包 ' + pending.version + '（启动校验中）');
    } catch (e) {
      P.log('资源包切换失败：' + (e && e.message));
      fs.rmSync(nextDir(), { recursive: true, force: true });
    }
  } else if (pending) {
    /* 包不完整：丢弃，等下次检查重下 */
    fs.rmSync(nextDir(), { recursive: true, force: true });
    fs.rmSync(pendingFile(), { force: true });
    P.log('资源包临时目录不完整，已丢弃');
  } else if (fs.existsSync(nextDir())) {
    fs.rmSync(nextDir(), { recursive: true, force: true });
  }
}

/** 启动成功后调用：确认新包可用，把 applying 落成 ok；页面异常则留给下次启动回滚 */
async function markResHealthy(win, timeoutMs) {
  if (P.readCurrent().resState !== 'applying') return true;
  const deadline = Date.now() + (timeoutMs || 8000);
  while (Date.now() < deadline) {
    let ok = false;
    try {
      ok = await win.webContents.executeJavaScript(
        "(() => !!(document.querySelector('.lock-card') || document.getElementById('app')))()"
      );
    } catch (e) { /* 页面还没准备好 */ }
    if (ok) {
      P.writeCurrent(Object.assign(P.readCurrent(), { resState: 'ok' }));
      P.log('资源包启动校验通过：' + P.readCurrent().resVersion);
      return true;
    }
    await sleep(400);
  }
  P.log('资源包启动校验未通过，下次启动将回滚');
  return false;
}

/* ---------- 网络 ---------- */
async function fetchBuf(url, ms, onProgress) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ac.signal, cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const total = Number(r.headers.get('content-length')) || 0;
    const chunks = [];
    let size = 0;
    if (r.body && typeof r.body.getReader === 'function') {
      const reader = r.body.getReader();
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        chunks.push(step.value);
        size += step.value.length;
        if (onProgress) onProgress(size, total);
      }
      return Buffer.concat(chunks);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (onProgress) onProgress(buf.length, total);
    return buf;
  } finally { clearTimeout(timer); }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function extractRes(zipPath, target) {
  const AdmZip = require('adm-zip');
  const zip = new AdmZip(zipPath);
  for (const e of zip.getEntries()) {
    const n = String(e.entryName || '').replace(/\\/g, '/');
    if (n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.split('/').includes('..')) {
      throw new Error('压缩包路径不合法：' + n);
    }
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  zip.extractAllTo(target, true);
  if (!fs.existsSync(path.join(target, 'web', 'index.html'))) {
    throw new Error('资源包缺少 web/index.html');
  }
}

/** 后台检查并预备新资源包；返回状态供日志/冒烟断言。
   opts.onProgress(bytes, total)：资源包下载进度（首启加载页用） */
async function checkAndPrepare(shellVersion, opts) {
  const onProgress = (opts && opts.onProgress) || null;
  const manifestUrl = process.env.XC_RES_MANIFEST || C.RES_MANIFEST_URL;
  const manifest = JSON.parse((await fetchBuf(manifestUrl, 15000)).toString('utf8'));
  for (const k of ['version', 'size', 'sha256', 'url']) {
    if (!manifest[k]) throw new Error('清单缺少字段 ' + k);
  }

  const installed = installedVersion();
  if (cmpVer(manifest.version, installed) <= 0) {
    return { state: 'up-to-date', installed, manifest: manifest.version };
  }
  if (manifest.minShell && cmpVer(shellVersion, manifest.minShell) < 0) {
    P.log('资源包 ' + manifest.version + ' 需要外壳 ≥ ' + manifest.minShell + '，当前 ' + shellVersion + '，跳过');
    return { state: 'needs-shell', manifest: manifest.version };
  }

  const updatesDir = path.join(P.dataDir(), 'updates');
  fs.mkdirSync(updatesDir, { recursive: true });
  const zipPath = path.join(updatesDir, 'res-' + String(manifest.version).replace(/^v/i, '') + '.zip');

  P.log('资源包下载中：' + manifest.version + '（' + (manifest.size / 1024).toFixed(0) + ' KB）');
  const buf = await fetchBuf(manifest.url, 180000, onProgress);
  try {
    if (Number(manifest.size) && buf.length !== Number(manifest.size)) {
      throw new Error('大小不符：' + buf.length + ' ≠ ' + manifest.size);
    }
    if (sha256(buf).toLowerCase() !== String(manifest.sha256).toLowerCase()) {
      throw new Error('sha256 不符');
    }
    fs.writeFileSync(zipPath, buf);
    extractRes(zipPath, nextDir());
    P.writeJsonAtomic(pendingFile(), { version: manifest.version, at: new Date().toISOString() });
    P.log('资源包已就绪，下次启动生效：' + manifest.version);
    return { state: 'ready', manifest: manifest.version, installed };
  } finally {
    try { fs.rmSync(zipPath, { force: true }); } catch (e) { /* 忽略 */ }
  }
}

/** 启动后台调度：不阻塞首屏，失败只记日志 */
function scheduleResCheck(shellVersion) {
  const delay = process.env.XC_RES_DELAY_MS != null ? Number(process.env.XC_RES_DELAY_MS) : 5000;
  setTimeout(async () => {
    try {
      const r = await checkAndPrepare(shellVersion);
      P.log('资源包检查：' + r.state + (r.manifest ? '（清单 ' + r.manifest + '，本地 ' + (r.installed || '') + '）' : ''));
    } catch (e) {
      P.log('资源包检查失败：' + (e && e.message || e));
    }
  }, delay);
}

module.exports = { applyPendingRes, markResHealthy, scheduleResCheck, cmpVer, installedVersion, checkAndPrepare };
