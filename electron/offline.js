/* ============================================================
   在线状态提示条（PRD 1.0.5 §3 / §5）：外壳自有元素，executeJavaScript
   注入到页面顶部；不弹模态、不改网页任何文件。
   - 三档提示（全通不显示）：
       仅 CF 断   → 橙档「与云服务器连接中断：浏览和保存正常，搜索暂不可用」
       仅飞书断   → 橙档「飞书直连中断：浏览正常，保存改走云端通道（可能变慢）」
       全断       → 红档「当前离线，仅显示上次数据」
   - 全通 / 设计内 CF 模式（feishu:'na'）不显示（属设计内模式，非故障）
   - 文案为产品定稿不得改字；配色与网页 v3.4.0 查重提示条同值（内联）：
       橙档 文字 #FFA82D / 底 rgba(255,168,45,.08)
       红档 文字 #E5444C / 底 rgba(229,68,76,.08)
   - 右侧文字按钮「重试」：点击变「重试中…」并禁用（热区 ≥ 32px），
     通过 window.xcShell.retryOnline() 通知主进程立即探测
   ============================================================ */
'use strict';

const BANNER_ID = 'xc-status-bar';
const TEXT_ID = 'xc-status-text';
const BTN_ID = 'xc-status-retry';

const TIERS = {
  'cf-down': {
    text: '与云服务器连接中断：浏览和保存正常，搜索暂不可用',
    color: '#FFA82D',
    bg: 'rgba(255,168,45,.08)'
  },
  'feishu-down': {
    text: '飞书直连中断：浏览正常，保存改走云端通道（可能变慢）',
    color: '#FFA82D',
    bg: 'rgba(255,168,45,.08)'
  },
  'all-down': {
    text: '当前离线，仅显示上次数据',
    color: '#E5444C',
    bg: 'rgba(229,68,76,.08)'
  }
};

function applyScript(tier) {
  const cfg = TIERS[tier];
  return '(() => {\n'
    + '  var cfg = ' + JSON.stringify(cfg) + ';\n'
    + '  var el = document.getElementById(' + JSON.stringify(BANNER_ID) + ');\n'
    + '  if (!el) {\n'
    + '    el = document.createElement("div");\n'
    + '    el.id = ' + JSON.stringify(BANNER_ID) + ';\n'
    + '    el.setAttribute("data-xc-shell", "status-bar");\n'
    + '    el.style.cssText = "position:fixed;top:32px;left:0;right:0;z-index:2147483400;"\n'
    + '      + "display:flex;align-items:center;box-sizing:border-box;min-height:40px;"\n'
    + '      + "padding:4px 12px;"\n'
    + '      + "font:400 12px/20px \\"PingFang SC\\",\\"Microsoft YaHei\\",sans-serif;";\n'
    + '    var tx = document.createElement("span");\n'
    + '    tx.id = ' + JSON.stringify(TEXT_ID) + ';\n'
    + '    tx.style.cssText = "flex:1 1 auto;min-width:0;text-align:center;white-space:nowrap;"\n'
    + '      + "overflow:hidden;text-overflow:ellipsis;";\n'
    + '    var btn = document.createElement("button");\n'
    + '    btn.id = ' + JSON.stringify(BTN_ID) + ';\n'
    + '    btn.type = "button";\n'
    + '    btn.textContent = "重试";\n'
    + '    btn.style.cssText = "flex:none;min-height:32px;padding:0 8px;margin-left:8px;"\n'
    + '      + "border:0;background:transparent;cursor:pointer;white-space:nowrap;"\n'
    + '      + "font:inherit;color:inherit;";\n'
    + '    btn.onclick = function () {\n'
    + '      if (btn.disabled) return;\n'
    + '      btn.disabled = true;\n'
    + '      btn.textContent = "重试中…";\n'
    + '      try { if (window.xcShell && window.xcShell.retryOnline) window.xcShell.retryOnline(); } catch (e) {}\n'
    + '    };\n'
    + '    el.appendChild(tx);\n'
    + '    el.appendChild(btn);\n'
    + '    (document.body || document.documentElement).appendChild(el);\n'
    + '  }\n'
    + '  el.style.color = cfg.color;\n'
    + '  el.style.backgroundColor = cfg.bg;\n'
    + '  var tx = document.getElementById(' + JSON.stringify(TEXT_ID) + ');\n'
    + '  if (tx) tx.textContent = cfg.text;\n'
    + '  var btn = document.getElementById(' + JSON.stringify(BTN_ID) + ');\n'
    + '  if (btn) { btn.disabled = false; btn.textContent = "重试"; }\n'
    + '  return "applied";\n'
    + '})()';
}

/** 渲染/更新提示条到指定档位（tier 为 ok 或未知档时等效 hide） */
async function apply(wc, tier) {
  if (!wc || wc.isDestroyed()) return 'no-wc';
  if (!TIERS[tier]) return hide(wc);
  try { return await wc.executeJavaScript(applyScript(tier)); } catch (e) { return 'error'; }
}

async function hide(wc) {
  if (!wc || wc.isDestroyed()) return 'no-wc';
  try {
    return await wc.executeJavaScript(
      '(() => { var el = document.getElementById(' + JSON.stringify(BANNER_ID) + ');'
      + ' if (el) { el.remove(); return "removed"; } return "absent"; })()'
    );
  } catch (e) { return 'error'; }
}

module.exports = { apply, hide, TIERS, BANNER_ID, TEXT_ID, BTN_ID };
