/* ============================================================
   本机直连飞书（M2）
   做法：不抄一份接口逻辑，而是直接加载网页端 functions/api/*.js 原文件
   （资源包里以 .mjs 形式携带，随网页发版一起更新），再补三层垫片：
     1) caches.default        —— cf-globals.js 的内存实现
     2) context.env           —— 本机 config.json 的飞书凭证 + 配置链接
     3) context.waitUntil     —— 收拢后台任务，失败只记日志
   分流：/api/collection、/api/cover、/api/tagicon 走本机；
        其余（search / config / 写配置）继续转发 Cloudflare。
   降级：没填凭证 / 没有函数文件 / 熔断期内 → 返回 null，由调用方转发 CF，
        页面在 M1 镜像阶段的行为不变。
   红线：POST 不走「失败再转发」——避免直连可能已写入、转发又写一遍。
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { installCaches } = require('./cf-globals');
const { DEFAULT_APP_TOKEN } = require('./health');

installCaches();

const ROUTES = {
  '/api/collection': 'collection',
  '/api/cover': 'cover',
  '/api/tagicon': 'tagicon'
};

const CF_CONFIG_TTL = 5 * 60 * 1000;   // 「配置链接」跟随 CF，只读，5 分钟一刷
const CF_CONFIG_TIMEOUT = 4000;
const BREAKER_FAILS = 3;               // 连续失败 3 次
const BREAKER_MS = 60000;              // 熔断 60s 内不再直连

const modCache = new Map();

async function loadModule(dir, name) {
  const file = path.join(dir, name + '.mjs');
  if (!fs.existsSync(file)) return null;
  if (!modCache.has(file)) modCache.set(file, import(pathToFileURL(file).href));
  try {
    return await modCache.get(file);
  } catch (e) {
    modCache.delete(file);
    throw e;
  }
}

/**
 * @param {object} opt
 * @param {function} opt.feishu      () => { appId, appSecret, appToken }（每次读 config.json）
 * @param {function} [opt.saveAppToken] 把从 CF 读到的 app_token 缓存回 config.json
 * @param {string} opt.functionsDir  资源包里的 functions（.mjs）
 * @param {string} opt.cfBase
 * @param {function} opt.log
 */
function createLocalApi(opt) {
  const log = opt.log || (() => {});
  const cfBase = opt.cfBase;
  const functionsDir = opt.functionsDir;
  const cfg = () => (typeof opt.feishu === 'function' ? opt.feishu() : opt.feishu) || {};

  /* 配置链接：CF 的 KV 是权威来源，桌面端只读、不改；离线用上次缓存 */
  const at = { value: '', exp: 0 };
  async function appToken() {
    if (at.exp > Date.now()) return at.value;
    /* 本地缓存 → 内置正式 base 默认值 → 再跟随 CF 刷新（CF 可用时仍以 CF 为准） */
    let token = String(cfg().appToken || '').trim() || DEFAULT_APP_TOKEN;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), CF_CONFIG_TIMEOUT);
      let r;
      try {
        r = await fetch(cfBase + '/api/config', { signal: ctrl.signal, headers: { accept: 'application/json' } });
      } finally {
        clearTimeout(timer);
      }
      const j = await r.json().catch(() => null);
      if (j && j.appToken) token = j.appToken;
    } catch (e) {
      log('跟随 CF 配置链接失败，用本机缓存：' + (e && e.message));
    }
    at.value = token;
    at.exp = Date.now() + CF_CONFIG_TTL;
    if (token && token !== (cfg().appToken || '') && opt.saveAppToken) {
      try { opt.saveAppToken(token); } catch (e) { /* 落盘失败不影响本次 */ }
    }
    return token;
  }

  /* 熔断：连续失败后暂停直连，避免每次请求都先卡一轮超时 */
  const breaker = { fails: 0, until: 0 };
  function noteFail(msg) {
    breaker.fails++;
    if (breaker.fails >= BREAKER_FAILS && breaker.until < Date.now()) {
      breaker.until = Date.now() + BREAKER_MS;
      log('飞书直连熔断 ' + BREAKER_MS / 1000 + 's：' + msg);
    } else {
      log('飞书直连失败：' + msg);
    }
  }
  function noteOk() { breaker.fails = 0; breaker.until = 0; }

  function failJson(msg) {
    return {
      status: 502,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      body: Buffer.from(JSON.stringify({ source: 'error', message: String(msg) }))
    };
  }

  /**
   * @returns {Promise<null | {status:number, headers:object, body:Buffer}>}
   *   null = 没接住，调用方转发 CF
   */
  async function handle({ req, pathname, rawBody, port }) {
    const name = ROUTES[pathname];
    if (!name) return null;
    if (breaker.until > Date.now()) return null;

    const c = cfg();
    if (!c.appId || !c.appSecret) return null;   // 未填凭证：保持 M1 转发

    const token = await appToken().catch(() => '');
    if (!token) return null;

    let mod = null;
    try {
      mod = await loadModule(functionsDir, name);
    } catch (e) {
      noteFail('加载 ' + name + '.mjs 失败: ' + (e && e.message));
      return null;
    }
    if (!mod) return null;

    const isPost = req.method === 'POST';
    const fn = isPost ? mod.onRequestPost : mod.onRequestGet;
    if (typeof fn !== 'function') return null;

    const headers = new Headers();
    if (req.headers['content-type']) headers.set('content-type', req.headers['content-type']);
    headers.set('accept', req.headers['accept'] || '*/*');

    const request = new Request('http://127.0.0.1:' + port + req.url, {
      method: req.method,
      headers,
      body: (req.method === 'GET' || req.method === 'HEAD') ? undefined : rawBody
    });

    const env = {
      FEISHU_APP_ID: c.appId,
      FEISHU_APP_SECRET: c.appSecret,
      COLLECTION_APP_TOKEN: token,
      COLLECTION_CONFIG: {
        get: async k => (k === 'app_token' ? token : null),
        put: async () => { throw new Error('桌面端只读跟随 CF 配置链接'); },
        delete: async () => {}
      }
    };

    const pending = [];
    const context = {
      request,
      env,
      waitUntil(p) { pending.push(Promise.resolve(p).catch(e => log('waitUntil: ' + (e && e.message)))); },
      passThroughOnException() {}
    };

    try {
      const res = await fn(context);
      if (res.status >= 500) {
        noteFail('HTTP ' + res.status + ' ' + req.url);
        if (!isPost) return null;    // 读失败回落 CF；写失败按原函数返回，不重试写
      } else {
        noteOk();
      }
      const buf = Buffer.from(await res.arrayBuffer());
      return {
        status: res.status,
        headers: {
          'content-type': res.headers.get('content-type') || 'application/json; charset=utf-8',
          'cache-control': res.headers.get('cache-control') || 'no-store'
        },
        body: buf
      };
    } catch (e) {
      noteFail(String(e && e.message || e));
      /* 写操作可能已在飞书落库，不能转发重写一遍；把错误交给页面 */
      if (isPost) return failJson(e && e.message || e);
      return null;
    }
  }

  return { handle, appToken };
}

/**
 * 测试飞书直连凭据（PRD 1.0.7 §4.3）：只测不写。
 * 先取 tenant_access_token，再用它读一次表清单 page_size=1。
 * 失败只返回人类可读归纳，绝不输出原始响应体 / token / secret。
 * @param {object} opt
 * @param {string} opt.appId
 * @param {string} opt.appSecret
 * @param {string} [opt.appToken]   缺省用内置正式 base 默认值
 * @param {string} [opt.feishuBase] 测试覆盖（仅未打包构建）
 * @param {number} [opt.timeoutMs]  默认 10 秒（PRD §4.3）
 * @returns {Promise<{ok:boolean, reason:string}>}
 */
async function testCredentials(opt) {
  const appId = String(opt.appId || '').trim();
  const appSecret = String(opt.appSecret || '').trim();
  const appToken = String(opt.appToken || '').trim() || DEFAULT_APP_TOKEN;
  const feishuBase = String(opt.feishuBase || '').replace(/\/+$/, '') || 'https://open.feishu.cn';
  const timeoutMs = Number(opt.timeoutMs) > 0 ? Number(opt.timeoutMs) : 10000;

  if (!appId || !appSecret) return { ok: false, reason: 'App ID 或 App Secret 为空' };

  async function timedFetch(url, init) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, Object.assign({}, init, { signal: ctrl.signal }));
    } finally {
      clearTimeout(timer);
    }
  }
  const isNet = e => !!(e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'
    || /network|fetch|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(String(e && e.message || e))));

  /* 1) tenant_access_token */
  let token = '';
  try {
    const r = await timedFetch(feishuBase + '/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret })
    });
    let j = null;
    try { j = await r.json(); } catch (e) { /* 非 JSON 响应 */ }
    if (!j || !j.tenant_access_token) {
      // 凭据类业务错误 / 401 → 凭据无效或已过期；其余 → 飞书服务异常
      const cred = !!(j && j.code) || r.status === 400 || r.status === 401 || r.status === 403;
      return { ok: false, reason: cred ? '凭据无效或已过期' : '飞书服务异常' };
    }
    token = j.tenant_access_token;
  } catch (e) {
    return { ok: false, reason: isNet(e) ? '网络不可用或超时' : '飞书服务异常' };
  }

  /* 2) 表清单 page_size=1：只认 code=0 */
  try {
    const r = await timedFetch(
      feishuBase + '/open-apis/bitable/v1/apps/' + encodeURIComponent(appToken) + '/tables?page_size=1',
      { method: 'GET', headers: { authorization: 'Bearer ' + token, accept: 'application/json' } }
    );
    let j = null;
    try { j = await r.json(); } catch (e) { /* 非 JSON 响应 */ }
    if (j && j.code === 0) return { ok: true, reason: '' };
    const msg = String((j && j.msg) || '');
    const perm = /权限|permission|forbidden|unauthorized|not authorized/i.test(msg)
      || r.status === 403;
    return { ok: false, reason: perm ? '应用未开通多维表格权限' : '飞书服务异常' };
  } catch (e) {
    return { ok: false, reason: isNet(e) ? '网络不可用或超时' : '飞书服务异常' };
  }
}

module.exports = { createLocalApi, testCredentials, ROUTES };
