/* ============================================================
   Cloudflare Workers 全局垫片：caches.default
   飞书直连直接复用网页端 functions/api/*.js 原文件（见 server/local-api.js），
   其中 collection/cover 会调 caches.default；Node 里没有，这里用内存实现。
   - 按 Cache-Control 的 max-age 过期；条目数与内存双上限，超了先淘汰最旧的
   - 缓存不可用也不影响正确性：网页端原代码本身就包在 try/catch 里
   ============================================================ */
'use strict';

const MAX_ENTRIES = 400;
const MAX_BYTES = 96 * 1024 * 1024;

function installCaches() {
  if (globalThis.caches && globalThis.caches.default) return;

  const store = new Map();   // key -> { body:Buffer, headers, size, exp }
  let bytes = 0;

  const keyOf = r => r.method + ' ' + r.url;

  function drop(key) {
    const e = store.get(key);
    if (e) { bytes -= e.size; store.delete(key); }
  }

  const api = {
    async match(req) {
      const k = keyOf(req);
      const e = store.get(k);
      if (!e) return null;
      if (e.exp && e.exp < Date.now()) { drop(k); return null; }
      return new Response(e.body, { status: 200, headers: e.headers });
    },

    async put(req, resp) {
      const buf = Buffer.from(await resp.arrayBuffer());
      const headers = { 'content-type': resp.headers.get('content-type') || 'application/octet-stream' };
      const cc = resp.headers.get('cache-control');
      if (cc) headers['cache-control'] = cc;
      const m = /max-age=(\d+)/.exec(cc || '');
      const ttl = m ? Number(m[1]) * 1000 : 60000;
      const k = keyOf(req);
      drop(k);
      while (store.size >= MAX_ENTRIES || bytes + buf.length > MAX_BYTES) {
        const first = store.keys().next().value;
        if (!first) break;
        drop(first);
      }
      store.set(k, { body: buf, headers, size: buf.length, exp: Date.now() + ttl });
      bytes += buf.length;
    },

    async delete(req) {
      drop(keyOf(req));
    }
  };

  globalThis.caches = {
    default: api,
    open: async () => { throw new Error('caches.open 在桌面端不支持'); }
  };
}

module.exports = { installCaches };
