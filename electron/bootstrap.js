/* ============================================================
   首启加载页驱动（首装流程）：res\web 缺失时本地服务出加载页
   （server/index.js 的 BOOTSTRAP_HTML，UI kit 风格），本模块在
   主进程后台下载资源包 → 应用 → 通知主进程 reload 进真实页面。
   - 进度推到加载页状态行（已下载 KB）
   - 20 秒未就绪先给【重试】（下载不中断，好了仍自动进入）
   - 失败给【重试】，全程不需要用户操作
   ============================================================ */
'use strict';

const P = require('./paths');
const R = require('./res-updater');

const HINT_MS = 20000;            // 超时只是提前给重试，不中止下载

module.exports = function createBootstrap(win, { onReady }) {
  let running = false;
  let lastPush = 0;
  let hintTimer = null;

  const run = expr => win.webContents.executeJavaScript(expr).catch(() => {});

  function setStatus(text) {
    return run('(() => { var el = document.getElementById("xc-bs-status");'
      + ' if (el) el.textContent = ' + JSON.stringify(text) + '; })()');
  }

  function setRetry(show) {
    return run('(() => {'
      + ' var b = document.getElementById("xc-bs-retry");'
      + ' var s = document.getElementById("xc-bs-spin");'
      + ' if (b) b.hidden = ' + (show ? 'false' : 'true') + ';'
      + ' if (s) s.hidden = ' + (show ? 'true' : 'false') + ';'
      + ' })()');
  }

  async function attempt() {
    if (running) return;
    running = true;
    clearTimeout(hintTimer);
    await setRetry(false);
    await setStatus('正在下载界面资源…');
    P.log('首启：开始下载界面资源');
    hintTimer = setTimeout(async () => {
      P.log('首启：下载超过 ' + HINT_MS / 1000 + 's 未就绪，先显示重试');
      await setStatus('下载比预期慢，可以点重试或继续稍等…');
      await setRetry(true);
    }, HINT_MS);

    try {
      const r = await R.checkAndPrepare(String(require('../package.json').version), {
        onProgress(bytes, total) {
          const now = Date.now();
          if (now - lastPush < 150) return;      // 节流，别刷太狠
          lastPush = now;
          const kb = Math.floor(bytes / 1024);
          const t = total ? (' / ' + Math.floor(total / 1024)) : '';
          setStatus('正在下载界面资源…（' + kb + ' KB' + t + '）').catch(() => {});
        }
      });
      if (r.state === 'ready') {
        clearTimeout(hintTimer);
        P.log('首启：资源包 ' + r.manifest + ' 下载完成，应用并进入');
        R.applyPendingRes();
        await setStatus('正在进入…');
        running = false;
        onReady();
        return;
      }
      /* up-to-date / needs-shell：本地已有同等或更新版本——直接尝试进入 */
      clearTimeout(hintTimer);
      P.log('首启：资源包检查返回 ' + r.state + '，尝试直接进入');
      running = false;
      onReady();
    } catch (e) {
      clearTimeout(hintTimer);
      running = false;
      P.log('首启：界面资源下载失败：' + (e && e.message || e));
      await setStatus('下载失败，请检查网络后重试');
      await setRetry(true);
    }
  }

  return {
    started: false,
    start() {
      if (this.started) return;
      this.started = true;
      attempt();
    },
    retry() {
      P.log('首启：用户点击重试');
      attempt();
    }
  };
};
