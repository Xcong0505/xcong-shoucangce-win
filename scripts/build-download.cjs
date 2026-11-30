/* ============================================================
   交付给网页端的一次性文件：把模板里的 __GH_REPO__ 换成真实仓库
   输出：out/download.html（自包含单文件，内联样式）
   另外打印 _redirects 需要的一行；网页仓库只做一次性接收。
   用法：node scripts/build-download.cjs
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const gh = require('./gh.cjs');

const ROOT = path.join(__dirname, '..');
const info = gh.repoInfo();

if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(info.slug)) {
  console.error('仓库名不合法：' + info.slug);
  process.exit(1);
}

const src = fs.readFileSync(path.join(ROOT, 'overlay', 'download.html'), 'utf8');
if (!src.includes('__GH_REPO__')) {
  console.error('模板里找不到 __GH_REPO__，检查 overlay/download.html');
  process.exit(1);
}

const html = src.split('__GH_REPO__').join(info.slug);
const outDir = path.join(ROOT, 'out');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'download.html');
fs.writeFileSync(outFile, html);

console.log('仓库   ' + info.slug);
console.log('输出   ' + outFile + '  ' + (Buffer.byteLength(html) / 1024).toFixed(1) + ' KB');
console.log('交接   把上面的 download.html 放到网页仓库根目录；_redirects 加一行：');
console.log('       /download  /download.html  200');
