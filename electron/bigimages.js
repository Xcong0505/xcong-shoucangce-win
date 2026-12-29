/* ============================================================
   大图加载（PRD 1.0.7 §5）：主进程侧的海报大图预加载器
   - 目标：条目字段 poster（http(s)，排除 data: 内联），预加载进
     Electron 磁盘缓存（data\cache，沿用 2GB 上限），让大卡/编辑预览弱网直接命中。
   - 与网页「下载资源」（静态素材 + posterThumb 缩略图）互不替代、互不记账：
     网页账本在网页 localStorage；本账本在 data\bigimages.json（只记已完成）。
   - 队列：全局并发 3、同 URL 去重；优先级 当前视图大类 → 面板顺序 → 条目顺序。
   - 失败：单张最多 5 次 → 永久失败（橙标 + 气泡原因）；继续/重开给新一轮机会。
   - 账本自愈：空闲 2s 后抽验已完成记录是否仍命中缓存，未命中回队列重暖。
   - 不打扰：不弹 toast；关弹窗不打断；不改网页 DOM / 账本 / localStorage。
   ============================================================ */
'use strict';

const C = require('./config');
const paths = require('./paths');

const TAB_ORDER_FALLBACK = ['电影', '剧集', '综艺', '动画', '游戏'];

/* 页面侧预热助手：注入一次，供 executeJavaScript 调用。
   warm(url, timeoutMs, sameOrigin) → Promise；同源走 fetch（可读状态码/可中止），
   跨源走 Image()（避免 CORS 误判，且与网页 <img> 共享同一份缓存）。 */
const HELPER_JS = String.raw`(function () {
  if (window.__xcBi) return true;
  var ctrls = {};
  function warm(url, timeoutMs, sameOrigin) {
    return new Promise(function (resolve, reject) {
      var done = false, ctrl = null, timer = null, img = null;
      function finish(err) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        delete ctrls[url];
        if (err) reject(err); else resolve('ok');
      }
      if (sameOrigin) {
        try { ctrl = new AbortController(); } catch (e) { ctrl = null; }
        ctrls[url] = { abort: function () { if (ctrl) { try { ctrl.abort(); } catch (e) {} } } };
        timer = setTimeout(function () { if (ctrl) { try { ctrl.abort(); } catch (e) {} } finish('timeout'); }, timeoutMs);
        fetch(url, { signal: ctrl ? ctrl.signal : undefined, credentials: 'same-origin', cache: 'default' })
          .then(function (res) {
            if (!res.ok) throw { http: res.status };
            return res.blob();
          })
          .then(function () { finish(null); })
          .catch(function (e) {
            if (e && typeof e === 'object' && e.http) { finish('http:' + e.http); return; }
            var m = String((e && e.message) || e);
            if (/abort/i.test(m)) finish('abort');
            else finish('network');
          });
      } else {
        ctrls[url] = { abort: function () { if (img) { img.onload = img.onerror = null; try { img.src = ''; } catch (e) {} } } };
        timer = setTimeout(function () { finish('timeout'); }, timeoutMs);
        img = new Image();
        img.onload = function () { finish(null); };
        img.onerror = function () { finish('load-error'); };
        img.src = url;
      }
    });
  }
  function abort(url) { var c = ctrls[url]; if (c) { try { c.abort(); } catch (e) {} } delete ctrls[url]; }
  window.__xcBi = { warm: warm, abort: abort };
  return true;
})();`;

/* 抽取页面数据：返回 {ready, view, items:[{tab,id,url,token,sameOrigin}]} */
const EXTRACT_JS = String.raw`(function () {
  function hash(s) { var h = 0; for (var i = 0; i < s.length; i++) { h = (h * 31 + s.charCodeAt(i)) | 0; } return (h >>> 0).toString(36); }
  try {
    if (typeof TABS === 'undefined' || typeof Store === 'undefined' || !Store || !Store.db || !Store.db.items) {
      return { ready: false };
    }
    var view = '';
    try { view = (typeof App !== 'undefined' && App && App.view) || ''; } catch (e) {}
    var items = [];
    TABS.forEach(function (tab) {
      var list = [];
      try { list = Store.getItems(tab) || []; } catch (e) { list = []; }
      list.forEach(function (it) {
        var raw = (it && it.poster == null) ? '' : String(it.poster);
        if (!raw || raw.indexOf('data:') === 0) return;      // 不计入：空 / data: 内联
        var abs = null, sameOrigin = false;
        try {
          var u = new URL(raw, location.href);
          if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
          abs = u.href;
          sameOrigin = (u.origin === location.origin);
        } catch (e) { return; }
        var token = '';
        try { token = new URL(abs).searchParams.get('v') || ''; } catch (e) {}
        if (!token) token = hash(abs);                        // 无 v 参数：用 URL 哈希作稳定 token
        items.push({ tab: tab, id: it.id, url: abs, token: token, sameOrigin: sameOrigin });
      });
    });
    return { ready: true, view: view, tabs: TABS.slice(), items: items };
  } catch (e) {
    return { ready: false, err: String((e && e.message) || e) };
  }
})();`;

function hashStr(s) {
  let h = 0;
  for (let i = 0; i < String(s).length; i++) h = (h * 31 + String(s).charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

function mapReason(v) {
  const s = typeof v === 'string' ? v : String((v && v.message) || v || '');
  const m = /^http:(\d+)$/.exec(s);
  if (m) return 'HTTP ' + m[1];
  if (s === 'timeout') return '请求超时';
  if (s === 'network') return '网络异常';
  if (s === 'load-error') return '加载失败';
  return '请求失败';
}

/**
 * @param {object} opt
 * @param {import('electron').BrowserWindow} opt.win
 * @param {function} opt.log
 */
function createBigImages(opt) {
  const win = opt.win;
  const log = opt.log || (() => {});
  const ledgerFile = paths.bigImagesFile();

  const CONCURRENCY = C.BIGIMAGES.CONCURRENCY;
  const MAX_TRIES = C.BIGIMAGES.MAX_TRIES;
  const TIMEOUT_MS = C.BIGIMAGES.TIMEOUT_MS;
  const AUDIT_DELAY_MS = C.BIGIMAGES.AUDIT_DELAY_MS;

  let ledger = { tabs: {} };
  let jobs = [];                 // 全部任务
  let byTab = {};                // tab → [job]
  let tabOrder = TAB_ORDER_FALLBACK.slice();
  let currentView = '';
  let ready = false;
  let started = false;
  let helperInjected = false;
  let queue = [];                // 待执行 job
  let active = new Set();        // 执行中 job
  let inflight = new Map();      // url → Promise（去重）
  let pausedTabs = new Set();
  let seq = 0;
  let auditTimer = null;
  let auditing = false;
  const audited = new Set();
  let pushTimer = null;
  let lastPush = '';
  let stopped = false;

  /* ---------------- 账本 ---------------- */
  function loadLedger() {
    const j = paths.readJson(ledgerFile, null);
    if (j && j.tabs && typeof j.tabs === 'object') return j;
    return { tabs: {} };
  }
  function saveLedger() {
    try { paths.writeJsonAtomic(ledgerFile, ledger); } catch (e) { log('大图账本写入失败：' + (e && e.message)); }
  }

  /* ---------------- 数据抽取 ---------------- */
  async function extract() {
    if (!win || win.isDestroyed()) return { ready: false };
    try {
      const r = await win.webContents.executeJavaScript(EXTRACT_JS, true);
      return r && typeof r === 'object' ? r : { ready: false };
    } catch (e) {
      return { ready: false, err: String(e && e.message || e) };
    }
  }

  async function ensureHelper() {
    if (helperInjected) return true;
    if (!win || win.isDestroyed()) return false;
    try {
      await win.webContents.executeJavaScript(HELPER_JS, true);
      helperInjected = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  /* ---------------- 任务构建 ---------------- */
  function buildJobs(data) {
    // tab 顺序以网页 TABS 为准（即使某类 0 条也保留 5 行）
    tabOrder = (data.tabs && data.tabs.length) ? data.tabs.slice() : TAB_ORDER_FALLBACK.slice();
    currentView = data.view || '';
    ready = !!data.ready;
    jobs = [];
    byTab = {};
    tabOrder.forEach(t => { byTab[t] = []; });

    const ledgerTabs = ledger.tabs || {};
    data.items.forEach((it, idx) => {
      const tabJobs = byTab[it.tab] || (byTab[it.tab] = []);
      const entry = (ledgerTabs[it.tab] || {})[it.id];
      let state = 'idle';
      if (entry && entry.v === it.token) state = 'done';
      const job = {
        tab: it.tab, id: it.id, url: it.url, token: it.token, sameOrigin: it.sameOrigin,
        state, tries: 0, reason: '', seq: ++seq, pri: 0, run: null
      };
      tabJobs.push(job);
      jobs.push(job);
    });

    // 对账裁剪：删除/换图后作废旧账本
    let dirty = false;
    tabOrder.forEach(tab => {
      const cur = {};
      (byTab[tab] || []).forEach(j => { cur[j.id] = j.token; });
      const lt = ledgerTabs[tab];
      if (!lt) return;
      Object.keys(lt).forEach(id => {
        if (!(id in cur) || lt[id].v !== cur[id]) { delete lt[id]; dirty = true; }
      });
      if (!Object.keys(lt).length) { delete ledgerTabs[tab]; dirty = true; }
    });
    if (dirty) saveLedger();

    // 优先级：当前视图大类 → 面板顺序 → 条目顺序
    jobs.forEach(j => {
      const tabIdx = tabOrder.indexOf(j.tab);
      j.pri = (j.tab === currentView) ? 1 : 10 + (tabIdx < 0 ? 99 : tabIdx);
    });
  }

  /* ---------------- 队列调度 ---------------- */
  function enqueue(job) {
    if (!job || job.state === 'active' || job.state === 'done') return;
    if (pausedTabs.has(job.tab)) return;
    job.state = 'queued';
    job.notBefore = 0;
    queue.push(job);
  }

  function autoEnqueue() {
    tabOrder.forEach(tab => {
      if (pausedTabs.has(tab)) return;
      (byTab[tab] || []).forEach(j => { if (j.state === 'idle') enqueue(j); });
    });
  }

  function takeNext() {
    let best = null, bestKey = Infinity;
    for (let i = 0; i < queue.length; i++) {
      const j = queue[i];
      if (j.state !== 'queued') continue;
      if (pausedTabs.has(j.tab)) continue;
      const key = j.pri * 1e6 + j.seq;
      if (key < bestKey) { best = j; bestKey = key; }
    }
    if (!best) return null;
    queue.splice(queue.indexOf(best), 1);
    return best;
  }

  function start(job) {
    job.state = 'active';
    active.add(job);
    schedulePush();

    let run = inflight.get(job.url);
    if (!run) {
      run = win.webContents.executeJavaScript(
        'window.__xcBi.warm(' + JSON.stringify(job.url) + ', ' + TIMEOUT_MS + ', ' + (job.sameOrigin ? 'true' : 'false') + ')'
      ).then(
        () => 'ok',
        v => { throw (v instanceof Error) ? v : new Error(String(v)); }
      );
      inflight.set(job.url, run);
    }
    job.run = run;
    run.then(
      () => { if (job.state === 'active') succeed(job); },
      err => {
        if (job.state !== 'active') return;
        const msg = String((err && err.message) || err);
        if (/abort/i.test(msg)) {
          // 暂停导致的中止：不计失败，回队列
          release(job);
          job.state = 'idle';
          enqueue(job);
          schedulePush();
          pump();
          return;
        }
        fail(job, err);
      }
    ).finally(() => {
      if (inflight.get(job.url) === run) inflight.delete(job.url);
    });
  }

  function release(job) {
    active.delete(job);
    job.run = null;
  }

  function succeed(job) {
    release(job);
    job.state = 'done';
    job.tries = 0;
    job.reason = '';
    const lt = ledger.tabs[job.tab] || (ledger.tabs[job.tab] = {});
    lt[job.id] = { v: job.token, at: Date.now() };
    saveLedger();
    schedulePush();
    pump();
  }

  function fail(job, err) {
    release(job);
    if (job.state !== 'active') { pump(); return; }
    job.tries = (job.tries || 0) + 1;
    job.reason = mapReason(err);
    job.state = job.tries >= MAX_TRIES ? 'permanent' : 'failed';
    schedulePush();
    pump();
  }

  function pump() {
    if (stopped) return;
    while (active.size < CONCURRENCY) {
      const job = takeNext();
      if (!job) break;
      start(job);
    }
    schedulePush();
    maybeAudit();
  }

  /* ---------------- 账本自愈 ---------------- */
  function maybeAudit() {
    if (auditTimer || auditing) return;
    if (active.size || queue.length) return;
    auditTimer = setTimeout(() => { auditTimer = null; auditNext(); }, AUDIT_DELAY_MS);
  }

  function auditNext() {
    if (auditing || stopped) return;
    if (!win || win.isDestroyed()) return;
    if (active.size || queue.length) return;
    // 当前视图大类优先，其余按面板顺序
    const order = [];
    if (currentView && byTab[currentView]) order.push(currentView);
    tabOrder.forEach(t => { if (order.indexOf(t) < 0) order.push(t); });
    let pick = null;
    for (let i = 0; i < order.length && !pick; i++) {
      const tab = order[i];
      if (pausedTabs.has(tab)) continue;
      (byTab[tab] || []).forEach(j => {
        if (!pick && j.state === 'done' && !audited.has(j.url)) pick = j;
      });
    }
    if (!pick) return;
    audited.add(pick.url);
    auditing = true;
    const t0 = Date.now();
    let run;
    try {
      run = win.webContents.executeJavaScript(
        'window.__xcBi.warm(' + JSON.stringify(pick.url) + ', ' + TIMEOUT_MS + ', ' + (pick.sameOrigin ? 'true' : 'false') + ')'
      );
    } catch (e) {
      /* 窗口在定时器回调到达前被销毁：静默放弃本轮抽验 */
      auditing = false;
      return;
    }
    run.then(
      () => {
        auditing = false;
        if (stopped || !win || win.isDestroyed()) return;
        const hit = (Date.now() - t0) < 300;
        setTimeout(() => { if (!stopped && win && !win.isDestroyed()) auditKick(); }, hit ? 0 : 600);
      },
      () => {
        auditing = false;
        if (stopped) return;
        // 缓存丢失且重取失败：作废账本，交回队列
        const lt = ledger.tabs[pick.tab];
        if (lt && lt[pick.id]) { delete lt[pick.id]; saveLedger(); }
        pick.state = 'idle';
        pick.tries = 0;
        enqueue(pick);
        schedulePush();
        auditKick();
      }
    );
  }

  function auditKick() {
    if (active.size || queue.length) { pump(); return; }
    auditNext();
  }

  /* ---------------- 状态推送 ---------------- */
  function snapshot() {
    const rows = tabOrder.map(tab => {
      const list = byTab[tab] || [];
      let done = 0, permanent = 0, failed = 0, running = 0;
      const reasons = [];
      list.forEach(j => {
        if (j.state === 'done') done++;
        else if (j.state === 'permanent') { permanent++; if (j.reason && reasons.indexOf(j.reason) < 0) reasons.push(j.reason); }
        else if (j.state === 'failed') failed++;
        else if (j.state === 'active' || j.state === 'queued') running++;
      });
      const total = list.length;
      let state;
      if (total === 0 || done === total) state = 'done';
      else if (pausedTabs.has(tab)) state = 'paused';
      else if (running > 0) state = 'running';
      else if (failed || permanent) state = 'paused';
      else state = 'idle';
      return { tab, done, total, state, permanent, reasons };
    });
    return { rows, ready };
  }

  function schedulePush() {
    if (pushTimer) return;
    pushTimer = setTimeout(() => {
      pushTimer = null;
      if (stopped || !win || win.isDestroyed()) return;
      const snap = snapshot();
      const sig = JSON.stringify(snap.rows);
      if (sig === lastPush) return;
      lastPush = sig;
      try { win.webContents.send('xc:shell-event', { type: 'bigimages', rows: snap.rows }); } catch (e) { /* 忽略 */ }
    }, 150);
  }

  /* ---------------- 对外 API ---------------- */
  async function prepare() {
    const data = await extract();
    if (!data || !data.ready) { ready = false; return snapshot(); }
    buildJobs(data);
    return snapshot();
  }

  /** 打开弹窗时调用：抽取数据 + 自动入队 + 开跑（幂等） */
  async function open() {
    await prepare();
    if (!ready) return snapshot();
    if (!started) {
      started = true;
      await ensureHelper();
      autoEnqueue();
      pump();
    }
    return snapshot();
  }

  /** 行操作：pause / continue */
  async function rowAction(tab, action) {
    const list = byTab[tab] || [];
    if (action === 'pause') {
      pausedTabs.add(tab);
      list.forEach(j => {
        if (j.state === 'queued') { j.state = 'idle'; const i = queue.indexOf(j); if (i >= 0) queue.splice(i, 1); }
        else if (j.state === 'active') {
          j.state = 'idle';
          if (j.run) { try { win.webContents.executeJavaScript('window.__xcBi.abort(' + JSON.stringify(j.url) + ')'); } catch (e) {} }
          release(j);
        }
      });
      // 释放的并发度让给其他行
      schedulePush();
      pump();
    } else if (action === 'continue') {
      pausedTabs.delete(tab);
      list.forEach(j => {
        if (j.state === 'permanent') { j.tries = 0; j.state = 'idle'; j.reason = ''; }
      });
      list.forEach(j => { if (j.state === 'idle' || j.state === 'failed') enqueue(j); });
      schedulePush();
      pump();
    }
    return snapshot();
  }

  /** 页面重新加载后重置助手注入标记（队列状态保留，下次 warm 会重新注入） */
  function resetHelper() { helperInjected = false; }

  function stop() {
    stopped = true;
    if (auditTimer) { clearTimeout(auditTimer); auditTimer = null; }
    if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
    active.forEach(j => { if (j.run) { try { win.webContents.executeJavaScript('window.__xcBi.abort(' + JSON.stringify(j.url) + ')'); } catch (e) {} } });
  }

  return { open, rowAction, prepare, snapshot, resetHelper, stop, _jobs: () => jobs };
}

module.exports = { createBigImages };