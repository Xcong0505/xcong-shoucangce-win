/* ============================================================
   运行时目录：%LOCALAPPDATA%\小葱收藏册\
     res\    可热更（资源包）
     data\   用户数据，永不参与更新
     current.json  外壳/资源包版本 + 实际端口
   注意：res / data 都【不在安装目录里】——安装目录只放只读程序，
   用户把程序装到 Program Files 时热更仍有写权限（PRD 修订 2）。
   ============================================================ */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('./config');

/** 可写根目录。XC_ROOT 仅供测试覆盖；Windows 用 LOCALAPPDATA，macOS 开发用 Application Support */
function rootDir() {
  if (process.env.XC_ROOT) return process.env.XC_ROOT;
  if (process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, C.PRODUCT_DIR);
  let appData = null;
  try {
    // 在 Electron 内可用；纯 Node（脚本）里 require('electron') 返回的是可执行文件路径
    const electron = require('electron');
    if (electron && electron.app && typeof electron.app.getPath === 'function') appData = electron.app.getPath('appData');
  } catch (e) { /* 纯 Node 环境 */ }
  if (!appData) appData = path.join(os.homedir(), 'Library', 'Application Support');
  return path.join(appData, C.PRODUCT_DIR);
}

const resDir = () => path.join(rootDir(), 'res');
const webDir = () => path.join(resDir(), 'web');
const localServerDir = () => path.join(resDir(), 'local-server');
const dataDir = () => path.join(rootDir(), 'data');
const cacheDir = () => path.join(dataDir(), 'cache');
const logsDir = () => path.join(dataDir(), 'logs');
const currentFile = () => path.join(rootDir(), 'current.json');
const configFile = () => path.join(dataDir(), 'config.json');
/* 大图加载账本（PRD 1.0.7 §5.3）：只记已完成条目，重启后保留；不写网页 localStorage */
const bigImagesFile = () => path.join(dataDir(), 'bigimages.json');

function ensureDirs() {
  for (const d of [rootDir(), resDir(), dataDir(), cacheDir(), logsDir()]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

/** 原子写：先写 .tmp 再 rename，避免半截 JSON（断电/强退时） */
function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const readCurrent = () => readJson(currentFile(), {});
const writeCurrent = obj => writeJsonAtomic(currentFile(), obj);

const readConfig = () => readJson(configFile(), {});
function writeConfig(patch) {
  const cfg = Object.assign(readConfig(), patch || {});
  writeJsonAtomic(configFile(), cfg);
  return cfg;
}

/** 简易滚动日志：data\logs\app-YYYY-MM-DD.log，保留 7 天 */
function log(line) {
  try {
    ensureDirs();
    const d = new Date();
    const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const file = path.join(logsDir(), 'app-' + day + '.log');
    fs.appendFileSync(file, new Date().toISOString() + '  ' + line + '\n', 'utf8');
    // 清理 7 天前的日志
    const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(logsDir())) {
      if (!/^app-\d{4}-\d{2}-\d{2}\.log$/.test(f)) continue;
      const p = path.join(logsDir(), f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch (e) { /* 忽略 */ }
    }
  } catch (e) { /* 日志失败不影响主流程 */ }
}

module.exports = {
  rootDir, resDir, webDir, localServerDir, dataDir, cacheDir, logsDir,
  currentFile, configFile, bigImagesFile,
  ensureDirs, readJson, writeJsonAtomic,
  readCurrent, writeCurrent, readConfig, writeConfig, log
};
