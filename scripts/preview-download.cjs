/* ============================================================
   开发用：预览 /download 页（不依赖 GitHub）
   把模板里的 __GH_REPO__ 换成示例仓库，把 api.github.com 换成本地
   mock 接口；图片取本地 res/web。用于改版后的视觉走查。
   用法：node scripts/preview-download.cjs [--port 8765]
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const P = require('../electron/paths');

const ROOT = path.join(__dirname, '..');
const iPort = process.argv.indexOf('--port');
const PORT = Number(iPort >= 0 ? process.argv[iPort + 1] : 8765) || 8765;
const FAIL_API = process.argv.includes('--fail');   // 验证 api.github.com 读不到时的兜底界面

const MOCK_REPO = 'Xcong0505/xcong-shoucangce-win';
const SETUP = 'Xcong-Shoucangce-Setup.exe';

const page = fs.readFileSync(path.join(ROOT, 'overlay', 'download.html'), 'utf8')
  .split('__GH_REPO__').join(MOCK_REPO)
  .replace("var API_BASE = 'https://api.github.com'", "var API_BASE = ''");

const MOCK = {
  tag_name: 'shell-v1.0.0',
  name: '小葱收藏册 1.0.0',
  published_at: '2026-11-30T08:00:00Z',
  prerelease: false,
  assets: [{ name: SETUP, size: 106954752 }]
};

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.ico': 'image/x-icon'
};

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/download' || u.pathname === '/download.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (u.pathname === '/repos/' + MOCK_REPO + '/releases/latest') {
    if (FAIL_API) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      return res.end('{"message":"Service Unavailable"}');
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify(MOCK));
  }
  const file = path.normalize(path.join(P.webDir(), u.pathname));
  if (!file.startsWith(path.normalize(P.webDir() + path.sep)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404); return res.end('not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => {
  console.log('下载页预览：http://127.0.0.1:' + PORT + '/download');
});
