/* ============================================================
   CI 专用：把当前仓库的 owner/repo 写进两处，避免手改
   - electron/update-feed.json（应用内资源包地址、下载直链）
   - package.json 的 build.publish（electron-builder 生成 app-update.yml 用）
   环境变量：XC_GH_OWNER / XC_GH_REPO（GitHub Actions 里由 workflow 注入）
   私有代码仓 + 公开下载仓方案：把这两个变量指向「公开下载仓」即可。
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const owner = process.env.XC_GH_OWNER || process.env.GITHUB_REPOSITORY_OWNER || '';
const repo = process.env.XC_GH_REPO || (process.env.GITHUB_REPOSITORY || '').split('/')[1] || '';

if (!owner || /^REPLACE_ME$/i.test(owner)) {
  console.error('缺少仓库归属：设置 XC_GH_OWNER（当前：' + (owner || '空') + '）');
  process.exit(1);
}
if (!repo) {
  console.error('缺少仓库名：设置 XC_GH_REPO');
  process.exit(1);
}

const feedFile = path.join(ROOT, 'electron', 'update-feed.json');
fs.writeFileSync(feedFile, JSON.stringify({ owner, repo }, null, 2) + '\n');
console.log('update-feed.json -> ' + owner + '/' + repo);

const pkgFile = path.join(ROOT, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
pkg.build = pkg.build || {};
pkg.build.publish = [{ provider: 'github', owner, repo, releaseType: 'release' }];
fs.writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
console.log('package.json build.publish -> github ' + owner + '/' + repo);
