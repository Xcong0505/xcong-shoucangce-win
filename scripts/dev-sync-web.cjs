/* ============================================================
   开发用：把网页版 dist 的代码子集同步进 res\web
   - 只同步 index.html / css / js / assets（与资源包内容一致）
   - 每次先清空目标目录，避免网页侧删除的文件在本地残留
   - M2：同时把网页端 functions/api 的三个直连函数同步成 .mjs
   用法：npm run dev:sync [-- --dist <网页dist路径>]
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const P = require('../electron/paths');

const INCLUDE = ['index.html', 'css', 'js', 'assets', 'VERSION'];

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

const dist = path.resolve(argValue('--dist') || process.env.XC_WEB_DIST || path.join(__dirname, '..', '..', '收藏库-网页版', 'dist'));
const target = P.webDir();

if (!fs.existsSync(path.join(dist, 'index.html'))) {
  console.error('找不到网页 dist：' + dist);
  process.exit(1);
}

fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });

let bytes = 0;
let files = 0;
for (const name of INCLUDE) {
  const src = path.join(dist, name);
  if (!fs.existsSync(src)) { console.warn('跳过缺失：' + name); continue; }
  const dst = path.join(target, name);
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.cpSync(src, dst, {
      recursive: true,
      filter: s => path.basename(s) !== '.DS_Store'
    });
  } else {
    fs.copyFileSync(src, dst);
  }
}

// 统计
(function walk(dir) {
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) walk(p);
    else { files++; bytes += fs.statSync(p).size; }
  }
})(target);

const versionFile = path.join(dist, 'VERSION');
const version = fs.existsSync(versionFile) ? fs.readFileSync(versionFile, 'utf8').trim() : 'unknown';

console.log(`已同步网页 ${version} -> ${target}`);
console.log(`文件 ${files} 个，合计 ${(bytes / 1024 / 1024).toFixed(2)} MB`);

/* 飞书直连：functions/api/*.js 原样加载不了（ESM + CF 全局），以 .mjs 形式放 res\local-server\functions */
const functionsSrc = path.join(path.dirname(dist), 'functions', 'api');
const functionsDst = path.join(P.localServerDir(), 'functions');
fs.rmSync(functionsDst, { recursive: true, force: true });
fs.mkdirSync(functionsDst, { recursive: true });
let fnCount = 0;
for (const name of ['collection', 'cover', 'tagicon']) {
  const src = path.join(functionsSrc, name + '.js');
  if (!fs.existsSync(src)) { console.warn('跳过缺失函数：' + name); continue; }
  fs.copyFileSync(src, path.join(functionsDst, name + '.mjs'));
  fnCount++;
}
console.log(`已同步直连函数 ${fnCount} 个 -> ${functionsDst}`);
