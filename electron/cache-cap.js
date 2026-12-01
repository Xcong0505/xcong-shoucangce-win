/* ============================================================
   data\cache 容量上限（PRD §2.3/§6.5）：启动时扫描，超过 2GB 按
   最久未用（mtime 最旧）先删，直到降回上限内。只记数量与字节
   汇总日志，不打印文件名——避免任何用户数据细节落日志。
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');

const LIMIT = 2 * 1024 * 1024 * 1024;   // 2GB

/** 递归收集文件（size + mtimeMs）；不可读的路径直接跳过 */
function collect(dir) {
  const out = [];
  let total = 0;
  const walk = d => {
    let names = null;
    try { names = fs.readdirSync(d); } catch (e) { return; }
    for (const name of names) {
      const p = path.join(d, name);
      let st = null;
      try { st = fs.lstatSync(p); } catch (e) { continue; }
      if (st.isDirectory()) { walk(p); continue; }
      if (!st.isFile()) continue;          // 软链/设备文件不碰
      out.push({ p, size: st.size, mtime: st.mtimeMs });
      total += st.size;
    }
  };
  walk(dir);
  return { files: out, total };
}

/**
 * @param {string} dir   data\cache
 * @param {function} log
 * @returns {{before:number, after:number, removedFiles:number, removedBytes:number}}
 */
function enforce(dir, log) {
  const empty = { before: 0, after: 0, removedFiles: 0, removedBytes: 0 };
  if (!dir) return empty;
  let scan;
  try { scan = collect(dir); } catch (e) { return empty; }
  const result = { before: scan.total, after: scan.total, removedFiles: 0, removedBytes: 0 };
  if (scan.total <= LIMIT) return result;

  scan.files.sort((a, b) => a.mtime - b.mtime);   // 最久未用在前
  for (const f of scan.files) {
    if (result.after <= LIMIT) break;
    try { fs.unlinkSync(f.p); } catch (e) { continue; }   // 删不掉就跳过，不阻塞启动
    result.after -= f.size;
    result.removedFiles++;
    result.removedBytes += f.size;
  }
  const gb = n => (n / 1024 / 1024 / 1024).toFixed(2) + 'GB';
  log('缓存清理：' + gb(result.before) + ' → ' + gb(result.after)
    + '，删除 ' + result.removedFiles + ' 个最久未用文件（' + gb(result.removedBytes) + '）');
  return result;
}

module.exports = { enforce, LIMIT };
