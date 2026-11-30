/* ============================================================
   GitHub Releases 工具（发布外壳 / 资源包共用）
   - 仓库归属只在一处维护：electron/update-feed.json
     可用环境变量覆盖：XC_GH_OWNER / XC_GH_REPO（CI、或「私有代码仓 + 公开下载仓」方案）
   - 写操作凭据：GITHUB_TOKEN 或 GH_TOKEN（本机可写 .env.local，不进仓库）
   - 只依赖 Node 18+ 自带的 fetch，无第三方 SDK
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FEED_FILE = path.join(ROOT, 'electron', 'update-feed.json');
const SETUP_NAME = 'Xcong-Shoucangce-Setup.exe';

/** 本机 .env.local（不进仓库），已存在的环境变量优先 */
function loadEnvLocal() {
  const f = path.join(ROOT, '.env.local');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

/** 不校验占位符，用于 dry-run 展示地址 */
function peekRepo() {
  loadEnvLocal();
  const feed = JSON.parse(fs.readFileSync(FEED_FILE, 'utf8'));
  const owner = process.env.XC_GH_OWNER || feed.owner;
  const repo = process.env.XC_GH_REPO || feed.repo;
  return { owner, repo, slug: owner + '/' + repo };
}

/** 校验后的仓库信息 */
function repoInfo() {
  const info = peekRepo();
  if (!info.owner || /^REPLACE_ME$/i.test(info.owner)) {
    throw new Error('未配置 GitHub 仓库归属：编辑 electron/update-feed.json 的 owner，或设置环境变量 XC_GH_OWNER');
  }
  return info;
}

function token() {
  loadEnvLocal();
  const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
  if (!t) {
    throw new Error('缺少写凭据：设置 GITHUB_TOKEN（CI 自带）或 GH_TOKEN（本机可写进 .env.local）');
  }
  return t;
}

function headers(extra) {
  const h = Object.assign({
    accept: 'application/vnd.github+json',
    'user-agent': 'xcong-shoucangce-win-release',
    'x-github-api-version': '2022-11-28'
  }, extra || {});
  const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (t) h.authorization = 'Bearer ' + t;
  return h;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: headers(body ? { 'content-type': 'application/json; charset=utf-8' } : {}),
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (!res.ok) {
    const err = new Error('GitHub API ' + method + ' ' + url + ' -> ' + res.status + ' ' + text.slice(0, 400));
    err.status = res.status;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

function apiBase(info) {
  return 'https://api.github.com/repos/' + info.owner + '/' + info.repo;
}

/** 有则更新（名字/正文/预发布标记），无则创建 */
async function ensureRelease(tag, opts) {
  const info = repoInfo();
  token();
  const base = apiBase(info);
  let rel = null;
  try {
    rel = await api('GET', base + '/releases/tags/' + encodeURIComponent(tag));
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  if (!rel) {
    return api('POST', base + '/releases', {
      tag_name: tag,
      name: opts.name || tag,
      body: opts.body || '',
      draft: false,
      prerelease: !!opts.prerelease,
      target_commitish: opts.target || undefined
    });
  }
  const patch = {};
  if (opts.name && rel.name !== opts.name) patch.name = opts.name;
  if (typeof opts.body === 'string' && rel.body !== opts.body) patch.body = opts.body;
  if (typeof opts.prerelease === 'boolean' && rel.prerelease !== opts.prerelease) patch.prerelease = opts.prerelease;
  if (!Object.keys(patch).length) return rel;
  return api('PATCH', base + '/releases/' + rel.id, patch);
}

async function deleteAsset(release, name) {
  const hit = (release.assets || []).find(a => a.name === name);
  if (!hit) return false;
  const info = repoInfo();
  await api('DELETE', apiBase(info) + '/releases/assets/' + hit.id);
  release.assets = release.assets.filter(a => a.id !== hit.id);
  return true;
}

/** 单个资产上传（先删同名再传，保持固定名） */
async function uploadAsset(release, filePath, name, contentType) {
  token();
  const url = release.upload_url.replace(/\{[^}]*\}$/, '') + '?name=' + encodeURIComponent(name);
  const data = fs.readFileSync(filePath);
  const res = await fetch(url, {
    method: 'POST',
    headers: headers({
      'content-type': contentType || 'application/octet-stream',
      'content-length': String(data.length)
    }),
    body: data
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error('上传资产 ' + name + ' 失败：' + res.status + ' ' + text.slice(0, 300));
  }
  const json = JSON.parse(text);
  release.assets = (release.assets || []).filter(a => a.name !== name).concat([json]);
  return json;
}

/** 固定名「最新版」直链：永远指向 latest release 里的同名资产 */
function latestDownloadUrl(slug, name) {
  return 'https://github.com/' + slug + '/releases/latest/download/' + encodeURIComponent(name);
}

/** 指定标签的资产地址（资源包用，带版本号） */
function tagDownloadUrl(slug, tag, name) {
  return 'https://github.com/' + slug + '/releases/download/' + encodeURIComponent(tag) + '/' + encodeURIComponent(name);
}

function releasePageUrl(slug) {
  return 'https://github.com/' + slug + '/releases/latest';
}

module.exports = {
  SETUP_NAME,
  loadEnvLocal,
  peekRepo,
  repoInfo,
  token,
  api,
  ensureRelease,
  deleteAsset,
  uploadAsset,
  latestDownloadUrl,
  tagDownloadUrl,
  releasePageUrl
};
