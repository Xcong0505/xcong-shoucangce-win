/* ============================================================
   转发层：把 /api/* 原样转给正式环境 Cloudflare（M1 镜像阶段）
   ============================================================ */
'use strict';

/**
 * @returns {Promise<{status:number, headers:Headers, body:Buffer}>}
 */
async function forward({ cfBase, path, method, headers, body, timeoutMs }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 60000);
  try {
    const resp = await fetch(cfBase + path, {
      method,
      headers,
      body: body && body.length ? body : undefined,
      signal: ctrl.signal,
      redirect: 'follow'
    });
    const buf = Buffer.from(await resp.arrayBuffer());
    return { status: resp.status, headers: resp.headers, body: buf };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { forward };
