/* ============================================================
   发布前凭据自检：扫描待发布/待提交的文本文件里是否出现密钥明文
   - 只报「文件 + 规则名」，绝不打印匹配到的值
   - 命中即抛错，调用方（publish-shell / publish-res / CI）随之中止
   - .env.local 是本地私有文件：跳过内容扫描，但要求它已被 .gitignore 忽略
   用法：node scripts/check-secrets.cjs [路径...]（缺省扫描仓库根目录）
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

const SKIP_DIRS = new Set(['node_modules', '.git', 'out', 'release', 'dist', '.dev']);

const TEXT_EXT = new Set([
  '.js', '.cjs', '.mjs', '.json', '.md', '.yml', '.yaml', '.txt', '.html',
  '.css', '.ps1', '.bat', '.sh', '.toml', '.ini', '.xml', '.env', ''
]);

const RULES = [
  { name: '飞书 app_id（cli_ 开头）', re: /\bcli_[A-Za-z0-9]{12,}\b/ },
  { name: 'GitHub 细粒度 PAT', re: /github_pat_[A-Za-z0-9_]{20,}/ },
  { name: 'GitHub 经典 PAT / OAuth', re: /gh[pousr]_[A-Za-z0-9]{30,}/ },
  { name: 'app_secret 明文赋值', re: /"app_secret"\s*:\s*"[^"\s]{16,}"/ },
  {
    name: '密钥类环境变量赋值',
    re: /(?:FEISHU_APP_ID|FEISHU_APP_SECRET|COLLECTION_APP_TOKEN|GITHUB_TOKEN|TMDB_API_KEY|FIGMA_ACCESS_TOKEN)\s*[=:]\s*["']?[A-Za-z0-9_-]{12,}/
  }
];

function isTextFile(file) {
  if (TEXT_EXT.has(path.extname(file).toLowerCase())) return true;
  const base = path.basename(file);
  return base === '.gitignore' || base === '_redirects' || base === '_headers';
}

function isGitIgnored(file) {
  const r = spawnSync('git', ['check-ignore', '-q', file], { cwd: ROOT });
  return r.status === 0;
}

/** 扫描一个文件；返回 [{file, rule}]，不含值 */
function scanFile(file, hits) {
  const base = path.basename(file);
  if (base === '.env.local' || base === '.env') {
    if (!isGitIgnored(file)) hits.push({ file, rule: '.env* 未被 .gitignore 忽略' });
    return;
  }
  if (!isTextFile(file)) return;
  let st;
  try { st = fs.statSync(file); } catch (e) { return; }
  if (!st.isFile() || st.size > 4 * 1024 * 1024) return;

  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return;               // 二进制（含 NUL）
  const text = buf.toString('utf8');
  for (const r of RULES) {
    if (r.re.test(text)) hits.push({ file, rule: r.name });
  }
}

function walk(target, hits) {
  let st;
  try { st = fs.statSync(target); } catch (e) { return; }
  if (st.isFile()) return scanFile(target, hits);
  if (!st.isDirectory()) return;
  for (const f of fs.readdirSync(target, { withFileTypes: true })) {
    if (f.isDirectory()) {
      if (SKIP_DIRS.has(f.name)) continue;
      walk(path.join(target, f.name), hits);
    } else {
      scanFile(path.join(target, f.name), hits);
    }
  }
}

/** 扫描若干文件/目录，返回命中列表 */
function scanPaths(paths) {
  const hits = [];
  for (const p of paths) walk(path.resolve(p), hits);
  return hits;
}

function formatHits(hits) {
  return hits
    .map(h => '  ' + path.relative(ROOT, h.file) + '  ←  ' + h.rule)
    .join('\n');
}

/** 命中即抛错；label 用于报错时说明扫的是哪一批 */
function assertClean(paths, label) {
  const hits = scanPaths(paths);
  if (hits.length) {
    throw new Error((label || '发布物') + '中发现疑似凭据明文（值已隐去）：\n' + formatHits(hits));
  }
  return hits.length;
}

module.exports = { scanPaths, assertClean, formatHits };

/* ---------- CLI ---------- */
if (require.main === module) {
  const targets = process.argv.slice(2);
  const list = targets.length ? targets : [ROOT];
  const hits = scanPaths(list);
  if (hits.length) {
    console.error('凭据自检未通过（值已隐去）：\n' + formatHits(hits));
    process.exit(1);
  }
  console.log('凭据自检通过：未发现明文密钥（' + list.map(p => path.relative(ROOT, path.resolve(p)) || '.').join('、') + '）');
}
