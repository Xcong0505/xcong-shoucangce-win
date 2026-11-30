/* ============================================================
   开发用：不启动 Electron，单独跑本地服务（curl / 浏览器排查）
   用法：node scripts/dev-server.mjs [--port 17580] [--token dev]
   ============================================================ */
'use strict';

const path = require('path');
const P = require('../electron/paths');
const { startServer } = require('../server/index');

function argValue(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

(async () => {
  P.ensureDirs();
  const s = await startServer({
    webDir: P.webDir(),
    port: Number(argValue('--port', process.env.XC_PORT || 17580)),
    cfBase: process.env.XC_CF_BASE || 'https://xcong-shoucangce.pages.dev',
    token: argValue('--token', 'dev'),
    log: console.log,
    timeoutMs: 60000
  });
  console.log('服务地址：' + s.url + '  （cookie: xc_shell=dev）');
  console.log('静态：' + P.webDir());
})();
