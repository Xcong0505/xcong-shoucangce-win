/* ============================================================
   资源包发布（Mac 本机，网页发版后运行；只打包，不构建）
   内容：web/（index.html / css / js / assets）+ local-server/
   位置：GitHub Release，固定 tag「res」，标记 prerelease（不占 releases/latest）
     res-<网页版本>.zip     带版本号，保留最近 3 个供回滚
     res.json               固定名，桌面端热更新读取
   - 资源包版本沿用网页 VERSION，便于和网页端核对
   - minShell 默认当前外壳版本；资源依赖新外壳能力时手工 --min-shell 提高
   用法：node scripts/publish-res.cjs [--dry-run] [--dist <网页dist>] [--min-shell 1.0.0] [--keep 3]
   凭据：.env.local 或环境变量 GITHUB_TOKEN / GH_TOKEN（仓库 Contents 读写）
   ============================================================ */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const gh = require('./gh.cjs');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

const DRY = process.argv.includes('--dry-run');
function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : def;
}

const dist = path.resolve(arg('--dist', path.join(ROOT, '..', '收藏库-网页版', 'dist')));
const minShell = arg('--min-shell', pkg.version);
const keep = Math.max(2, parseInt(arg('--keep', '3'), 10) || 3);

const WEB_INCLUDE = ['index.html', 'css', 'js', 'assets', 'VERSION'];   // VERSION 供外壳读已安装资源包版本
const SERVER_INCLUDE = ['index.js', 'forward.js', 'local-api.js', 'cf-globals.js', 'health.js', 'adapters'];
const FN_INCLUDE = ['collection', 'cover', 'tagicon'];   // 直连飞书，网页端 functions/api 原文件

function copyInto(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.cpSync(src, dst, { recursive: true, filter: s => path.basename(s) !== '.DS_Store' });
  } else {
    fs.copyFileSync(src, dst);
  }
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

function zipDir(dir, out) {
  const r = spawnSync('zip', ['-r', '-q', out, '.'], { cwd: dir });
  if (r.status !== 0) throw new Error('zip 失败：' + (r.stderr || '').toString());
}

/** 只保留最近的 keep 个版本包，其余删除（res.json 不在此列） */
async function pruneOldZips(release, info) {
  const fresh = await gh.api('GET', 'https://api.github.com/repos/' + info.owner + '/' + info.repo +
    '/releases/tags/' + encodeURIComponent('res'));
  const zips = (fresh.assets || [])
    .filter(a => /^res-.*\.zip$/i.test(a.name))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const drop = zips.slice(keep);
  for (const a of drop) {
    await gh.api('DELETE', 'https://api.github.com/repos/' + info.owner + '/' + info.repo + '/releases/assets/' + a.id);
    console.log('已清理旧资源包 ' + a.name);
  }
  return zips.slice(0, keep).map(a => a.name);
}

(async () => {
  if (!fs.existsSync(path.join(dist, 'index.html'))) {
    throw new Error('找不到网页 dist：' + dist);
  }
  const version = fs.readFileSync(path.join(dist, 'VERSION'), 'utf8').trim();

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'xc-res-'));
  const resDir = path.join(staging, 'res');
  fs.mkdirSync(path.join(resDir, 'web'), { recursive: true });
  fs.mkdirSync(path.join(resDir, 'local-server'), { recursive: true });

  for (const name of WEB_INCLUDE) {
    const src = path.join(dist, name);
    if (!fs.existsSync(src)) { console.warn('跳过缺失：' + name); continue; }
    copyInto(src, path.join(resDir, 'web', name));
  }
  for (const name of SERVER_INCLUDE) {
    const src = path.join(ROOT, 'server', name);
    if (!fs.existsSync(src)) continue;
    copyInto(src, path.join(resDir, 'local-server', name));
  }

  /* 直连飞书：functions/api/*.js 是 ESM，按 .mjs 落地供本地服务动态 import */
  const functionsSrc = path.join(path.dirname(dist), 'functions', 'api');
  const fnDir = path.join(resDir, 'local-server', 'functions');
  fs.mkdirSync(fnDir, { recursive: true });
  for (const name of FN_INCLUDE) {
    const src = path.join(functionsSrc, name + '.js');
    if (!fs.existsSync(src)) { console.warn('跳过缺失函数：' + name); continue; }
    fs.copyFileSync(src, path.join(fnDir, name + '.mjs'));
  }

  // 统计
  let files = 0;
  let bytes = 0;
  (function walk(d) {
    for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name);
      if (f.isDirectory()) walk(p); else { files++; bytes += fs.statSync(p).size; }
    }
  })(resDir);

  /* 发布前凭据自检：资源包会整包进 GitHub Release，文本内容不得含密钥明文 */
  require('./check-secrets.cjs').assertClean([resDir], '资源包');

  const zipName = 'res-' + version + '.zip';
  const outDir = path.join(ROOT, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, zipName);
  zipDir(resDir, zipPath);

  const zsize = fs.statSync(zipPath).size;
  const hash = await sha256(zipPath);

  const info = gh.peekRepo();
  const manifest = {
    version,
    minShell,
    size: zsize,
    sha256: hash,
    url: gh.tagDownloadUrl(info.slug, 'res', zipName),
    tag: 'res',
    builtAt: new Date().toISOString()
  };

  console.log('网页版本 ' + version + '  文件 ' + files + ' 个  ' + (bytes / 1024 / 1024).toFixed(2) + ' MB');
  console.log('压缩包 ' + zipPath + '  ' + (zsize / 1024).toFixed(0) + ' KB');
  console.log('清单 ' + JSON.stringify(manifest, null, 2));

  if (DRY) {
    console.log('\n[dry-run] 未上传；压缩包与清单留在 out/ 供检查。');
    return;
  }

  const release = await gh.ensureRelease('res', {
    name: '资源包（静默热更新）',
    body: '桌面端资源包通道：res.json 为最新清单，res-<网页版本>.zip 按版本保留最近 ' + keep + ' 个供回滚。',
    prerelease: true
  });
  await gh.deleteAsset(release, zipName);
  await gh.uploadAsset(release, zipPath, zipName, 'application/zip');
  console.log('已上传 ' + zipName);

  const resJson = path.join(outDir, 'res.json');
  fs.writeFileSync(resJson, JSON.stringify(manifest, null, 2) + '\n');
  await gh.deleteAsset(release, 'res.json');
  await gh.uploadAsset(release, resJson, 'res.json', 'application/json; charset=utf-8');
  console.log('已更新 res.json');

  const kept = await pruneOldZips(release, info);
  console.log('保留资源包：' + kept.join('、'));
})().catch(e => {
  console.error('发布资源包失败：' + (e && e.message || e));
  process.exit(1);
});
