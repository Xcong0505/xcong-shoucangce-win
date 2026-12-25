/* ============================================================
   本地服务（仅回环）
   - 静态托管 res\web（浏览器缓存策略与网页版 _headers 对齐）
   - /api/* 分流：collection / cover / tagicon 本机直连飞书（M2）；
     其余（search / config 等）转发正式 Cloudflare；直连不可用时自动回落转发
   - 安全：Cookie 令牌 + Origin/Referer 双重校验，外部页面/浏览器打不开
   - 在途写计数：关闭窗口时用它判断是否要等待保存完成
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { forward } = require('./forward');
const { createLocalApi, testCredentials } = require('./local-api');
const { createHealthProbe } = require('./health');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

/* 与网页 _headers 一致：/assets/* 30 天缓存；HTML/CSS/JS 每次复验 */
const ASSET_CACHE = 'public, max-age=2592000';
const CODE_CACHE = 'no-cache, must-revalidate';
const MAX_BODY = 20 * 1024 * 1024;

/* 首启加载页：res\web 缺失时由外壳主进程驱动下载资源包（electron/bootstrap.js），
   本页只负责展示进度与重试；不向用户暴露"资源包缺失/重新安装"等内部说法。
   开发提示（npm run dev:sync）只在开发模式（electron 直接跑源码）出现。 */
const BOOTSTRAP_HTML = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><title>小葱收藏册</title>
<style>html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;background:#EEF0F6;
font:400 14px/1.7 "PingFang SC","Microsoft YaHei",sans-serif;color:#626D80}
.c{max-width:420px;padding:36px 40px;background:#FAFBFD;border-radius:24px;box-shadow:inset 0 0 0 1px #fff,0 20px 48px rgba(45,50,57,.12);text-align:center}
h1{margin:0 0 20px;font-size:20px;color:#222933}
.row{display:flex;align-items:center;justify-content:center;gap:10px;min-height:24px}
.spin{width:16px;height:16px;border-radius:50%;border:2px solid #D8DEE8;border-top-color:#626D80;flex:none;
animation:xcbs 1s linear infinite}
@keyframes xcbs{to{transform:rotate(360deg)}}
#xc-bs-retry{margin-top:16px;padding:8px 28px;font:400 14px/1.5 "PingFang SC","Microsoft YaHei",sans-serif;color:#fff;
background:#626D80;border:none;border-radius:12px;cursor:pointer}
#xc-bs-retry:hover{background:#57616F}
.dev{margin-top:16px;font-size:12px;color:#8A94A6}</style>
</head><body><div class="c"><h1>小葱收藏册</h1>
<div class="row"><span class="spin" id="xc-bs-spin"></span><span id="xc-bs-status">正在准备界面资源…</span></div>
<button id="xc-bs-retry" hidden onclick="if(window.xcShell&&xcShell.bootstrapRetry)xcShell.bootstrapRetry()">重试</button>
${process.defaultApp ? '<p class="dev">开发模式：也可以运行 <code>npm run dev:sync</code> 从网页版 dist 同步资源。</p>' : ''}
</div></body></html>`;

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = e => { server.removeListener('listening', onOk); reject(e); };
    const onOk = () => { server.removeListener('error', onError); resolve(server.address().port); };
    server.once('error', onError);
    server.once('listening', onOk);
    server.listen(port, '127.0.0.1');
  });
}

function hasAuth(req, token) {
  const c = req.headers.cookie || '';
  return c.split(/;\s*/).includes('xc_shell=' + token);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', ch => {
      size += ch.length;
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(ch);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {object} opt
 * @param {string} opt.webDir    res\web
 * @param {number} opt.port      首选端口
 * @param {string} opt.cfBase    转发目标
 * @param {string} opt.token     会话 cookie 令牌（每次启动随机）
 * @param {function} opt.log
 * @param {number} [opt.timeoutMs]
 * @param {function} [opt.feishu]        () => { appId, appSecret, appToken }；给了才启用直连
 * @param {function} [opt.saveAppToken]  直连时把 CF 的 app_token 缓存回 config.json
 * @param {string} [opt.functionsDir]    资源包里的 functions/*.mjs
 * @param {string} [opt.probeForce]      故障注入（仅测试构建）：cf-fail|feishu-fail|all-fail
 * @param {number} [opt.cfDelayMs]       CF 支路延时注入（仅测试构建：慢线路模拟）
 * @param {boolean} [opt.cfFailFirst]    首次 CF 探测失败注入（仅测试构建）
 * @param {string} [opt.feishuBase]      飞书探针地址覆盖（仅测试构建；正式版恒为空）
 */
async function startServer(opt) {
  const { webDir, cfBase, token, log = () => {} } = opt;
  const timeoutMs = opt.timeoutMs || 60000;

  const localApi = opt.feishu
    ? createLocalApi({
        feishu: opt.feishu,
        saveAppToken: opt.saveAppToken,
        functionsDir: opt.functionsDir || path.join(__dirname, 'functions'),
        cfBase,
        log
      })
    : null;

  /* 在线健康探针：只读、服务端缓存 10 秒（PRD 1.0.5 §4） */
  const health = createHealthProbe({
    cfBase,
    feishu: opt.feishu,
    functionsDir: opt.functionsDir || path.join(__dirname, 'functions'),
    feishuBase: opt.feishuBase || '',
    log,
    force: opt.probeForce || '',
    cfDelayMs: opt.cfDelayMs || 0,
    cfFailFirst: !!opt.cfFailFirst
  });

  let inflight = 0;
  let actualPort = 0;
  let closing = false;

  async function handle(req, res) {
    const t0 = Date.now();
    const started = { status: 0 };

    const done = () => {
      started.status = res.statusCode;
      log(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - t0}ms`);
    };
    res.on('finish', done);

    const fail = (code, msg) => {
      res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(msg);
    };

    try {
      if (!hasAuth(req, token)) return fail(403, 'forbidden: shell cookie required');

      const u = new URL(req.url, 'http://127.0.0.1');
      const pathname = decodeURIComponent(u.pathname);

      if (pathname.startsWith('/api/')) {
        // 来源校验（浏览器页面打不进来）：Origin 优先，其次 Referer
        const self = `http://127.0.0.1:${actualPort}`;
        const origin = req.headers.origin;
        const referer = req.headers.referer;
        if (origin) {
          if (origin !== self) return fail(403, 'forbidden: bad origin');
        } else if (referer) {
          if (!referer.startsWith(self + '/')) return fail(403, 'forbidden: bad referer');
        } else {
          return fail(403, 'forbidden: missing origin/referer');
        }

        /* 在线健康检查（PRD 1.0.5 / 1.0.7 §6）：只读；?fresh=1 绕过 10 秒缓存（受 4 秒吸连点约束），
           ?force=1 强 bypass——同时绕过缓存与强制间隔（PRD 1.0.7 修订2①：仅对回环地址的内部标记生效，
           用于 R3 的 3 秒确认重探与配置飞书保存/清除后的强制重探）。
           本服务只监听 127.0.0.1，再显式校验回环来源双保险。 */
        if (pathname === '/api/health') {
          if (req.method !== 'GET') return fail(405, 'method not allowed');
          const ra = req.socket.remoteAddress || '';
          const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
          const h = await health.check({
            fresh: u.searchParams.get('fresh') === '1',
            force: loopback && u.searchParams.get('force') === '1'
          });
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(h));
          return;
        }

        /* 测试飞书直连凭据（PRD 1.0.7 §4.3）：只测不写；凭据只在本请求内使用，不落日志 */
        if (pathname === '/api/feishu-test') {
          if (req.method !== 'POST') return fail(405, 'method not allowed');
          const raw = await readBody(req);
          let payload = null;
          try { payload = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { payload = null; }
          const saved = opt.feishu ? opt.feishu() : {};
          const result = await testCredentials({
            appId: payload && payload.appId,
            appSecret: payload && payload.appSecret,
            appToken: saved.appToken || '',
            feishuBase: opt.feishuBase || '',
            timeoutMs: 10000
          });
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ok: !!result.ok, reason: result.reason || '' }));
          return;
        }

        const isWrite = req.method === 'POST' && (pathname === '/api/collection' || pathname === '/api/config');
        if (isWrite) inflight++;
        try {
          const body = (req.method === 'GET' || req.method === 'HEAD') ? null : await readBody(req);

          /* 先试本机直连飞书；null 表示不接（未配置/无函数文件/熔断），转发 CF */
          let local = null;
          if (localApi) {
            try {
              local = await localApi.handle({ req, pathname, rawBody: body, port: actualPort });
            } catch (e) {
              log('local-api error: ' + (e && e.message));
              local = null;
            }
          }
          if (local) {
            res.writeHead(local.status, local.headers);
            res.end(local.body);
            return;
          }

          const headers = {};
          if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
          headers['accept'] = req.headers['accept'] || '*/*';

          const r = await forward({
            cfBase,
            path: pathname + u.search,
            method: req.method,
            headers,
            body,
            timeoutMs
          });

          /* 读类请求沿用上游缓存策略（CF 的海报/配置响应带 max-age），
             不强行 no-store——否则降级转发后每次切 tab 都重新下载图片。
             写请求、非 2xx/3xx 的错误响应与缺省仍 no-store，错误页绝不入缓存。 */
          const isRead = req.method === 'GET' || req.method === 'HEAD';
          const okish = r.status >= 200 && r.status < 400;
          res.writeHead(r.status, {
            'content-type': r.headers.get('content-type') || 'application/json; charset=utf-8',
            'cache-control': (isRead && okish && r.headers.get('cache-control')) || 'no-store'
          });
          res.end(r.body);
        } finally {
          if (isWrite) inflight--;
        }
        return;
      }

      /* ---------- 静态文件 ---------- */
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(405, 'method not allowed');

      let rel = pathname === '/' ? '/index.html' : pathname;
      const file = path.normalize(path.join(webDir, rel));
      if (!file.startsWith(path.normalize(webDir + path.sep))) return fail(403, 'forbidden path');

      let st = null;
      try { st = fs.statSync(file); } catch (e) { /* 不存在 */ }

      if (!st || !st.isFile()) {
        if (rel === '/index.html') {
          res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': CODE_CACHE });
          return res.end(BOOTSTRAP_HTML);
        }
        return fail(404, 'not found');
      }

      const ext = path.extname(file).toLowerCase();
      const cache = rel.startsWith('/assets/') ? ASSET_CACHE : CODE_CACHE;
      res.writeHead(200, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'cache-control': cache,
        'content-length': st.size
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    } catch (e) {
      log(`ERROR ${req.method} ${req.url} ${e && e.message}`);
      if (!res.headersSent) fail(500, 'internal error');
      else res.end();
    }
  }

  const server = http.createServer((req, res) => { handle(req, res); });

  let port = opt.port;
  let lastErr = null;
  for (let i = 0; i < (opt.portTries || 10); i++) {
    try {
      actualPort = await listenOnce(server, port + i);
      break;
    } catch (e) {
      lastErr = e;
      if (e.code !== 'EADDRINUSE') throw e;
    }
  }
  if (!actualPort) throw lastErr || new Error('no port available');

  const self = `http://127.0.0.1:${actualPort}`;
  log(`local server listening ${self} -> ${cfBase}`);

  return {
    port: actualPort,
    url: self,
    inflightCount: () => inflight,
    /** 作废健康探针的飞书 token 缓存（PRD 1.0.7 §4.4/§4.5） */
    invalidateHealth: () => health.invalidate(),
    /** 等所有在途写结束，超时返回 false */
    async waitForIdle(maxMs) {
      const t0 = Date.now();
      while (inflight > 0 && Date.now() - t0 < maxMs) {
        await new Promise(r => setTimeout(r, 100));
      }
      return inflight === 0;
    },
    close() {
      if (closing) return;
      closing = true;
      try { server.close(); } catch (e) { /* 忽略 */ }
    }
  };
}

module.exports = { startServer };
