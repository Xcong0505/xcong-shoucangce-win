/* ============================================================
   在线健康探针（PRD 1.0.5 修订 1 §4）：本地服务只读接口 GET /api/health
   - 并行探两条线路，各自 5 秒超时：
       CF：GET <cfBase>/api/config（no-store）只看 HTTP 200
       飞书：tenant_access_token（60 秒缓存）+ tables?page_size=1 只看 code=0
   - 返回结构：{ cf: bool, feishu: true|false|'na', reason, at, cacheAge }
       feishu:'na' = 设计内 CF 模式（不显示提示条），reason 说明原因：
         no-cred          本地未填飞书凭据
         no-functions     资源包无函数文件（飞书直连本就不启用）
         token-<code>     凭据类探针报错（取 token 返回飞书业务错误码）
       feishu:false（降级·飞书断）reason 为失败原因/码：
         timeout / net / http-<status> / no-app-token / tables-<code>
       feishu:true 时 reason 为空串
   - 结果缓存 10 秒：30 秒轮询与重试连点都由缓存吸收，避免飞书频控
   - fresh=1：绕过缓存立即探；但 4 秒内已有强制探测时复用结果（吸连点），
     外壳「状态变化后 5 秒追加复核」也走 fresh=1（5 秒 > 4 秒，可正常新探）
   - 测试注入：force（仅外壳测试构建传入）
       cf-fail | feishu-fail | all-fail
   - 凭据只从 opt.feishu() 读，日志只记 reason 与 code，绝不打印凭证或 token
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const FEISHU_BASE = 'https://open.feishu.cn';
const TIMEOUT_MS = 5000;
const CACHE_TTL_MS = 10000;
const TOKEN_TTL_MS = 60 * 1000;   // tenant_access_token 缓存 60 秒
const FRESH_GAP_MS = 4000;        // 强制探测最小间隔（略小于外壳 5 秒复核）

function aborted(e) {
  return !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'));
}

/**
 * @param {object} opt
 * @param {string} opt.cfBase
 * @param {function} opt.feishu   () => { appId, appSecret, appToken }
 * @param {string} [opt.functionsDir] 资源包 functions 目录（判断是否有函数文件）
 * @param {string} [opt.feishuBase]   飞书地址覆盖（仅测试构建）
 * @param {function} [opt.log]
 * @param {string} [opt.force]    cf-fail | feishu-fail | all-fail（仅测试构建）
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

  const tokenCache = { value: '', exp: 0 };
  let cache = null;      // { cf, feishu, reason, at(ms), forced }
  let inflight = null;

  /* 资源包是否有函数文件（与 local-api 的加载口径一致：看 collection.mjs） */
  function hasFunctions() {
    if (!functionsDir) return false;
    try { return fs.existsSync(path.join(functionsDir, 'collection.mjs')); } catch (e) { return false; }
  }

  async function timeoutFetch(url, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      return await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
    } finally {
      clearTimeout(timer);
    }
  }

  /* CF：正式环境 /api/config，no-store，只看 200 */
  async function probeCf() {
    if (forceCf) return { ok: false, note: '注入' };
    try {
      const r = await timeoutFetch(cfBase + '/api/config?_=' + Date.now(), {
        method: 'GET',
        cache: 'no-store',
        headers: { accept: 'application/json', 'cache-control': 'no-cache' }
      });
      try { await r.arrayBuffer(); } catch (e) { /* 释放响应体 */ }
      if (r.status !== 200) return { ok: false, note: 'http-' + r.status };
      return { ok: true };
    } catch (e) {
      return { ok: false, note: aborted(e) ? 'timeout' : 'net' };
    }
  }

  /* 飞书 tenant_access_token：60 秒缓存；凭据类业务错误标 cred（归 'na'） */
  async function tenantToken() {
    if (tokenCache.value && Date.now() < tokenCache.exp) return { ok: true, token: tokenCache.value };
    const c = cfg();
    if (!c.appId || !c.appSecret) return { ok: false, code: 'no-cred' };
    try {
      const r = await timeoutFetch(feishuBase + '/open-apis/auth/v3/tenant_access_token/internal', {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: c.appId, app_secret: c.appSecret })
      });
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
  async function probeFeishu() {
    if (forceFeishu) return { ok: false, code: '注入' };
    const c = cfg();
    if (!c.appId || !c.appSecret) return { na: true, reason: 'no-cred' };
    if (!hasFunctions()) return { na: true, reason: 'no-functions' };
    const tk = await tenantToken();
    if (!tk.ok) {
      if (tk.cred) return { na: true, reason: 'token-' + tk.code };
      return { ok: false, code: tk.code };
    }
    let appToken = String(cfg().appToken || '').trim();
    if (!appToken) {
      /* 配置链接还没缓存时跟随 CF 读一次（只读） */
      try {
        const r = await timeoutFetch(cfBase + '/api/config?_=' + Date.now(), {
          method: 'GET',
          cache: 'no-store',
          headers: { accept: 'application/json', 'cache-control': 'no-cache' }
        });
        if (r.status === 200) {
          const j = await r.json().catch(() => null);
          if (j && j.appToken) appToken = String(j.appToken);
        }
      } catch (e) { /* 下面按 no-app-token 归失败 */ }
    }
    if (!appToken) return { ok: false, code: 'no-app-token' };
    try {
      const r = await timeoutFetch(
        feishuBase + '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables?page_size=1',
        { method: 'GET', headers: { authorization: 'Bearer ' + tk.token, accept: 'application/json' } }
      );
      let j = null;
      try { j = await r.json(); } catch (e) { /* 非 JSON 响应 */ }
      if (j && j.code === 0) return { ok: true };
      return { ok: false, code: j && j.code != null ? 'tables-' + j.code : 'http-' + r.status };
    } catch (e) {
      return { ok: false, code: aborted(e) ? 'timeout' : 'net' };
    }
  }

  async function runProbe(forced) {
    const [cf, feishu] = await Promise.all([probeCf(), probeFeishu()]);
    const at = Date.now();
    const fv = feishu.ok ? true : (feishu.na ? 'na' : false);
    const reason = feishu.ok ? '' : (feishu.na ? feishu.reason : (feishu.code || 'unknown'));
    cache = { cf: cf.ok, feishu: fv, reason, at, forced: !!forced };
    const cfTxt = cf.ok ? 'ok' : 'fail' + (cf.note ? '(' + cf.note + ')' : '');
    const fsTxt = feishu.ok
      ? 'ok'
      : (feishu.na ? 'na(reason=' + feishu.reason + ')' : 'fail(code=' + (feishu.code || 'unknown') + ')');
    log('健康探针：cf=' + cfTxt + ' feishu=' + fsTxt + (forced ? '（立即探测）' : ''));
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
   * @param {{fresh?: boolean}} [opts] fresh=true 时绕过缓存立即探一次（受 FRESH_GAP_MS 吸连点）
   * @returns {Promise<{cf:boolean, feishu:boolean|'na', reason:string, at:string, cacheAge:number}>}
   */
  async function check(opts) {
    const fresh = !!(opts && opts.fresh);
    const now = Date.now();
    const cacheValid = !!cache && (now - cache.at) < CACHE_TTL_MS;

    if (inflight) {                 // 并发请求共享同一次探测，绝不放大上游请求
      await inflight.catch(() => {});
      return cache ? publicResult() : { cf: false, feishu: false, reason: '', at: new Date().toISOString(), cacheAge: 0 };
    }

    if (fresh) {
      const recentlyForced = cacheValid && cache.forced && (now - cache.at) < FRESH_GAP_MS;
      if (recentlyForced) {
        log('健康探针缓存命中：cacheAge=' + Math.round((now - cache.at) / 1000) + 's（强制探测间隔内）');
        return publicResult();
      }
    } else if (cacheValid) {
      return publicResult();
    }

    inflight = runProbe(fresh).catch(e => {
      log('健康探针异常：' + (e && e.message));
    }).finally(() => { inflight = null; });
    await inflight;
    if (!cache) {
      cache = { cf: false, feishu: false, reason: 'error', at: Date.now(), forced: false };
    }
    return publicResult();
  }

  return { check };
}

module.exports = { createHealthProbe };
