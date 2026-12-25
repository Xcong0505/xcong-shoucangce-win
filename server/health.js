/* ============================================================
   在线健康探针（PRD 1.0.5 修订 2 §4）：本地服务只读接口 GET /api/health
   - 并行探两条线路，各自超时（CF 8 秒、飞书 5 秒）：
       CF：GET <cfBase>/VERSION（no-store）静态边缘资源，200 且 body 以 v 开头即通
           （不探 /api/config：函数接口差线路冷启动 5–7 秒，会误报，修订 2）
       飞书：tenant_access_token（60 秒缓存）+ tables?page_size=1 只看 code=0
           app_token 取值链：cachedAppToken → 内置正式 base 默认值
           → 仍无才向 CF 读一次 → 仍无归 'na'（reason=no-app-token，设计内 CF 模式）
   - 返回结构：{ cf: bool, feishu: true|false|'na', reason, at, cacheAge }
       feishu:'na' = 设计内 CF 模式（不显示提示条），reason 说明原因：
         no-cred          本地未填飞书凭据
         no-functions     资源包无函数文件（飞书直连本就不启用）
         token-<code>     凭据类探针报错（取 token 返回飞书业务错误码）
         no-app-token     取不到表格令牌（设计内 CF 模式，不归失败档）
       feishu:false（降级·飞书断）reason 为失败原因/码：
         timeout / net / http-<status> / tables-<code>
       feishu:true 时 reason 为空串
   - 结果缓存 10 秒：30 秒轮询与重试连点都由缓存吸收，避免飞书频控
   - fresh=1：绕过缓存立即探；但 4 秒内已有强制探测时复用结果（吸连点），
     外壳「状态变化后 5 秒追加复核」与手动「重试」也走 fresh=1（5 秒 > 4 秒，可正常新探）
   - force=1（PRD 1.0.7 修订2①，仅回环内部标记）：强 bypass——绕过 10 秒缓存且不受
     4 秒强制间隔限制；用于 R3 的 3 秒确认重探与配置飞书保存/清除后的强制重探
   - 单轮硬收口（PRD 1.0.7 修订2④）：12 秒总预算为硬截止，约 11.5 秒中止未完成支路
     按超时失败记 reason，给外壳 16 秒 fetch 超时留余量
   - 启动时记一行探针目标：健康探针：目标 cf=/VERSION feishu=tables?page_size=1
   - 测试注入：force（仅外壳测试构建传入）
       cf-fail | feishu-fail | all-fail
   - 凭据只从 opt.feishu() 读，日志只记 reason 与 code，绝不打印凭证或 token
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const FEISHU_BASE = 'https://open.feishu.cn';
/* 内置正式 base 默认值（非敏感）：来源为线上 GET https://xcong-shoucangce.pages.dev/api/config
   公开下发的 appToken（2026-12-16 取值），取当前正式 base 的无前缀形态。
   用于探针与直连在 cachedAppToken 尚未落盘时兜底，避免 CF 一断就误判飞书不可用。 */
const DEFAULT_APP_TOKEN = 'IJf2bP75taE3Ras2bifcJRmCnZe';
const CF_TIMEOUT_MS = 12000;        // PRD 1.0.7 §6 R2：夜间家宽到 CF 慢，8s → 12s
const FEISHU_TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 10000;
const TOKEN_TTL_MS = 60 * 1000;   // tenant_access_token 缓存 60 秒
/* PRD 1.0.7 修订2①：fresh=1 维持 4 秒吸连点（用户手动「重试」连点受缓存约束，1.0.5 语义不变）。
   3 秒确认重探与配置保存/清除后的强制重探一律走 force=1 强 bypass（绕过 10 秒缓存且不受本间隔限制）。 */
const FRESH_GAP_MS = 4000;
const BUDGET_MS = 12000;           // PRD 1.0.7 §6 R1：GET /api/health 单轮总预算 ≤ 12 秒（兜底硬上限）
/* PRD 1.0.7 修订2④：12 秒预算为硬截止，约 11.5 秒强制收口——中止未完成支路、
   按超时失败记 reason，给外壳 16 秒 fetch 超时留余量 */
const ROUND_DEADLINE_MS = 11500;

function aborted(e) {
  return !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'));
}

/** 可被外层收口中止的延时（测试注入慢线路用；修订2④ 硬截止能立即打断） */
function delayAbort(ms, outer) {
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      if (outer) outer.removeEventListener('abort', done);
      resolve();
    };
    const t = setTimeout(done, ms);
    if (outer) {
      if (outer.aborted) { done(); return; }
      outer.addEventListener('abort', done, { once: true });
    }
  });
}

/**
 * @param {object} opt
 * @param {string} opt.cfBase
 * @param {function} opt.feishu   () => { appId, appSecret, appToken }
 * @param {string} [opt.functionsDir] 资源包 functions 目录（判断是否有函数文件）
 * @param {string} [opt.feishuBase]   飞书地址覆盖（仅测试构建）
 * @param {function} [opt.log]
 * @param {string} [opt.force]    cf-fail | feishu-fail | all-fail（仅测试构建）
 * @param {number} [opt.cfDelayMs] CF 支路人为延时（仅测试构建：慢线路模拟，§6.3 用例 1/2/3/15）
 * @param {boolean} [opt.cfFailFirst] 仅首次 CF 探测失败、随后恢复（仅测试构建：§6.3 用例 4）
 * @param {string} [opt.defaultAppToken] 覆盖内置默认 app_token（仅单测用）
 */
function createHealthProbe(opt) {
  const log = opt.log || (() => {});
  const cfBase = String(opt.cfBase || '').replace(/\/+$/, '');
  const feishuBase = String(opt.feishuBase || '').replace(/\/+$/, '') || FEISHU_BASE;
  const functionsDir = String(opt.functionsDir || '');
  const cfg = () => (typeof opt.feishu === 'function' ? opt.feishu() : opt.feishu) || {};
  const force = String(opt.force || '');
  const forceCf = force === 'cf-fail' || force === 'all-fail';
  const forceFeishu = force === 'feishu-fail' || force === 'all-fail';
  const cfDelayMs = Math.max(0, Number(opt.cfDelayMs) || 0);
  const cfFailFirst = !!opt.cfFailFirst;
  let cfFirstDone = false;
  const defaultAppToken = opt.defaultAppToken != null ? String(opt.defaultAppToken) : DEFAULT_APP_TOKEN;

  log('健康探针：目标 cf=/VERSION feishu=tables?page_size=1');

  const tokenCache = { value: '', exp: 0 };
  let cache = null;      // { cf, feishu, reason, at(ms), forced }
  let inflight = null;

  /* 资源包是否有函数文件（与 local-api 的加载口径一致：看 collection.mjs） */
  function hasFunctions() {
    if (!functionsDir) return false;
    try { return fs.existsSync(path.join(functionsDir, 'collection.mjs')); } catch (e) { return false; }
  }

  async function timeoutFetch(url, init, ms, outer) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms || FEISHU_TIMEOUT_MS);
    const onOuter = () => ctrl.abort();
    if (outer) {
      if (outer.aborted) { clearTimeout(timer); ctrl.abort(); }
      else outer.addEventListener('abort', onOuter, { once: true });
    }
    try {
      return await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener('abort', onOuter);
    }
  }

  /* CF：静态边缘资源 /VERSION，no-store，8 秒超时；200 且 body 以 v 开头即通（PRD 修订 2） */
  async function probeCf(outer) {
    if (forceCf) return { ok: false, note: '注入' };
    /* 测试注入（仅测试构建由外壳主进程传入）：首次失败 / 慢线路延时 */
    if (cfFailFirst && !cfFirstDone) {
      cfFirstDone = true;
      log('健康探针：注入 CF 首次失败（仅测试构建）');
      return { ok: false, note: '注入-首次' };
    }
    if (cfDelayMs > 0) {
      log('健康探针：注入 CF 延时 ' + cfDelayMs + 'ms（仅测试构建）');
      await delayAbort(cfDelayMs, outer);
      if (outer && outer.aborted) return { ok: false, note: 'timeout' };
    }
    try {
      const r = await timeoutFetch(cfBase + '/VERSION?_=' + Date.now(), {
        method: 'GET',
        cache: 'no-store',
        headers: { accept: '*/*', 'cache-control': 'no-cache' }
      }, CF_TIMEOUT_MS, outer);
      let body = '';
      try { body = await r.text(); } catch (e) { /* 读取失败按无效响应处理 */ }
      if (r.status !== 200) return { ok: false, note: 'http-' + r.status };
      if (!body.trim().startsWith('v')) return { ok: false, note: 'bad-body' };
      return { ok: true };
    } catch (e) {
      return { ok: false, note: aborted(e) ? 'timeout' : 'net' };
    }
  }

  /* 飞书 tenant_access_token：60 秒缓存；凭据类业务错误标 cred（归 'na'） */
  async function tenantToken(outer) {
    if (tokenCache.value && Date.now() < tokenCache.exp) return { ok: true, token: tokenCache.value };
    const c = cfg();
    if (!c.appId || !c.appSecret) return { ok: false, code: 'no-cred' };
    try {
      const r = await timeoutFetch(feishuBase + '/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: c.appId, app_secret: c.appSecret })
      }, FEISHU_TIMEOUT_MS, outer);
      let j = null;
      try { j = await r.json(); } catch (e) { /* 非 JSON 响应 */ }
      if (!j || !j.tenant_access_token) {
        const biz = !!(j && j.code != null && j.code !== 0);
        return { ok: false, cred: biz, code: j && j.code != null ? String(j.code) : 'http-' + r.status };
      }
      if (j.code != null && j.code !== 0) return { ok: false, cred: true, code: String(j.code) };
      const ttl = Math.min(TOKEN_TTL_MS, Math.max(5000, ((Number(j.expire) || 7200) - 60) * 1000));
      tokenCache.value = j.tenant_access_token;
      tokenCache.exp = Date.now() + ttl;
      return { ok: true, token: tokenCache.value };
    } catch (e) {
      return { ok: false, code: aborted(e) ? 'timeout' : 'net' };
    }
  }

  /* 飞书：凭据/函数缺失归 'na'；凭据类报错归 'na'；其余失败归 false */
  async function probeFeishu(outer) {
    if (forceFeishu) return { ok: false, code: '注入' };
    const c = cfg();
    if (!c.appId || !c.appSecret) return { na: true, reason: 'no-cred' };
    if (!hasFunctions()) return { na: true, reason: 'no-functions' };
    const tk = await tenantToken(outer);
    if (!tk.ok) {
      if (tk.cred) return { na: true, reason: 'token-' + tk.code };
      return { ok: false, code: tk.code };
    }
    /* app_token 取值链（PRD 修订 2）：本地缓存 → 内置正式 base 默认值 → 向 CF 读一次 → na */
    let appToken = String(cfg().appToken || '').trim() || defaultAppToken.trim();
    if (!appToken) {
      try {
        const r = await timeoutFetch(cfBase + '/api/config?_=' + Date.now(), {
          method: 'GET',
          cache: 'no-store',
          headers: { accept: 'application/json', 'cache-control': 'no-cache' }
        }, FEISHU_TIMEOUT_MS, outer);
        if (r.status === 200) {
          const j = await r.json().catch(() => null);
          if (j && j.appToken) appToken = String(j.appToken);
        }
      } catch (e) { /* 最终仍无按 no-app-token 归设计内 CF 模式 */ }
    }
    if (!appToken) return { na: true, reason: 'no-app-token' };
    try {
      const r = await timeoutFetch(
        feishuBase + '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables?page_size=1',
        { method: 'GET', headers: { authorization: 'Bearer ' + tk.token, accept: 'application/json' } },
        FEISHU_TIMEOUT_MS, outer
      );
      let j = null;
      try { j = await r.json(); } catch (e) { /* 非 JSON 响应 */ }
      if (j && j.code === 0) return { ok: true };
      return { ok: false, code: j && j.code != null ? 'tables-' + j.code : 'http-' + r.status };
    } catch (e) {
      return { ok: false, code: aborted(e) ? 'timeout' : 'net' };
    }
  }

  async function runProbe(forced, outer) {
    const [cf, feishu] = await Promise.all([probeCf(outer), probeFeishu(outer)]);
    const fv = feishu.ok ? true : (feishu.na ? 'na' : false);
    const reason = feishu.ok ? '' : (feishu.na ? feishu.reason : (feishu.code || 'unknown'));
    const cfTxt = cf.ok ? 'ok' : 'fail' + (cf.note ? '(' + cf.note + ')' : '');
    const fsTxt = feishu.ok
      ? 'ok'
      : (feishu.na ? 'na(reason=' + feishu.reason + ')' : 'fail(code=' + (feishu.code || 'unknown') + ')');
    log('健康探针：cf=' + cfTxt + ' feishu=' + fsTxt + (forced ? '（立即探测）' : ''));
    return { cf: cf.ok, feishu: fv, reason };
  }

  function publicResult() {
    return {
      cf: cache.cf,
      feishu: cache.feishu,
      reason: cache.reason || '',
      at: new Date(cache.at).toISOString(),
      cacheAge: Math.max(0, Math.round((Date.now() - cache.at) / 1000))
    };
  }

  /**
   * @param {{fresh?: boolean, force?: boolean}} [opts]
   *   fresh=true 绕过 10 秒缓存立即探（受 FRESH_GAP_MS 吸连点）；
   *   force=true 同时绕过缓存与强制间隔（配置飞书保存/清除后的立即重探，PRD 1.0.7 §4.4）。
   * @returns {Promise<{cf:boolean, feishu:boolean|'na', reason:string, at:string, cacheAge:number}>}
   */
  async function check(opts) {
    const fresh = !!(opts && opts.fresh);
    const force = !!(opts && opts.force);
    const immediate = fresh || force;
    const now = Date.now();
    const cacheValid = !!cache && (now - cache.at) < CACHE_TTL_MS;

    if (inflight && force && !inflight.forced) {
      // 已有普通探测在途：等它结束，再按 force 新探一次（配置变更不能用旧结果）
      await inflight.promise.catch(() => {});
    }
    if (inflight) {                 // 并发请求共享同一次探测，绝不放大上游请求
      await inflight.promise.catch(() => {});
      return cache ? publicResult() : { cf: false, feishu: false, reason: '', at: new Date().toISOString(), cacheAge: 0 };
    }

    if (immediate && !force) {
      const recentlyForced = cacheValid && cache.forced && (now - cache.at) < FRESH_GAP_MS;
      if (recentlyForced) {
        log('健康探针缓存命中：cacheAge=' + Math.round((now - cache.at) / 1000) + 's（强制探测间隔内）');
        return publicResult();
      }
    } else if (!immediate && cacheValid) {
      return publicResult();
    }

    /* PRD 1.0.7 修订2④：硬截止收口——到 11.5 秒中止未完成支路（按超时失败记 reason），
       已完成的支路保留真实结果；12 秒兜底 race 仅在收口也未落定时返回超时标记 */
    const roundAc = new AbortController();
    const timeoutMarker = { timeout: true };
    let budgetHit = false;
    let raceTimer = null;
    const timer = setTimeout(() => {
      budgetHit = true;
      roundAc.abort();
    }, ROUND_DEADLINE_MS);
    const probe = runProbe(immediate, roundAc.signal).catch(e => {
      log('健康探针异常：' + (e && e.message));
      return null;
    });
    const settled = Promise.race([probe, new Promise(r => {
      raceTimer = setTimeout(() => r(timeoutMarker), BUDGET_MS);
    })]);

    const task = settled.then(result => {
      clearTimeout(timer); clearTimeout(raceTimer);
      if (result === timeoutMarker || !result) {
        log('健康探针：单轮超过 ' + BUDGET_MS / 1000 + ' 秒预算，按失败处理');
        cache = { cf: false, feishu: false, reason: 'timeout', at: Date.now(), forced: !!immediate };
      } else {
        if (budgetHit) {
          log('健康探针：本轮 ' + ROUND_DEADLINE_MS / 1000 + ' 秒硬收口，未完成支路按超时失败处理');
        }
        cache = {
          cf: result.cf, feishu: result.feishu, reason: result.reason,
          at: Date.now(), forced: !!immediate
        };
      }
      return cache;
    }).catch(e => {
      clearTimeout(timer); clearTimeout(raceTimer);
      log('健康探针异常：' + (e && e.message));
      cache = { cf: false, feishu: false, reason: 'error', at: Date.now(), forced: false };
      return cache;
    });

    inflight = { promise: task, forced: !!force };
    await task;
    inflight = null;
    return publicResult();
  }

  /** 作废飞书 tenant_access_token 缓存（配置飞书保存/清除后调用；PRD 1.0.7 §4.4/§4.5） */
  function invalidate() {
    tokenCache.value = '';
    tokenCache.exp = 0;
    log('健康探针：飞书 token 缓存已作废');
  }

  return { check, invalidate };
}

module.exports = { createHealthProbe, DEFAULT_APP_TOKEN };
