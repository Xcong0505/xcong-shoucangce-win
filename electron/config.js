/* ============================================================
   常量配置（随安装包走，极少数改动；资源包与数据都不在这里）
   ============================================================ */
'use strict';

const feed = require('./update-feed.json');
const REPO = feed.owner + '/' + feed.repo;
const SETUP_NAME = 'Xcong-Shoucangce-Setup.exe';

module.exports = {
  APP_ID: 'com.xiaocong.collection',
  PRODUCT_DIR: '小葱收藏册',

  // 本地服务
  DEFAULT_PORT: 17580,
  PORT_TRIES: 10,                 // 端口被占用时顺序顺延的次数
  CF_BASE: process.env.XC_CF_BASE || 'https://xcong-shoucangce.pages.dev',
  FORWARD_TIMEOUT_MS: 60000,      // 搜索最长 6s、collection 冷启动 5s+，60s 兜底

  // 分发：GitHub Releases（公开仓，固定资产名）
  // 外壳更新用 electron-updater 的 github provider（app-update.yml 由 electron-builder 生成）；
  // 下面的地址给弹窗展示与资源包通道用（M3），仓库归属在 update-feed.json 一处维护。
  REPO,
  SETUP_NAME,
  SHELL_DOWNLOAD_URL: 'https://github.com/' + REPO + '/releases/latest/download/' + encodeURIComponent(SETUP_NAME),
  SHELL_MANIFEST_URL: 'https://github.com/' + REPO + '/releases/latest/download/shell.json',
  RES_RELEASE_TAG: 'res',
  RES_MANIFEST_URL: 'https://github.com/' + REPO + '/releases/download/res/res.json',
  RES_ASSET_BASE: 'https://github.com/' + REPO + '/releases/download/res/',

  // 窗口（PRD 1.0.7 §2.1 修订 1：沿用系统默认标题栏、不另加高度，最小高度维持 640）
  WINDOW: {
    width: 1280,
    height: 800,
    minWidth: 500,
    minHeight: 640
  },
  TITLEBAR_H: 32,                  // 系统默认标题栏高度（约 32px，修订 1）；外壳浮层贴其下沿
  MENU_BTN: {                      // 「⋯」按钮（修订 1 / D7）：系统三按钮左侧同高并列
    W: 46,
    H: 32,
    AREA_W: 138                    // 系统三按钮区宽度（3×46 估计值，Win 真机校准时可微调）
  },

  // 大图加载（PRD 1.0.7 §5.3：沿用网页防频控口径）
  BIGIMAGES: {
    CONCURRENCY: 3,                // 全局并发 3，勿调大
    MAX_TRIES: 5,                  // 单张最多 5 次
    TIMEOUT_MS: 20000,             // 单张超时（对齐网页下载器）
    AUDIT_DELAY_MS: 2000           // 队列空闲后抽验缓存的起步延迟
  },

  // 关闭时等待在途写
  CLOSE_WAIT_MS: 20000
};
