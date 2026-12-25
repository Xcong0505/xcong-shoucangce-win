/* ============================================================
   在线状态监测（PRD 1.0.5）
   - 外壳主进程直接请求本地服务 GET /api/health（带会话 cookie 与 Referer）
   - 五档：全通 / 设计内CF模式（feishu:'na'，不显示提示条）/ 降级·CF断 /
     降级·飞书断 / 全断（本地服务不可达也归全断；CF 断且 feishu:'na' 同归全断）
   - 30 秒轮询；「重试」立即探（?fresh=1，受服务端 4 秒吸连点约束，修订2①）；
     档位变化后 5 秒追加一次复核（?fresh=1）；R3 的 3 秒确认重探走 ?force=1 强 bypass
     （绕过服务端 10 秒缓存且不受 4 秒间隔限制，mode 仍为 auto，连续两次失败才确认换档）
   - 修订2②：本地服务有响应但非 200 / JSON 损坏 = 探测异常，不直接全断，走待确认；
     仅网络层失败（连拒/超时）与 did-fail-load 才立即判全断（修订2⑤）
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
/* PRD 1.0.7 §6 R1：外壳请求本地 /api/health 超时 16 秒，必须明显大于服务端最坏 12 秒 */
const FETCH_TIMEOUT_MS = 16000;
/* PRD 1.0.7 §6 R3：单次失败保持档位，3 秒后强制重探确认 */
const CONFIRM_MS = 3000;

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

/* 档位好坏排序（PRD 1.0.7 §6 R3/R5）：ok / 设计内CF模式 为「可用」，
   两个降级档居中，全断最差。单次「变差」须连续两次确认；恢复为「可用」立即生效。 */
function goodTier(t) { return t === TIERS.OK || t === TIERS.CF_MODE; }
function badTier(t) { return t === TIERS.ALL_DOWN; }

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
 * @param {function} [opt.pageReady]    () => boolean  页面是否已加载成功（PRD 1.0.7 §6 R4）
 * @param {function} [opt.isEditing]    () => Promise<boolean> 用户是否正在编辑（网页弹窗/输入框聚焦）
 * @param {function} [opt.fetchImpl]    测试可替换
 */
function createOnlineStatus(opt) {
  const log = opt.log || (() => {});
  const local = opt.local || (() => null);
  const getWin = opt.win || (() => null);
  const isBootstrapping = opt.bootstrapping || (() => false);
  const isPromptVisible = opt.promptVisible || (() => false);
  const isPageReady = opt.pageReady || (() => true);
  const isEditing = opt.isEditing || (async () => false);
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
  /* PRD 1.0.7 §6 R3/R4 */
  let pendingConfirm = null;     // { cf, feishu, tier, reason, unreachable, at }
  let confirmTimer = null;
  let reloadUsed = false;        // 同一页面加载周期最多自动重载 1 次

  function wc() {
    const w = getWin();
    if (!w || w.isDestroyed()) return null;
    const c = w.webContents;
    return c && !c.isDestroyed() ? c : null;
  }

  function clearFollowUp() {
    if (followTimer) { clearTimeout(followTimer); followTimer = null; }
  }

  function clearConfirm() {
    if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    pendingConfirm = null;
  }

  /** PRD 1.0.7 修订2①：3 秒确认重探走 force=1 强 bypass（绕过服务端缓存与 4 秒吸连点），
      但 mode 仍为 auto——第二次失败才确认换档（R3 连续两次确认语义不变） */
  function scheduleConfirm() {
    clearConfirmTimer();
    const gen = generation;
    confirmTimer = setTimeout(() => {
      confirmTimer = null;
      if (gen !== generation || !active) return;
      tick(false, false, false, true);
    }, CONFIRM_MS);
  }

  function clearConfirmTimer() {
    if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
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

  async function probeLocal(fresh, bypass) {
    const loc = local();
    if (!loc || !loc.port) return { reachable: false, netFail: true, cf: false, feishu: false };
    const base = 'http://127.0.0.1:' + loc.port;
    /* PRD 1.0.7 修订2①：bypass → ?force=1 强 bypass（绕过服务端 10 秒缓存且不受 4 秒吸连点限制，
       仅回环内部标记）；fresh → ?fresh=1（手动重试/5 秒复核，受 4 秒间隔约束） */
    const qs = bypass ? '?force=1' : (fresh ? '?fresh=1' : '');
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), fetchTimeoutMs);
    let r = null;
    try {
      r = await fetchImpl(base + '/api/health' + qs, {
        headers: {
          accept: 'application/json',
          cookie: 'xc_shell=' + loc.token,
          referer: base + '/'
        },
        signal: ac.signal
      });
    } catch (e) {
      /* R3：连接被拒 / 网络层失败 / 16 秒仍未返回 → 本地服务不可达，可立即判全断 */
      return { reachable: false, netFail: true, cf: false, feishu: false };
    } finally {
      clearTimeout(t);
    }
    /* 修订2②：有响应但非 200 / JSON 损坏 / 结构非法 → 探测异常（非网络层失败），
       走 R3 待确认（3 秒 force 强 bypass 重探），连续两次异常才确认全断 */
    if (!r.ok) {
      log('在线状态探针：/api/health 响应异常（HTTP ' + r.status + '）');
      return { reachable: false, anomaly: true, netFail: false, cf: false, feishu: false };
    }
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    const fOk = !!j && (j.feishu === true || j.feishu === false || j.feishu === 'na');
    if (!j || typeof j.cf !== 'boolean' || !fOk) {
      log('在线状态探针：/api/health 响应 JSON 损坏或结构非法');
      return { reachable: false, anomaly: true, netFail: false, cf: false, feishu: false };
    }
    return { reachable: true, cf: j.cf, feishu: j.feishu, reason: j.reason || '' };
  }

  function rankTier(t) {
    if (goodTier(t)) return 0;
    if (badTier(t)) return 2;
    return 1;
  }

  function statusTxt(r, suffix) {
    const cf = (r.cf ? 'ok' : 'fail') + (suffix || '');
    return 'cf=' + cf + ' feishu=' + feishuTxt(r.feishu);
  }

  /** 落档位 + 处理恢复重载（PRD 1.0.7 §6 R4：恢复不打扰，编辑中不刷新） */
  async function commitTier(newTier, r, gen) {
    if (gen !== generation) return;
    const prev = tier;
    const changed = newTier !== prev;
    if (changed) {
      tier = newTier;
      log('在线状态：cf=' + (r.cf ? 'ok' : 'fail') + ' feishu=' + feishuTxt(r.feishu)
        + ' → ' + TIER_LABEL[newTier]);
      if (!r.reachable && r.netFail) log('在线状态探针：本地服务不可达，按全断处理');
    }
    if (gen !== generation) return;

    /* 自动刷新页面（R4）：仅页面加载失败 / 未就绪时恢复重载一次；
       页面正常显示只撤条记日志；用户正在编辑时不得重载。 */
    let reloadReason = '';
    if (loadFailed && r.reachable) {
      reloadReason = '本地服务恢复，重新加载页面';
    } else if (prev === TIERS.ALL_DOWN && newTier !== TIERS.ALL_DOWN) {
      if (!isPageReady()) {
        reloadReason = '在线状态恢复，页面未就绪，重新加载页面';
      } else {
        const editing = await isEditing();
        if (gen !== generation) return;
        if (editing) log('在线状态恢复，编辑中跳过自动刷新');
        else log('在线状态恢复，页面显示正常，只撤条不刷新');
      }
    }

    if (reloadReason) {
      if (reloadUsed) {
        log('在线状态恢复，本次加载周期已重载过，跳过自动刷新');
      } else {
        reloadUsed = true;
        clearFollowUp();
        clearLoadRetry();
        clearConfirmTimer();
        pendingConfirm = null;
        loadFailed = false;
        log(reloadReason);
        await showTier(TIERS.OK);
        if (gen !== generation) return;
        opt.reload();
        return;
      }
    }

    await showTier(newTier);
    if (gen !== generation) return;

    /* 5 秒复核只在「已知档位 → 新档位」的真实变化后触发；首次探测（prev===null）不触发，
       避免复核探测（fresh=1）在待确认窗口内抢占 R3 的 3 秒确认重探（修订2① 要求确认重探走 force=1） */
    if (changed && prev !== null && !followTimer) scheduleFollowUp();
  }

  /**
   * @param {object} r probeLocal 结果
   * @param {number} gen
   * @param {'auto'|'manual'|'force'} mode manual/force 采信当次结果（R3 手动重试、§4 配置生效）
   */
  async function applyResult(r, gen, mode) {
    if (gen !== generation) return;
    const newTier = r.reachable ? tierOf(r.cf, r.feishu) : TIERS.ALL_DOWN;
    const prev = tier;
    const immediate = mode === 'manual' || mode === 'force' || prev === null
      || (!r.reachable && r.netFail);   // R3：本地服务 TCP 直接连不上可立即判全断；
                                       // 修订2②：探测异常（anomaly，netFail:false）不立即，走待确认

    /* R3：自动探测中单次「变差」不立即换档，保持当前档位并 3 秒后强制重探；
       连续两次失败才确认降档 / 全断；期间任一次成功按成功处理。 */
    if (!immediate && rankTier(newTier) > rankTier(prev)) {
      if (!pendingConfirm) {
        pendingConfirm = { cf: r.cf, feishu: r.feishu, tier: newTier, unreachable: !r.reachable, at: Date.now() };
        log('在线状态：' + statusTxt(r, '(待确认)') + ' → 保持 ' + TIER_LABEL[prev]);
        scheduleConfirm();
        await showTier(prev);
        return;
      }
      /* 第二次失败：确认换档 */
      clearConfirmTimer();
      pendingConfirm = null;
      log('在线状态：' + statusTxt(r, '(确认)') + ' → ' + TIER_LABEL[newTier]);
      await commitTier(newTier, r, gen);
      return;
    }

    /* 成功 / 恢复 / 首次探测 / 手动采信：清掉待确认，直接落档 */
    clearConfirmTimer();
    pendingConfirm = null;
    await commitTier(newTier, r, gen);
  }

  /**
   * @param {boolean} fresh  ?fresh=1（绕过服务端缓存，受 4 秒吸连点约束）
   * @param {boolean} manual mode=manual：采信当次结果（用户「重试」）
   * @param {boolean} force  mode=force：采信当次结果 + ?force=1 强 bypass（配置保存/清除后重探）
   * @param {boolean} [bypass] 仅 ?force=1 强 bypass、不改 mode（3 秒确认重探用，修订2①）
   */
  async function tick(fresh, manual, force, bypass) {
    if (!active || isBootstrapping()) return;
    if (checking) {
      if (fresh || bypass) pendingFresh = true;
      return;
    }
    checking = true;
    const gen = generation;
    const mode = force ? 'force' : (manual ? 'manual' : 'auto');
    try {
      const r = await probeLocal(fresh, force || bypass);
      if (gen === generation) await applyResult(r, gen, mode);
    } catch (e) {
      log('在线状态探测异常：' + (e && e.message));
    } finally {
      checking = false;
      if (gen === generation && pendingFresh && active) {
        pendingFresh = false;
        tick(true, false, false);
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
    clearConfirm();
    ensurePolling();
    tick(false, false, false);
  }

  function stop() {
    active = false;
    generation++;
    pendingFresh = false;
    loadFailed = false;
    clearConfirm();
    if (timer) { clearInterval(timer); timer = null; }
    clearFollowUp();
    clearLoadRetry();
  }

  /** 「重试」点击：先确认本地服务存活，再立即探（绕过缓存一次）。
      PRD 1.0.7 §6 R3：用户主动触发，采信该次强制探测结果，不叠加二次确认。 */
  async function retry() {
    if (!active || isBootstrapping()) return;
    if (checking) { pendingFresh = true; return; }
    const loc = local();
    const alive = loc && loc.port ? await tcpAlive(loc.port, 1000) : false;
    if (!active) return;
    if (!alive) {
      log('在线状态重试：本地服务未响应');
      const gen = generation;
      await applyResult({ reachable: false, cf: false, feishu: false }, gen, 'manual');
      return;
    }
    return tick(true, true, false);
  }

  /** 配置飞书保存/清除后（PRD 1.0.7 §4.4/§4.5）：立即强制重探，采信当次结果 */
  async function forceReprobe() {
    if (!active || isBootstrapping()) return;
    if (checking) { pendingFresh = true; return; }
    return tick(true, true, true);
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
    applyResult({ reachable: false, cf: false, feishu: false }, gen, 'manual');
  }

  /** 页面每次加载完成后：把当前档位提示条补注入（刷新会清掉旧 DOM）；
      新的页面加载周期开始，自动重载计数清零（PRD 1.0.7 §6 R4） */
  async function notePageLoad() {
    reloadUsed = false;
    if (!active || tier === null) return;
    await showTier(tier);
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
    start, stop, retry, forceReprobe, markLoadFailed, resyncBanner, notePageLoad, refreshBanner,
    getTier: () => tier,
    isActive: () => active,
    _tierOf: tierOf
  };
}

module.exports = { createOnlineStatus, tierOf, TIERS, TIER_LABEL };
