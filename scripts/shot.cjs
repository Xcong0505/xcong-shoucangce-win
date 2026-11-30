/* ============================================================
   开发用：用 Electron 无头渲染任意 URL 并截图
   用法：npx electron scripts/shot.cjs <url> <out.png> [宽] [高]
   ============================================================ */
'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const [, , url, out, w, h] = process.argv;
const width = Number(w) || 1280;
const height = Number(h) || 800;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width, height, show: false,
    webPreferences: { contextIsolation: true, nodeIntegration: false, offscreen: true }
  });
  await win.loadURL(url);
  await new Promise(r => setTimeout(r, 1500));
  const img = await win.webContents.capturePage();
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(path.resolve(out), img.toPNG());
  console.log('已截图 ' + path.resolve(out));
  app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
