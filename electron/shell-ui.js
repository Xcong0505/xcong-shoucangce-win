/* ============================================================
   外壳 UI（PRD 1.0.7 §2 / §3 / §4 / §5 / §7，含修订 1）
   全部注入页面 DOM（xc- 前缀类名，不依赖网页样式表），不改网页文件：
   - 内容区避开系统标题栏（约 32px）：body 下移、.ck-app / 锁屏 / 网页弹窗蒙层适配
   - 标题栏拖动条 + 系统三按钮左侧 46×32「⋯」按钮（修订 1 / D7）
   - 仿 macOS 下拉菜单（关于 / 配置飞书 / 大图加载，关于后分隔线）
   - 外壳弹窗：关于（360）/ 配置飞书（420，先测后存）/ 清除确认 / 大图加载（360）
   - toast（底部居中，✅ / ⚠️）
   层级（§2.4，自下而上）：网页内容 → 网页弹窗/toast → 离线提示条(2147483400)
   → 外壳弹窗(2147483500) → toast(2147483550) → 更新弹窗(2147483600)
   → 下拉菜单面板(2147483610，更新弹窗显示期间仍可操作，§2.3) → 原生层
   ============================================================ */
'use strict';

const C = require('./config');

/* 注入脚本：读取 window.__xcShellCfg（标题栏高度 / 「⋯」按钮几何），
   在页面里建好全部内容区适配、标题栏、菜单、弹窗与 toast。 */
const UI_JS = String.raw`(function () {
  if (window.__xcShellUI) return true;
  var cfg = window.__xcShellCfg || { tb: 32, btnW: 46, btnH: 32, areaW: 138 };
  var TB = cfg.tb, BTN_W = cfg.btnW, BTN_H = cfg.btnH, AREA_W = cfg.areaW;
  var api = {};
  window.__xcShellUI = api;

  var TAB_ICONS = {
    '电影': 'assets/categories/movie.png', '剧集': 'assets/categories/series.png',
    '综艺': 'assets/categories/variety.png', '动画': 'assets/categories/anime.png',
    '游戏': 'assets/categories/game.png'
  };
  var FONT = '"PingFang SC","Microsoft YaHei",system-ui,sans-serif';

  /* ---------------- 样式 ---------------- */
  var css = [
    /* 内容区避开系统标题栏（修订 1：约 32px；不改网页文件，仅注入覆盖） */
    'body { padding-top: ' + TB + 'px !important; box-sizing: border-box !important; }',
    '.ck-app { height: calc(100vh - ' + TB + 'px) !important; min-height: 0 !important; }',
    '.lock-screen { top: ' + TB + 'px !important; }',
    '.ck-overlay { top: ' + TB + 'px !important; }',

    /* 标题栏拖动条 + 左上品牌（icon+标题）+「⋯」按钮
       PRD 1.0.8：外框（标题栏）改为标题色 #222933，icon 改为浅背景色 #EEF0F6 */
    '#xc-titlebar { position: fixed; top: 0; left: 0; right: 0; height: ' + BTN_H + 'px;'
      + ' z-index: 2147483420; -webkit-app-region: drag; background: #222933; }',
    '#xc-brand { position: absolute; left: 12px; top: 0; height: ' + BTN_H + 'px;'
      + ' display: flex; align-items: center; gap: 8px; pointer-events: none;'
      + ' font: 500 12px/' + BTN_H + 'px ' + FONT + '; color: #EEF0F6;'
      + ' white-space: nowrap; letter-spacing: .02em; }',
    '#xc-brand img { display: block; width: 16px; height: 16px; flex: none; border-radius: 4px; }',
    '#xc-menu-btn { position: fixed; top: 0; right: ' + AREA_W + 'px; width: ' + BTN_W + 'px;'
      + ' height: ' + BTN_H + 'px; z-index: 2147483421; -webkit-app-region: no-drag;'
      + ' border: 0; padding: 0; margin: 0; background: transparent; cursor: default;'
      + ' display: flex; align-items: center; justify-content: center; }',
    '#xc-menu-btn:hover { background: rgba(238,240,246,.10); }',
    '#xc-menu-btn:active { background: rgba(238,240,246,.16); }',
    '#xc-menu-btn.xc-open { background: rgba(238,240,246,.10); }',

    /* 下拉菜单 */
    '#xc-menu-catcher { position: fixed; top: 0; left: 0; right: 0; bottom: 0; z-index: 2147483440; }',
    '#xc-menu-panel { position: fixed; top: ' + (TB + 4) + 'px; right: ' + AREA_W + 'px; width: 220px;'
      + ' z-index: 2147483610; box-sizing: border-box; border-radius: 12px;'
      + ' background: rgba(34,41,51,.88); -webkit-backdrop-filter: blur(24px) saturate(1.4);'
      + ' backdrop-filter: blur(24px) saturate(1.4);'
      + ' box-shadow: inset 0 0 0 1px rgba(255,255,255,.14), 0 12px 32px rgba(0,0,0,.28);'
      + ' padding: 6px; opacity: 0; transform: translateY(-4px);'
      + ' transition: opacity .12s ease, transform .12s ease; font-family: ' + FONT + '; }',
    '@supports not ((backdrop-filter: blur(2px)) or (-webkit-backdrop-filter: blur(2px))) {'
      + ' #xc-menu-panel { background: #222933; } }',
    '#xc-menu-panel.xc-show { opacity: 1; transform: translateY(0); }',
    '.xc-menu-item { display: flex; align-items: center; height: 36px; border-radius: 8px;'
      + ' padding: 0 10px; font: 400 14px/36px ' + FONT + '; color: #FAFBFD; cursor: default;'
      + ' user-select: none; -webkit-user-select: none; }',
    '.xc-menu-item:hover, .xc-menu-item.xc-sel { background: rgba(255,255,255,.12); }',
    '.xc-menu-item.xc-disabled { opacity: .4; pointer-events: none; }',
    '.xc-menu-sep { height: 1px; background: rgba(255,255,255,.12); margin: 6px 8px; }',

    /* 外壳弹窗（§7 令牌） */
    '.xc-dlg-mask { position: fixed; top: ' + TB + 'px; left: 0; right: 0; bottom: 0;'
      + ' z-index: 2147483500; background: rgba(0,0,0,.6);'
      + ' display: flex; align-items: center; justify-content: center; font-family: ' + FONT + '; }',
    '.xc-dlg-mask.xc-top { z-index: 2147483510; }',
    '.xc-dlg { box-sizing: border-box; background: #FAFBFD; border-radius: 20px; padding: 24px;'
      + ' display: flex; flex-direction: column; gap: 24px; opacity: 0;'
      + ' transform: translateY(12px) scale(.9);'
      + ' transition: opacity .2s cubic-bezier(.22,.8,.28,1), transform .2s cubic-bezier(.22,.8,.28,1); }',
    '.xc-dlg.xc-in { opacity: 1; transform: translateY(0) scale(1); }',
    '.xc-dlg.xc-out { opacity: 0; transform: translateY(6px) scale(.94);'
      + ' transition: opacity .15s cubic-bezier(.45,0,.9,.5), transform .15s cubic-bezier(.45,0,.9,.5); }',
    '.xc-dlg__title { font-size: 18px; font-weight: 600; line-height: 18px; color: #222933; }',
    '.xc-dlg-about { width: 360px; } .xc-dlg-feishu { width: 420px; }'
      + ' .xc-dlg-bigimg { width: 360px; } .xc-dlg-confirm { width: 320px; gap: 20px; }',

    /* 关于：版本行 + 状态行 */
    '.xc-ver-row { display: flex; align-items: center; justify-content: space-between;'
      + ' height: 40px; gap: 12px; }',
    '.xc-ver-row:not(:last-child) { border-bottom: 1px solid #EEF0F6; }',
    '.xc-ver-label { font-size: 14px; color: #626D80; }',
    '.xc-ver-value { font-size: 14px; font-weight: 600; color: #222933;'
      + ' font-variant-numeric: tabular-nums; text-align: right;'
      + ' white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.xc-about-status { font-size: 14px; color: #626D80; border-top: 1px solid #EEF0F6;'
      + ' padding-top: 14px; margin-top: -6px; }',
    '.xc-about-status.xc-clickable { cursor: pointer; }',
    '.xc-about-status.xc-clickable:hover { color: #404A59; }',

    /* 配置飞书 */
    '.xc-fs-label { font-size: 14px; color: #626D80; margin-bottom: 8px; }',
    '.xc-fs-field { display: flex; flex-direction: column; }',
    '.xc-input { box-sizing: border-box; width: 100%; height: 40px; border-radius: 12px;'
      + ' background: #EEF0F6; border: 1px solid transparent; outline: none;'
      + ' padding: 0 12px; font-size: 14px; color: #222933; font-family: ' + FONT + '; }',
    '.xc-input:focus { border-color: #222933; }',
    '.xc-input::placeholder { color: #8892A6; }',
    '.xc-fs-secret { position: relative; }',
    '.xc-fs-secret .xc-input { padding-right: 42px; }',
    '.xc-fs-eye { position: absolute; right: 0; top: 0; width: 40px; height: 40px;'
      + ' border: 0; background: transparent; cursor: pointer; color: #626D80;'
      + ' display: flex; align-items: center; justify-content: center; padding: 0; }',
    '.xc-fs-hint { font-size: 14px; color: #8892A6; line-height: 1.6; }',
    '.xc-fs-hint a { color: #8892A6; text-decoration: underline; cursor: pointer; }',
    '.xc-fs-result { font-size: 14px; line-height: 1.5; display: none; }',
    '.xc-fs-result.xc-ok { display: block; color: #222933; }',
    '.xc-fs-result.xc-err { display: block; color: #E5444C; }',
    '.xc-fs-status { font-size: 14px; color: #626D80; }',
    '.xc-fs-desc { font-size: 14px; color: #626D80; line-height: 1.7; }',
    '.xc-btnrow { display: flex; align-items: center; gap: 10px; }',
    '.xc-btnrow .xc-spacer { flex: 1; }',
    '.xc-btn { box-sizing: border-box; height: 40px; border-radius: 12px; padding: 0 20px;'
      + ' font-size: 14px; border: 0; cursor: pointer; font-family: ' + FONT + ';'
      + ' background: #EEF0F6; color: #404A59; }',
    '.xc-btn:hover { background: #E4E8F0; }',
    '.xc-btn--primary { background: #222933; color: #FAFBFD; }',
    '.xc-btn--primary:hover { background: #404A59; }',
    '.xc-btn:disabled { opacity: .4; cursor: default; }',
    '.xc-btn:disabled:hover { background: #EEF0F6; }',
    '.xc-btn--primary:disabled:hover { background: #222933; }',
    '.xc-btn--text { background: transparent; color: #E5444C; padding: 0 8px; }',
    '.xc-btn--text:hover { background: rgba(229,68,76,.08); }',

    /* 大图加载行（与网页 .ck-dl 同值） */
    '.xc-dl { display: flex; flex-direction: column; gap: 16px; min-width: 0; }',
    '.xc-dl-row { display: flex; align-items: center; gap: 12px; height: 48px; min-width: 0; }',
    '.xc-dl-icon { width: 48px; height: 48px; flex: none; object-fit: contain; }',
    '.xc-dl-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }',
    '.xc-dl-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }',
    '.xc-dl-name { font-size: 16px; font-weight: 600; line-height: 16px; color: #222933;'
      + ' white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
    '.xc-dl-stat { display: inline-flex; align-items: center; gap: 4px; flex: none; }',
    '.xc-dl-count { font-size: 14px; color: #8892A6; font-variant-numeric: tabular-nums; }',
    '.xc-dl-warn { display: none; align-items: center; justify-content: center;'
      + ' width: 12px; height: 12px; border-radius: 50%; background: #FFA82D;'
      + ' border: 0; padding: 0; cursor: default; }',
    '.xc-dl-warn.xc-on { display: inline-flex; }',
    '.xc-dl-track { height: 4px; border-radius: 999px; background: #EEF0F6; overflow: hidden; }',
    '.xc-dl-bar { display: block; width: 0; height: 100%; border-radius: inherit;'
      + ' background: #222933; transition: width .2s ease; }',
    '.xc-dl-act { display: flex; align-items: center; justify-content: center;'
      + ' width: 48px; height: 48px; flex: none; border: 0; border-radius: 16px;'
      + ' background: #FAFBFD; color: #626D80; cursor: pointer; padding: 0;'
      + ' transition: background-color .12s ease, color .12s ease, transform .24s cubic-bezier(.34,1.56,.64,1); }',
    '.xc-dl-act:active:not(.xc-done) { background: #EEF0F6; color: #404A59; transform: scale(.94); }',
    '.xc-dl-act.xc-done { pointer-events: none; cursor: default; }',
    '.xc-dl-tip { position: fixed; z-index: 2147483560; background: #222933; color: #FAFBFD;'
      + ' font-size: 12px; line-height: 1.6; padding: 6px 10px; border-radius: 8px;'
      + ' max-width: 240px; pointer-events: none; display: none; font-family: ' + FONT + '; }',

    /* toast */
    '#xc-toast-root { position: fixed; left: 50%; bottom: 30px; transform: translateX(-50%);'
      + ' z-index: 2147483550; display: flex; flex-direction: column; gap: 8px;'
      + ' align-items: center; pointer-events: none; font-family: ' + FONT + '; }',
    '.xc-toast { background: #222933; color: #FAFBFD; font-size: 14px; padding: 10px 16px;'
      + ' border-radius: 8px; opacity: 0; transform: translateY(8px);'
      + ' transition: opacity .2s ease, transform .2s ease; white-space: nowrap; }',
    '.xc-toast.xc-in { opacity: 1; transform: translateY(0); }'
  ].join('\n');

  var style = document.createElement('style');
  style.id = 'xc-shell-style';
  style.textContent = css;
  (document.head || document.documentElement).appendChild(style);

  /* ---------------- 小工具 ---------------- */
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function svg(inner, size) {
    return '<svg width="' + (size || 16) + '" height="' + (size || 16) + '" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">' + inner + '</svg>';
  }
  var ICO = {
    /* 「⋯」三点：浅背景色 #EEF0F6（深色标题栏上） */
    dots: svg('<circle cx="3.6" cy="8" r="1.35" fill="#EEF0F6"/><circle cx="8" cy="8" r="1.35" fill="#EEF0F6"/><circle cx="12.4" cy="8" r="1.35" fill="#EEF0F6"/>'),
    download: svg('<path d="M8 2.6v7.6M4.8 7l3.2 3.2L11.2 7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M2.8 12.6h10.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>', 18),
    pause: svg('<rect x="4.4" y="3.4" width="2.6" height="9.2" rx="1" fill="currentColor"/><rect x="9" y="3.4" width="2.6" height="9.2" rx="1" fill="currentColor"/>', 18),
    check: svg('<path d="M3.4 8.4l3.2 3.2 6-6.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>', 18),
    eye: svg('<path d="M1.8 8s2.4-3.8 6.2-3.8S14.2 8 14.2 8s-2.4 3.8-6.2 3.8S1.8 8 1.8 8z" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="8" r="1.7" stroke="currentColor" stroke-width="1.2"/>'),
    eyeOff: svg('<path d="M1.8 8s2.4-3.8 6.2-3.8c1.2 0 2.3.4 3.2 1M14.2 8s-2.4 3.8-6.2 3.8c-1.2 0-2.3-.4-3.2-1M2.6 2.6l10.8 10.8" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="8" cy="8" r="1.7" stroke="currentColor" stroke-width="1.2"/>')
  };

  function shell(fn) { return function () { try { return window.xcShell[fn].apply(null, arguments); } catch (e) { return Promise.reject(e); } }; }
  var hasShell = function () { return !!window.xcShell; };

  /* ---------------- 标题栏（品牌 icon+标题）、「⋯」按钮 ---------------- */
  var titlebar = el('div');
  titlebar.id = 'xc-titlebar';
  document.body.appendChild(titlebar);

  var brand = el('div');
  brand.id = 'xc-brand';
  if (cfg.icon) {
    var brandIco = el('img');
    brandIco.src = cfg.icon;
    brandIco.alt = '';
    brandIco.draggable = false;
    brand.appendChild(brandIco);
  }
  brand.appendChild(el('span', null, '小葱收藏册'));
  titlebar.appendChild(brand);

  var menuBtn = el('button');
  menuBtn.id = 'xc-menu-btn';
  menuBtn.type = 'button';
  menuBtn.title = '菜单';
  menuBtn.setAttribute('aria-label', '菜单');
  menuBtn.innerHTML = ICO.dots;
  document.body.appendChild(menuBtn);

  /* ---------------- 下拉菜单 ---------------- */
  var catcher = el('div');
  catcher.id = 'xc-menu-catcher';
  catcher.style.display = 'none';
  document.body.appendChild(catcher);

  var panel = el('div');
  panel.id = 'xc-menu-panel';
  panel.style.display = 'none';
  document.body.appendChild(panel);

  var menuItems = [];
  var menuOpen = false;
  var menuSel = 0;

  function dataReady() {
    try {
      var app = document.getElementById('app');
      if (!app || app.hidden) return false;
      /* eslint-disable-next-line no-undef */
      if (typeof Store === 'undefined' || !Store || !Store.db || !Store.db.items) return false;
      return true;
    } catch (e) { return false; }
  }

  function buildPanel() {
    panel.innerHTML = '';
    menuItems = [];
    /* PRD 1.0.8：下拉菜单去掉图标，仅文案 */
    var defs = [
      { key: 'about', text: '关于' },
      { sep: true },
      { key: 'feishu', text: '配置飞书' },
      { key: 'bigimg', text: '大图加载', needReady: true }
    ];
    defs.forEach(function (d) {
      if (d.sep) { panel.appendChild(el('div', 'xc-menu-sep')); return; }
      var it = el('div', 'xc-menu-item');
      it.setAttribute('role', 'menuitem');
      it.appendChild(el('span', null, d.text));
      var disabled = !!(d.needReady && !dataReady());
      if (disabled) { it.classList.add('xc-disabled'); it.setAttribute('aria-disabled', 'true'); }
      it.addEventListener('click', function () {
        if (disabled) return;
        closeMenu();
        if (d.key === 'about') api.openAbout();
        else if (d.key === 'feishu') api.openFeishu();
        else if (d.key === 'bigimg') api.openBigImages();
      });
      panel.appendChild(it);
      menuItems.push({ el: it, disabled: disabled, key: d.key });
    });
  }

  function openMenu() {
    if (menuOpen) return;
    buildPanel();
    menuOpen = true;
    menuSel = -1;
    catcher.style.display = 'block';
    panel.style.display = 'block';
    menuBtn.classList.add('xc-open');
    requestAnimationFrame(function () { panel.classList.add('xc-show'); });
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    panel.classList.remove('xc-show');
    menuBtn.classList.remove('xc-open');
    catcher.style.display = 'none';
    setTimeout(function () { if (!menuOpen) panel.style.display = 'none'; }, 130);
  }

  menuBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    if (menuOpen) closeMenu(); else openMenu();
  });
  catcher.addEventListener('click', function () { closeMenu(); });
  catcher.addEventListener('contextmenu', function (e) { e.preventDefault(); closeMenu(); });

  function moveSel(dir) {
    if (!menuItems.length) return;
    var step = dir > 0 ? 1 : -1;
    for (var i = 1; i <= menuItems.length; i++) {
      var idx = (menuSel + step * i + menuItems.length * 2) % menuItems.length;
      if (!menuItems[idx].disabled) { setSel(idx); return; }
    }
  }
  function setSel(idx) {
    menuItems.forEach(function (m, i) { m.el.classList.toggle('xc-sel', i === idx); });
    menuSel = idx;
  }
  function activateSel() {
    if (menuSel >= 0 && menuSel < menuItems.length && !menuItems[menuSel].disabled) {
      menuItems[menuSel].el.click();
    }
  }

  document.addEventListener('keydown', function (e) {
    if (!menuOpen) return;
    if (e.key === 'Escape') { e.preventDefault(); closeMenu(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
    else if (e.key === 'Home') { e.preventDefault(); setSel(menuItems.findIndex(function (m) { return !m.disabled; })); }
    else if (e.key === 'End') {
      e.preventDefault();
      for (var i = menuItems.length - 1; i >= 0; i--) if (!menuItems[i].disabled) { setSel(i); break; }
    } else if (e.key === 'Enter') { e.preventDefault(); activateSel(); }
  }, true);
  window.addEventListener('blur', function () { if (menuOpen) closeMenu(); });

  /* ---------------- 弹窗骨架 ---------------- */
  var dlgStack = [];

  function openDialog(opts) {
    /* opts: { cls, title, maskClose, build(body, handle) } */
    var mask = el('div', 'xc-dlg-mask' + (opts.top ? ' xc-top' : ''));
    var dlg = el('div', 'xc-dlg ' + (opts.cls || ''));
    var title = el('div', 'xc-dlg__title', opts.title || '');
    dlg.appendChild(title);
    var body = el('div');
    body.style.display = 'contents';
    dlg.appendChild(body);
    mask.appendChild(dlg);
    document.body.appendChild(mask);
    var handle = {
      mask: mask, dlg: dlg, body: body,
      close: function () {
        if (handle.closed) return;
        handle.closed = true;
        dlg.classList.remove('xc-in');
        dlg.classList.add('xc-out');
        mask.style.transition = 'opacity .15s ease';
        mask.style.opacity = '0';
        setTimeout(function () { if (mask.parentNode) mask.parentNode.removeChild(mask); }, 160);
        var i = dlgStack.indexOf(handle);
        if (i >= 0) dlgStack.splice(i, 1);
        if (opts.onClose) opts.onClose();
      }
    };
    if (opts.maskClose !== false) {
      mask.addEventListener('click', function (e) { if (e.target === mask) handle.close(); });
    }
    dlgStack.push(handle);
    requestAnimationFrame(function () {
      requestAnimationFrame(function () { dlg.classList.add('xc-in'); });
    });
    if (opts.build) opts.build(body, handle);
    return handle;
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && dlgStack.length && !menuOpen) {
      e.preventDefault();
      dlgStack[dlgStack.length - 1].close();
    }
  }, true);

  /* ---------------- toast ---------------- */
  var toastRoot = el('div');
  toastRoot.id = 'xc-toast-root';
  document.body.appendChild(toastRoot);

  api.toast = function (text) {
    var t = el('div', 'xc-toast', text);
    toastRoot.appendChild(t);
    requestAnimationFrame(function () { t.classList.add('xc-in'); });
    setTimeout(function () {
      t.classList.remove('xc-in');
      setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 220);
    }, 2500);
  };

  /* ---------------- 关于弹窗（§3） ---------------- */
  var aboutSeq = 0;
  api.openAbout = function () {
    var seq = ++aboutSeq;
    var statusEl = null;
    openDialog({
      cls: 'xc-dlg-about',
      title: '关于小葱收藏册',
      maskClose: true,
      build: function (body, handle) {
        var info = el('div');
        var rows = [
          { label: '外壳版本', value: '' },
          { label: '网页版本', value: '' },
          { label: '资源包版本', value: '' }
        ];
        rows.forEach(function (r) {
          var row = el('div', 'xc-ver-row');
          row.appendChild(el('span', 'xc-ver-label', r.label));
          var v = el('span', 'xc-ver-value', '…');
          row.appendChild(v);
          r.el = v;
          info.appendChild(row);
        });
        body.appendChild(info);
        statusEl = el('div', 'xc-about-status', '自动检测更新');
        body.appendChild(statusEl);

        if (hasShell()) {
          window.xcShell.aboutInfo().then(function (d) {
            if (handle.closed || seq !== aboutSeq) return;
            rows[0].el.textContent = (d && d.shell) || '—';
            rows[1].el.textContent = (d && d.web) || '读取失败';
            rows[2].el.textContent = (d && d.res) || '未安装';
          }).catch(function () {
            if (handle.closed || seq !== aboutSeq) return;
            rows[0].el.textContent = '—';
            rows[1].el.textContent = '读取失败';
            rows[2].el.textContent = '未安装';
          });
        }
        runCheck(handle, seq, statusEl);
      }
    });
  };

  function setAboutStatus(statusEl, state, version, onClick) {
    statusEl.classList.remove('xc-clickable');
    if (state === 'checking') { statusEl.textContent = '自动检测更新'; }
    else if (state === 'latest') { statusEl.textContent = '当前已经是最新版本'; }
    else if (state === 'available') {
      statusEl.textContent = '发现新版本 v' + String(version || '').replace(/^v/i, '');
      statusEl.classList.add('xc-clickable');
      statusEl.onclick = function () {
        try { window.xcShell.aboutReshow(); } catch (e) { /* 忽略 */ }
      };
    } else {
      statusEl.textContent = '检测更新失败，点击重试';
      statusEl.classList.add('xc-clickable');
      statusEl.onclick = function () { runCheck(handleOf(statusEl), aboutSeqOf(statusEl), statusEl, true); };
    }
    if (onClick) statusEl.onclick = onClick;
  }

  /* 状态行重试需要拿到当前弹窗句柄：用 WeakMap 记录 */
  var statusHandle = new WeakMap();
  var statusSeq = new WeakMap();
  function handleOf(statusEl) { return statusHandle.get(statusEl); }
  function aboutSeqOf(statusEl) { return statusSeq.get(statusEl) || 0; }

  function runCheck(handle, seq, statusEl, force) {
    statusHandle.set(statusEl, handle);
    statusSeq.set(statusEl, seq);
    setAboutStatusPlain(statusEl, 'checking');
    if (!hasShell()) { setAboutStatusPlain(statusEl, 'failed'); return; }
    window.xcShell.aboutCheck().then(function (r) {
      if (seq !== aboutSeq) return;          // 弹窗已重开/关闭：结果不再展示（检查仍可在后台完成）
      if (!r) { setAboutStatusPlain(statusEl, 'failed'); return; }
      if (r.state === 'available') {
        setAboutStatus(statusEl, 'available', r.version);
      } else if (r.state === 'latest') {
        setAboutStatus(statusEl, 'latest');
      } else {
        setAboutStatus(statusEl, 'failed');
      }
    }).catch(function () {
      if (seq !== aboutSeq) return;
      setAboutStatus(statusEl, 'failed');
    });
  }

  function setAboutStatusPlain(statusEl, state) {
    statusEl.classList.remove('xc-clickable');
    statusEl.onclick = null;
    if (state === 'checking') statusEl.textContent = '自动检测更新';
    else if (state === 'latest') statusEl.textContent = '当前已经是最新版本';
    else if (state === 'failed') {
      statusEl.textContent = '检测更新失败，点击重试';
      statusEl.classList.add('xc-clickable');
      statusEl.onclick = function () { runCheck(handleOf(statusEl), aboutSeqOf(statusEl), statusEl, true); };
    }
  }

  /* ---------------- 配置飞书弹窗（§4） ---------------- */
  api.openFeishu = function () {
    openDialog({
      cls: 'xc-dlg-feishu',
      title: '配置飞书直连',
      maskClose: false,               /* 点蒙层不关闭（防误触丢输入） */
      build: function (body, handle) { buildFeishu(body, handle); }
    });
  };

  function buildFeishu(body, handle) {
    var state = { configured: false, appId: '', testedOk: false, dirty: false, testing: false };

    var statusLine = el('div', 'xc-fs-status', '当前：未配置（走云端通道）');
    body.appendChild(statusLine);

    var desc = el('div', 'xc-fs-desc',
      '飞书凭据只保存在本机 data\\config.json，不会上传、不会写进日志。配置后本机将直接访问飞书；不配置则继续走云端通道。');
    body.appendChild(desc);

    var fields = el('div');
    fields.style.display = 'flex';
    fields.style.flexDirection = 'column';
    fields.style.gap = '16px';

    var idWrap = el('div', 'xc-fs-field');
    idWrap.appendChild(el('div', 'xc-fs-label', 'App ID'));
    var idInput = el('input', 'xc-input');
    idInput.type = 'text';
    idInput.placeholder = '飞书开放平台应用的 App ID（cli_ 开头）';
    idInput.spellcheck = false;
    idWrap.appendChild(idInput);
    fields.appendChild(idWrap);

    var secWrap = el('div', 'xc-fs-field');
    secWrap.appendChild(el('div', 'xc-fs-label', 'App Secret'));
    var secBox = el('div', 'xc-fs-secret');
    var secInput = el('input', 'xc-input');
    secInput.type = 'password';
    secInput.placeholder = '应用 App Secret';
    secInput.spellcheck = false;
    secBox.appendChild(secInput);
    var eyeBtn = el('button', 'xc-fs-eye');
    eyeBtn.type = 'button';
    eyeBtn.title = '显示 / 隐藏';
    eyeBtn.innerHTML = ICO.eye;
    eyeBtn.addEventListener('click', function () {
      var show = secInput.type === 'password';
      secInput.type = show ? 'text' : 'password';
      eyeBtn.innerHTML = show ? ICO.eyeOff : ICO.eye;
    });
    secBox.appendChild(eyeBtn);
    secWrap.appendChild(secBox);
    fields.appendChild(secWrap);
    body.appendChild(fields);

    var hint = el('div', 'xc-fs-hint');
    hint.appendChild(document.createTextNode('在飞书开放平台 → 开发者后台 → 你的应用 → 凭证与基础信息中获取'));
    var link = el('a', null, 'https://open.feishu.cn/app');
    link.addEventListener('click', function (e) {
      e.preventDefault();
      try { window.xcShell.openExternal('https://open.feishu.cn/app'); } catch (err) { /* 忽略 */ }
    });
    hint.appendChild(document.createTextNode('（'));
    hint.appendChild(link);
    hint.appendChild(document.createTextNode('）'));
    body.appendChild(hint);

    var result = el('div', 'xc-fs-result');
    body.appendChild(result);

    var btnRow = el('div', 'xc-btnrow');
    var clearBtn = el('button', 'xc-btn xc-btn--text', '清除配置');
    clearBtn.type = 'button';
    clearBtn.style.display = 'none';
    var spacer = el('span', 'xc-spacer');
    var cancelBtn = el('button', 'xc-btn', '取消');
    cancelBtn.type = 'button';
    var testBtn = el('button', 'xc-btn', '测试连接');
    testBtn.type = 'button';
    var saveBtn = el('button', 'xc-btn xc-btn--primary', '保存');
    saveBtn.type = 'button';
    saveBtn.disabled = true;
    btnRow.appendChild(clearBtn);
    btnRow.appendChild(spacer);
    btnRow.appendChild(cancelBtn);
    btnRow.appendChild(testBtn);
    btnRow.appendChild(saveBtn);
    body.appendChild(btnRow);

    function setResult(kind, text) {
      result.className = 'xc-fs-result' + (kind ? ' xc-' + kind : '');
      result.textContent = text || '';
    }
    function refreshDirty() {
      state.dirty = (!!idInput.value.trim() && idInput.value.trim() !== state.appId)
        || secInput.value.length > 0;
      saveBtn.disabled = !(state.testedOk && state.dirty);
    }
    function lockUI(locked) {
      idInput.disabled = locked;
      secInput.disabled = locked;
      testBtn.disabled = locked;
      saveBtn.disabled = locked || !(state.testedOk && state.dirty);
      clearBtn.disabled = locked;
      cancelBtn.disabled = locked;
    }
    function onInput() {
      state.testedOk = false;
      setResult('', '');
      refreshDirty();
    }
    idInput.addEventListener('input', onInput);
    secInput.addEventListener('input', onInput);

    cancelBtn.addEventListener('click', function () { handle.close(); });

    testBtn.addEventListener('click', function () {
      if (state.testing) return;
      state.testing = true;
      testBtn.textContent = '测试中…';
      lockUI(true);
      setResult('', '');
      var payload = { appId: idInput.value.trim(), appSecret: secInput.value };
      window.xcShell.feishuTest(payload).then(function (r) {
        state.testing = false;
        testBtn.textContent = '测试连接';
        lockUI(false);
        if (r && r.ok) {
          state.testedOk = true;
          setResult('ok', '✅ 连接成功，飞书直连可用');
          refreshDirty();
        } else {
          state.testedOk = false;
          setResult('err', '⚠️ 连接失败：' + ((r && r.reason) || '飞书服务异常'));
          saveBtn.disabled = true;
        }
      }).catch(function () {
        state.testing = false;
        testBtn.textContent = '测试连接';
        lockUI(false);
        state.testedOk = false;
        setResult('err', '⚠️ 连接失败：飞书服务异常');
        saveBtn.disabled = true;
      });
    });

    saveBtn.addEventListener('click', function () {
      if (saveBtn.disabled || state.testing) return;
      saveBtn.disabled = true;
      var payload = { appId: idInput.value.trim(), appSecret: secInput.value };
      window.xcShell.feishuSave(payload).then(function (r) {
        if (r && r.ok) {
          handle.close();
          api.toast('✅ 已保存，正在切换为飞书直连');
        } else {
          saveBtn.disabled = false;
          setResult('err', '⚠️ 保存失败：无法写入配置文件');
          api.toast('⚠️ 保存失败：无法写入配置文件');
        }
      }).catch(function () {
        saveBtn.disabled = false;
        setResult('err', '⚠️ 保存失败：无法写入配置文件');
        api.toast('⚠️ 保存失败：无法写入配置文件');
      });
    });

    clearBtn.addEventListener('click', function () {
      openDialog({
        top: true,
        cls: 'xc-dlg-confirm',
        title: '清除配置',
        maskClose: true,
        build: function (cbody, chandle) {
          cbody.appendChild(el('div', 'xc-fs-desc', '清除后本机将改回云端通道，确定清除？'));
          var row = el('div', 'xc-btnrow');
          var sp = el('span', 'xc-spacer');
          var no = el('button', 'xc-btn', '取消');
          no.type = 'button';
          var yes = el('button', 'xc-btn xc-btn--primary', '清除');
          yes.type = 'button';
          row.appendChild(sp); row.appendChild(no); row.appendChild(yes);
          cbody.appendChild(row);
          no.addEventListener('click', function () { chandle.close(); });
          yes.addEventListener('click', function () {
            chandle.close();
            window.xcShell.feishuClear().then(function () {
              handle.close();
              api.toast('✅ 已清除，已改回云端通道');
            }).catch(function () { /* 忽略：失败不挂提示 */ });
          });
        }
      });
    });

    /* 读取已保存状态（不回显 secret） */
    window.xcShell.feishuInfo().then(function (d) {
      if (handle.closed) return;
      state.configured = !!(d && d.configured);
      state.appId = (d && d.appId) || '';
      if (state.configured) {
        statusLine.textContent = '当前：已配置（直连飞书）';
        idInput.value = state.appId;
        secInput.placeholder = '已保存，留空表示不修改';
        clearBtn.style.display = '';
      } else {
        statusLine.textContent = '当前：未配置（走云端通道）';
        secInput.placeholder = '应用 App Secret';
        clearBtn.style.display = 'none';
      }
      refreshDirty();
    }).catch(function () { /* 读取失败保持未配置态 */ });
  }

  /* ---------------- 大图加载弹窗（§5） ---------------- */
  var biHandle = null;
  var biTip = null;
  var biBound = false;

  function biRender(snap) {
    if (!biHandle || biHandle.closed || !snap || !snap.rows) return;
    snap.rows.forEach(function (row) {
      var ui = biHandle.rowEls[row.tab];
      if (!ui) return;
      ui.count.textContent = (row.done || 0) + '/' + (row.total || 0);
      var pct = row.total ? Math.round((row.done || 0) / row.total * 100) : 0;
      ui.bar.style.width = pct + '%';
      var act = row.state === 'done' ? 'check' : (row.state === 'running' ? 'pause' : 'download');
      if (ui.act.dataset.act !== act) {
        ui.act.dataset.act = act;
        ui.act.innerHTML = act === 'check' ? ICO.check : (act === 'pause' ? ICO.pause : ICO.download);
      }
      var label = act === 'check' ? '已完成' : (act === 'pause' ? '暂停下载' : '下载资源');
      if (ui.act.title !== label) { ui.act.title = label; ui.act.setAttribute('aria-label', label); }
      ui.act.classList.toggle('xc-done', act === 'check');
      var perm = row.permanent || 0;
      ui.warn.classList.toggle('xc-on', perm > 0);
      ui.warn.dataset.tip = perm > 0
        ? (perm + ' 张大图重试 5 次仍失败' + ((row.reasons && row.reasons.length) ? '：' + row.reasons.join('、') : ''))
        : '';
    });
  }

  function biEnsureBind() {
    if (biBound || !hasShell()) return;
    biBound = true;
    window.xcShell.onShellEvent(function (d) {
      if (d && d.type === 'bigimages') biRender(d);
    });
  }

  api.openBigImages = function () {
    biEnsureBind();
    biHandle = openDialog({
      cls: 'xc-dlg-bigimg',
      title: '大图加载',
      maskClose: true,
      build: function (body, handle) {
        handle.rowEls = {};
        var dl = el('div', 'xc-dl');
        body.appendChild(dl);
        handle.rows = [];
        window.xcShell.bigimagesStart().then(function (snap) {
          if (handle.closed) return;
          dl.innerHTML = '';
          handle.rowEls = {};
          (snap.rows || []).forEach(function (row) {
            var r = el('div', 'xc-dl-row');
            var icon = el('img', 'xc-dl-icon');
            icon.src = TAB_ICONS[row.tab] || 'assets/poster-placeholder.png';
            icon.alt = '';
            icon.draggable = false;
            r.appendChild(icon);
            var main = el('div', 'xc-dl-main');
            var meta = el('div', 'xc-dl-meta');
            meta.appendChild(el('span', 'xc-dl-name', row.tab));
            var stat = el('span', 'xc-dl-stat');
            var count = el('span', 'xc-dl-count', '0/0');
            stat.appendChild(count);
            var warn = el('button', 'xc-dl-warn');
            warn.type = 'button';
            warn.setAttribute('aria-label', '下载失败提示');
            stat.appendChild(warn);
            meta.appendChild(stat);
            main.appendChild(meta);
            var track = el('div', 'xc-dl-track');
            var bar = el('span', 'xc-dl-bar');
            track.appendChild(bar);
            main.appendChild(track);
            r.appendChild(main);
            var act = el('button', 'xc-dl-act');
            act.type = 'button';
            act.dataset.act = 'download';
            act.innerHTML = ICO.download;
            act.title = '下载资源';
            act.addEventListener('click', function () {
              if (act.classList.contains('xc-done')) return;
              var next = act.dataset.act === 'pause' ? 'pause' : 'continue';
              window.xcShell.bigimagesRow({ tab: row.tab, action: next }).then(biRender).catch(function () {});
            });
            r.appendChild(act);
            dl.appendChild(r);
            handle.rowEls[row.tab] = { row: r, count: count, bar: bar, act: act, warn: warn };

            warn.addEventListener('mouseenter', function (e) { showBiTip(warn, row.tab); });
            warn.addEventListener('mouseleave', hideBiTip);
          });
          biRender(snap);
        }).catch(function () { /* 数据未就绪：保持空行 */ });
      },
      onClose: function () { biHandle = null; hideBiTip(); }
    });
  };

  function showBiTip(warnEl) {
    var text = warnEl.dataset.tip || '';
    if (!text) return;
    if (!biTip) { biTip = el('div', 'xc-dl-tip'); document.body.appendChild(biTip); }
    biTip.textContent = text;
    biTip.style.display = 'block';
    var r = warnEl.getBoundingClientRect();
    var tw = biTip.offsetWidth, th = biTip.offsetHeight;
    var left = Math.max(8, Math.min(window.innerWidth - tw - 8, r.left + r.width / 2 - tw / 2));
    var top = r.top - th - 8;
    if (top < 8) top = r.bottom + 8;
    biTip.style.left = left + 'px';
    biTip.style.top = top + 'px';
  }
  function hideBiTip() { if (biTip) biTip.style.display = 'none'; }

  return true;
})();`;

/** 读取随包图标并转 data URL（读失败返回空串，标题栏只显示文字） */
let cachedIcon = null;
function appIconDataUrl() {
  if (cachedIcon !== null) return cachedIcon;
  try {
    const buf = require('fs').readFileSync(require('path').join(__dirname, 'app-icon.png'));
    cachedIcon = 'data:image/png;base64,' + buf.toString('base64');
  } catch (e) {
    cachedIcon = '';
  }
  return cachedIcon;
}

/** 把外壳 UI 注入指定窗口（页面每次加载后调用；重复调用安全） */
async function install(wc) {
  if (!wc || wc.isDestroyed()) return false;
  const cfg = {
    tb: C.TITLEBAR_H,
    btnW: C.MENU_BTN.W,
    btnH: C.MENU_BTN.H,
    areaW: C.MENU_BTN.AREA_W,
    /* 标题栏左上品牌图标（随 asar 打包的 64×64 PNG，data URL 下发，离线可用） */
    icon: appIconDataUrl()
  };
  try {
    await wc.executeJavaScript('window.__xcShellCfg = ' + JSON.stringify(cfg) + ';');
    await wc.executeJavaScript(UI_JS);
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = { install };