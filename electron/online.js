/* ============================================================
   在线状态监测（PRD 1.0.5）
   - 外壳主进程直接请求本地服务 GET /api/health（带会话 cookie 与 Referer）
   - 五档：全通 / 设计内CF模式（feishu:'na'，不显示提示条）/ 降级·CF断 /
     降级·飞书断 / 全断（本地服务不可达也归全断；CF 断且 feishu:'na' 同归全断）
   - 30 秒轮询；「重试」立即探（?fresh=1）；档位变化后 5 秒追加一次复核（?fresh=1）
   - 档位变化写日志：在线状态：cf=ok/fail feishu=ok/fail/na → 档位
   - 真离线（全断）/页面加载失败：复核转好后自动刷新页面；
     降级态只换档不 reload；本地服务不可达时重试先确认本地存活再探
   - A 通道更新弹窗显示期间不叠加提示条，关闭后恢复当前档位
   - 首启加载页期间不启动、不显示
   测试开关：XC_PROBE_MS（轮询间隔覆盖）、XC_PROBE_FETCH_MS（单次 fetch 超时）
   ============================================================ */
'use strict';

const net = require('net');
const Offline = require('./offline');

const TIERS = {
  OK: 'ok',
  CF_MODE: 'cf-mode',          // 设计内 CF 模式：feishu:'na'（未配置凭据 / 无函数文件）
  CF_DOWN: 'cf-down',
  FEISHU_DOWN: 'feishu-down',
  ALL_DOWN: 'all-down'
};
const TIER_LABEL = {
  ok: '全通',
  'cf-mode': '设计内CF模式',
  'cf-down': '降级·CF断',
  'feishu-down': '降级·飞书断',
  'all-down': '全断'
};
const POLL_MS = 30000;
const FOLLOW_UP_MS = 5000;
const LOAD_RETRY_MS = 10000;
const FETCH_TIMEOUT_MS = 8000;   // 服务端两条线路各 5 秒超时，留出余量

function tierOf(cf, feishu) {
  /* 设计内 CF 模式：飞书直连本就不启用 → 只看 CF；CF 断即全断（无备用线路） */
  if (feishu === 'na') return cf ? TIERS.CF_MODE : TIERS.ALL_DOWN;
  if (cf && feishu) return TIERS.OK;
  if (!cf && !feishu) return TIERS.ALL_DOWN;
  return cf ? TIERS.FEISHU_DOWN : TIERS.CF_DOWN;
}

function feishuTxt(v) {
  return v === 'na' ? 'na' : (v ? 'ok' : 'fail');
}

function tcpAlive(port, ms) {
  return new Promise(resolve => {
    const sock = net.connect({ host: '127.0.0.1', port });
    let done = false;
    const fin = ok => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { /* 忽略 */ }
      resolve(ok);
    };
    sock.setTimeout(ms || 1000);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
  });
}

/**
 * @param {object} opt
 * @param {function} opt.log
 * @param {function} opt.local          () => { port, token } | null
 * @param {function} opt.win            () => BrowserWindow | null
 * @param {function} opt.bootstrapping  () => boolean
 * @param {function} opt.promptVisible  () => boolean  A 通道更新弹窗是否可见
 * @param {function} opt.reload         () => void
 * @param {function} [opt.fetchImpl]    测试可替换
 */
function createOnlineStatus(opt) {
  const log = opt.log || (() => {});
  const local = opt.local || (() => null);
  const getWin = opt.win || (() => null);
  const isBootstrapping = opt.bootstrapping || (() => false);
  const isPromptVisible = opt.promptVisible || (() => false);
  const fetchImpl = opt.fetchImpl || fetch;
  const intervalMs = Number(process.env.XC_PROBE_MS) > 0 ? Number(process.env.XC_PROBE_MS) : POLL_MS;
  const fetchTimeoutMs = Number(process.env.XC_PROBE_FETCH_MS) > 0
    ? Number(process.env.XC_PROBE_FETCH_MS) : FETCH_TIMEOUT_MS;

  let active = false;
  let tier = null;             // null = 尚未探测
  let timer = null;
  let followTimer = null;
  let loadRetryTimer = null;
  let checking = false;
  let pendingFresh = false;
  let loadFailed = false;
  let generation = 0;

  function wc() {
    const w = getWin();
    if (!w || w.isDestroyed()) return null;
    const c = w.webContents;
    return c && !c.isDestroyed() ? c : null;
  }

  function clearFollowUp() {
    if (followTimer) { clearTimeout(followTimer); followTimer = null; }
  }

  function clearLoadRetry() {
    if (loadRetryTimer) { clearInterval(loadRetryTimer); loadRetryTimer = null; }
  }

  function scheduleFollowUp() {
    clearFollowUp();
    const gen = generation;
    followTimer = setTimeout(() => {
      followTimer = null;
      if (gen !== generation) return;
      tick(true);
    }, FOLLOW_UP_MS);
  }

  function startLoadRetry() {
    if (loadRetryTimer) return;
    const gen = generation;
    loadRetryTimer = setInterval(() => {
      if (gen !== generation || !active || !loadFailed) return;
      tick(true);
    }, LOAD_RETRY_MS);
  }

  async function showTier(t) {
    const c = wc();
    if (!c) return;
    if (!t || t === TIERS.OK || t === TIERS.CF_MODE || isPromptVisible()) {
      await Offline.hide(c);
      return;
    }
    await Offline.apply(c, t);
  }

  async function probeLocal(fresh) {
    const loc = local();
    if (!loc || !loc.port) return { reachable: false, cf: false, feishu: false };
    const base = 'http://127.0.0.1:' + loc.port;
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), fetchTimeoutMs);
    try {
      const r = await fetchImpl(base + '/api/health' + (fresh ? '?fresh=1' : ''), {
        headers: {
          accept: 'application/json',
          cookie: 'xc_shell=' + loc.token,
          referer: base + '/'
        },
        signal: ac.signal
      });
      if (!r.ok) return { reachable: false, cf: false, feishu: false };
      const j = await r.json();
      const fOk = !!j && (j.feishu === true || j.feishu === false || j.feishu === 'na');
      if (!j || typeof j.cf !== 'boolean' || !fOk) {
        return { reachable: false, cf: false, feishu: false };
      }
      return { reachable: true, cf: j.cf, feishu: j.feishu, reason: j.reason || '' };
    } catch (e) {
      return { reachable: false, cf: false, feishu: false };
    } finally {
      clearTimeout(t);
    }
  }

  async function applyResult(r, gen) {
    if (gen !== generation) return;
    const newTier = r.reachable ? tierOf(r.cf, r.feishu) : TIERS.ALL_DOWN;
    const prev = tier;
    const changed = newTier !== prev;
    if (changed) {
      tier = newTier;
      log('在线状态：cf=' + (r.cf ? 'ok' : 'fail') + ' feishu=' + feishuTxt(r.feishu)
        + ' → ' + TIER_LABEL[newTier]);
      if (!r.reachable) log('在线状态探针：本地服务不可达，按全断处理');
    }
    if (gen !== generation) return;

    /* 自动刷新页面：页面加载失败态复核本地服务可用；真离线转好（离开全断档）。
       降级态之间、降级→全通只换档不 reload */
    let reloadReason = '';
    if (loadFailed && r.reachable) {
      loadFailed = false;
      reloadReason = '本地服务恢复，重新加载页面';
    } else if (prev === TIERS.ALL_DOWN && newTier !== TIERS.ALL_DOWN) {
      reloadReason = '在线状态恢复，重新加载页面';
    }
    if (reloadReason) {
      clearFollowUp();
      clearLoadRetry();
      log(reloadReason);
      await showTier(TIERS.OK);
      if (gen !== generation) return;
      opt.reload();
      return;
    }

    await showTier(newTier);
    if (gen !== generation) return;

    if (changed && !followTimer) scheduleFollowUp();
  }

  async function tick(fresh) {
    if (!active || isBootstrapping()) return;
    if (checking) {
      if (fresh) pendingFresh = true;
      return;
    }
    checking = true;
    const gen = generation;
    try {
      const r = await probeLocal(fresh);
      if (gen === generation) await applyResult(r, gen);
    } catch (e) {
      log('在线状态探测异常：' + (e && e.message));
    } finally {
      checking = false;
      if (gen === generation && pendingFresh && active) {
        pendingFresh = false;
        tick(true);
      }
    }
  }

  function ensurePolling() {
    if (timer) return;
    const gen = generation;
    timer = setInterval(() => {
      if (gen !== generation) return;
      tick(false);
    }, intervalMs);
  }

  /** 页面就绪后启动：30 秒轮询 + 立即探一次 */
  function start() {
    if (active && timer) return;
    active = true;
    generation++;
    pendingFresh = false;
    ensurePolling();
    tick(false);
  }

  function stop() {
    active = false;
    generation++;
    pendingFresh = false;
    loadFailed = false;
    if (timer) { clearInterval(timer); timer = null; }
    clearFollowUp();
    clearLoadRetry();
  }

  /** 「重试」点击：先确认本地服务存活，再立即探（绕过缓存一次） */
  async function retry() {
    if (!active || isBootstrapping()) return;
    if (checking) { pendingFresh = true; return; }
    const loc = local();
    const alive = loc && loc.port ? await tcpAlive(loc.port, 1000) : false;
    if (!active) return;
    if (!alive) {
      log('在线状态重试：本地服务未响应');
      const gen = generation;
      await applyResult({ reachable: false, cf: false, feishu: false }, gen);
      return;
    }
    tick(true);
  }

  /** did-fail-load：页面加载失败按全断处理并进入 10 秒自检恢复 */
  function markLoadFailed() {
    if (isBootstrapping()) return;
    loadFailed = true;
    if (!active) {
      active = true;
      generation++;
      ensurePolling();
    }
    startLoadRetry();
    const gen = generation;
    applyResult({ reachable: false, cf: false, feishu: false }, gen);
  }

  /** 页面每次加载完成后：把当前档位提示条补注入（刷新会清掉旧 DOM） */
  async function resyncBanner() {
    if (!active || tier === null) return;
    await showTier(tier);
  }

  /** A 通道更新弹窗显示/关闭时调用：弹窗优先，关闭后恢复提示条 */
  async function refreshBanner() {
    if (!active || tier === null) return;
    await showTier(tier);
  }

  return {
    start, stop, retry, markLoadFailed, resyncBanner, refreshBanner,
    getTier: () => tier,
    isActive: () => active,
    _tierOf: tierOf
  };
}

module.exports = { createOnlineStatus, tierOf, TIERS, TIER_LABEL };
