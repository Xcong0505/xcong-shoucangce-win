/* ============================================================
   离线提示条（PRD §6.4）：外壳自有元素，executeJavaScript 注入到
   页面顶部；不弹模态、不改网页任何文件。离线显示「当前离线，仅
   显示上次数据」，恢复在线自动移除。写请求失败仍走网页自己的报错。
   ============================================================ */
'use strict';

const BANNER_ID = 'xc-offline-bar';

function script(show) {
  return '(() => {\n'
    + '  var el = document.getElementById(' + JSON.stringify(BANNER_ID) + ');\n'
    + '  if (' + (show ? 'true' : 'false') + ') {\n'
    + '    if (el) return "already";\n'
    + '    el = document.createElement("div");\n'
    + '    el.id = ' + JSON.stringify(BANNER_ID) + ';\n'
    + '    el.setAttribute("data-xc-shell", "offline-bar");\n'
    + '    el.textContent = "当前离线，仅显示上次数据";\n'
    + '    el.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483647;"\n'
    + '      + "padding:6px 12px;text-align:center;pointer-events:none;"\n'
    + '      + "font:12px/1.6 \\"PingFang SC\\",\\"Microsoft YaHei\\",sans-serif;"\n'
    + '      + "color:#fff;background:rgba(208,72,72,.96);";\n'
    + '    (document.body || document.documentElement).appendChild(el);\n'
    + '    return "injected";\n'
    + '  }\n'
    + '  if (el) { el.remove(); return "removed"; }\n'
    + '  return "absent";\n'
    + '})()';
}

/** @param {Electron.WebContents} wc */
async function show(wc) {
  try { return await wc.executeJavaScript(script(true)); } catch (e) { return 'error'; }
}

/** @param {Electron.WebContents} wc */
async function hide(wc) {
  try { return await wc.executeJavaScript(script(false)); } catch (e) { return 'error'; }
}

module.exports = { show, hide, BANNER_ID };
