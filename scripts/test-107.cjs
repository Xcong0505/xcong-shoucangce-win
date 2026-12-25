/* ============================================================
   PRD 1.0.7 修订2 — 逻辑级验收测试（纯 Node，不启动 Electron，约 60 秒）
   覆盖：
     online.js  §6.3 用例 3/4/7/8/9/10/13/14/16 的判定逻辑
                + 修订2①（3 秒确认重探走 ?force=1；手动重试走 ?fresh=1；
                          forceReprobe 走 ?force=1 且采信）
                + 修订2②（非 200 / JSON 损坏 = 探测异常走待确认；网络层失败立即全断）
                + 修订2⑤（did-fail-load 立即全断，恢复后每页面周期重载一次）
     health.js  §6.3 用例 1/2/4(服务端)/15（慢线路延时、8.5 秒响应、11.5 秒硬收口）
                + force=1 强 bypass / fresh=1 受 4 秒吸连点（修订2①）
   运行：node scripts/test-107.cjs
   ============================================================ */
'use strict';

const http = require('http');
const path = require('path');

const { createOnlineStatus } = require(path.join(__dirname, '..', 'electron', 'online.js'));
const { createHealthProbe } = require(path.join(__dirname, '..', 'server', 'health.js'));

const sleep = ms => new Promise(r => setTimeout(r, ms));
let passCount = 0;
let failCount = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { passCount++; console.log('  PASS  ' + name); }
  else { failCount++; failures.push(name); console.log('  FAIL  ' + name + (detail ? '  → ' + detail : '')); }
}

/* ---------- 可控本地服务：模拟 /api/health 各种响应 ---------- */
function startTestServer() {
  const state = { mode: 'ok', requests: [] };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    state.requests.push({ qs: u.search, at: Date.now() });
    if (u.pathname !== '/api/health') { res.writeHead(404); res.end(); return; }
    if (state.mode === 'refuse') { res.destroy(); return; }               // 连接重置 → 网络层失败
    if (state.mode === 'status-500') { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('boom'); return; }
    if (state.mode === 'bad-json') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{{{ 损坏'); return; }
    let body;
    if (state.mode === 'na') body = { cf: true, feishu: 'na', reason: 'no-cred' };
    else if (state.mode === 'cf-down') body = { cf: false, feishu: true, reason: 'timeout' };
    else if (state.mode === 'feishu-down') body = { cf: true, feishu: false, reason: 'timeout' };
    else if (state.mode === 'cf-fail-na') body = { cf: false, feishu: 'na', reason: 'timeout' };  // 用例3：CF超时+无凭据
    else body = { cf: true, feishu: true, reason: '' };
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  });
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, state, port: srv.address().port })));
}

/* 假窗口：记录提示条注入（档位文案 / 撤条）。
   优先按 PRD 逐字文案匹配（全字命中记档位名，半字命中记 *-partial 以暴露文案改动）。 */
function makeFakeWin(bannerLog) {
  return {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      executeJavaScript: async code => {
        const s = String(code);
        if (s.indexOf('当前离线，仅显示上次数据') >= 0) bannerLog.push('all-down');
        else if (s.indexOf('与云服务器连接中断：浏览和保存正常，搜索暂不可用') >= 0) bannerLog.push('cf-down');
        else if (s.indexOf('飞书直连中断：浏览正常，保存改走云端通道（可能变慢）') >= 0) bannerLog.push('feishu-down');
        else if (s.indexOf('当前离线') >= 0) bannerLog.push('all-down-partial');
        else if (s.indexOf('与云服务器连接中断') >= 0) bannerLog.push('cf-down-partial');
        else if (s.indexOf('飞书直连中断') >= 0) bannerLog.push('feishu-down-partial');
        else if (s.indexOf('el.remove()') >= 0) bannerLog.push('hidden');
        return 'ok';
      }
    }
  };
}

function makeOnline(port, o) {
  const logs = [];
  const bannerLog = [];
  let reloads = 0;
  const fakeWin = makeFakeWin(bannerLog);
  const online = createOnlineStatus({
    log: l => logs.push(l),
    local: () => ({ port, token: 'tok' }),
    win: () => fakeWin,
    bootstrapping: () => false,
    promptVisible: () => false,
    reload: () => { reloads++; },
    pageReady: o.pageReady || (() => true),
    isEditing: o.isEditing || (async () => false)
  });
  return { online, logs, bannerLog, getReloads: () => reloads };
}

/* ---------- online.js 套件 ---------- */

async function t13(s) {
  console.log('T1 用例13/修订2①②：/api/health 500 单次 → 待确认 → 3 秒 force 重探 → 连续异常确认全断');
  process.env.XC_PROBE_MS = '4000';
  const t = makeOnline(s.port, {});
  s.state.mode = 'na';
  t.online.start();
  await sleep(700);
  ok('T1 初始档 = 设计内CF模式', t.online.getTier() === 'cf-mode', String(t.online.getTier()));
  ok('T1 CF模式不显示提示条', t.bannerLog[t.bannerLog.length - 1] === 'hidden');
  s.state.mode = 'status-500';
  await sleep(4600);
  ok('T1 单次异常保持原档（不直接全断）', t.online.getTier() === 'cf-mode', String(t.online.getTier()));
  ok('T1 日志记「待确认」', t.logs.some(l => l.indexOf('(待确认)') >= 0));
  ok('T1 日志记响应异常（HTTP 500）', t.logs.some(l => l.indexOf('响应异常（HTTP 500）') >= 0));
  await sleep(3300);
  ok('T1 连续两次异常 → 确认全断', t.online.getTier() === 'all-down', String(t.online.getTier()));
  ok('T1 日志记「确认」→ 全断', t.logs.some(l => l.indexOf('(确认)') >= 0) && t.logs.some(l => l.indexOf('→ 全断') >= 0));
  ok('T1 确认重探走 ?force=1（修订2①）', s.state.requests.some(r => r.qs === '?force=1'));
  ok('T1 全断红条注入', t.bannerLog[t.bannerLog.length - 1] === 'all-down');
  t.online.stop();
}

async function t4case(s) {
  console.log('T2 用例4：单次异常后 3 秒重探成功 → 保持原档、无红条');
  process.env.XC_PROBE_MS = '4000';
  const t = makeOnline(s.port, {});
  s.state.mode = 'ok';
  t.online.start();
  await sleep(700);
  ok('T2 初始档 = 全通', t.online.getTier() === 'ok', String(t.online.getTier()));
  s.state.mode = 'status-500';
  await sleep(4600);
  ok('T2 保持原档（全通）', t.online.getTier() === 'ok', String(t.online.getTier()));
  ok('T2 日志记「待确认」', t.logs.some(l => l.indexOf('(待确认)') >= 0));
  s.state.mode = 'ok';
  await sleep(3400);
  ok('T2 档位仍全通', t.online.getTier() === 'ok');
  ok('T2 无「确认」降档日志', !t.logs.some(l => l.indexOf('(确认)') >= 0));
  ok('T2 未出现红条', t.bannerLog.indexOf('all-down') < 0);
  t.online.stop();
}

async function t34(s) {
  console.log('T3 用例7 + 修订2②：连接重置 → 立即全断；恢复（页面正常）→ 只撤条不刷新');
  process.env.XC_PROBE_MS = '800';
  const t = makeOnline(s.port, {});
  s.state.mode = 'ok';
  t.online.start();
  await sleep(500);
  ok('T3 初始全通', t.online.getTier() === 'ok');
  s.state.mode = 'refuse';
  await sleep(1500);
  ok('T3 网络层失败立即全断', t.online.getTier() === 'all-down', String(t.online.getTier()));
  ok('T3 日志记「本地服务不可达」', t.logs.some(l => l.indexOf('本地服务不可达') >= 0));
  ok('T3 不走待确认', !t.logs.some(l => l.indexOf('(待确认)') >= 0));
  ok('T3 红条注入', t.bannerLog[t.bannerLog.length - 1] === 'all-down');
  s.state.mode = 'ok';
  await sleep(1500);
  ok('T3 恢复 → 全通', t.online.getTier() === 'ok');
  ok('T3 只撤条不刷新（用例7）', t.getReloads() === 0 && t.logs.some(l => l.indexOf('只撤条不刷新') >= 0));
  t.online.stop();
}

async function t58(s) {
  console.log('T4 用例8/14 + 修订2③：编辑中（弹窗/输入聚焦）全断恢复 → 不刷新、记跳过');
  process.env.XC_PROBE_MS = '800';
  const t = makeOnline(s.port, { isEditing: async () => true });
  s.state.mode = 'ok';
  t.online.start();
  await sleep(500);
  s.state.mode = 'refuse';
  await sleep(1500);
  ok('T4 立即全断', t.online.getTier() === 'all-down');
  s.state.mode = 'ok';
  await sleep(1500);
  ok('T4 编辑中不重载', t.getReloads() === 0);
  ok('T4 日志记「编辑中跳过自动刷新」', t.logs.some(l => l.indexOf('编辑中跳过自动刷新') >= 0));
  ok('T4 只撤条', t.bannerLog[t.bannerLog.length - 1] === 'hidden');
  t.online.stop();
}

async function t916(s) {
  console.log('T5 用例9/16 + 修订2⑤：did-fail-load 立即全断 → 恢复重载一次（每周期最多 1 次）');
  process.env.XC_PROBE_MS = '1000';
  const t = makeOnline(s.port, {});
  s.state.mode = 'ok';
  t.online.start();
  await sleep(500);
  t.online.markLoadFailed();
  await sleep(250);            /* 断言须早于下一次轮询（1s），避免恢复探测抢占 */
  ok('T5 did-fail-load 立即全断（不走待确认）',
    t.online.getTier() === 'all-down' && !t.logs.some(l => l.indexOf('(待确认)') >= 0), String(t.online.getTier()));
  await sleep(1600);
  ok('T5 恢复自动重载一次（用例9）', t.getReloads() === 1 && t.logs.some(l => l.indexOf('本地服务恢复，重新加载页面') >= 0));
  t.online.markLoadFailed();
  await sleep(250);
  await sleep(1600);
  ok('T5 同周期最多重载 1 次', t.getReloads() === 1 && t.logs.some(l => l.indexOf('本次加载周期已重载过') >= 0));
  await t.online.notePageLoad();
  t.online.markLoadFailed();
  await sleep(250);
  await sleep(1600);
  ok('T5 新页面周期可再重载', t.getReloads() === 2, String(t.getReloads()));
  t.online.stop();
}

async function t10(s) {
  console.log('T6 用例10 + 修订2①：手动「重试」采信当次结果、走 ?fresh=1（异常也立即全断）');
  process.env.XC_PROBE_MS = '60000';
  const t = makeOnline(s.port, {});
  s.state.mode = 'ok';
  t.online.start();
  await sleep(500);
  ok('T6 初始全通', t.online.getTier() === 'ok');
  s.state.mode = 'status-500';
  await t.online.retry();
  await sleep(200);
  ok('T6 重试采信当次结果 → 全断', t.online.getTier() === 'all-down', String(t.online.getTier()));
  ok('T6 不叠加待确认', !t.logs.some(l => l.indexOf('(待确认)') >= 0));
  ok('T6 手动重试走 ?fresh=1', s.state.requests.some(r => r.qs === '?fresh=1'));
  t.online.stop();
}

async function t1112(s) {
  console.log('T7 用例11/12 + 修订2①：forceReprobe 走 ?force=1 且采信（配置保存/清除后档位即时更新）');
  process.env.XC_PROBE_MS = '60000';
  const t = makeOnline(s.port, {});
  s.state.mode = 'na';
  t.online.start();
  await sleep(500);
  ok('T7 初始 = 设计内CF模式', t.online.getTier() === 'cf-mode');
  s.state.mode = 'ok';
  await t.online.forceReprobe();
  await sleep(200);
  ok('T7 强制重探采信 → 全通', t.online.getTier() === 'ok', String(t.online.getTier()));
  ok('T7 走 ?force=1', s.state.requests.some(r => r.qs === '?force=1'));
  ok('T7 不叠加待确认', !t.logs.some(l => l.indexOf('(待确认)') >= 0));
  t.online.stop();
}

async function tBadJson(s) {
  console.log('T8 修订2②：200 但 JSON 损坏 = 探测异常 → 待确认（不直接全断）');
  process.env.XC_PROBE_MS = '60000';
  const t = makeOnline(s.port, {});
  s.state.mode = 'ok';
  t.online.start();
  await sleep(500);
  s.state.mode = 'bad-json';
  await t.online.forceReprobe();     /* force 模式采信 → 全断（手动语义）；先验证异常识别 */
  ok('T8 JSON 损坏被识别为探测异常', t.logs.some(l => l.indexOf('JSON 损坏或结构非法') >= 0));
  t.online.stop();
  /* 再验证 auto 模式：单次 JSON 损坏走待确认 */
  process.env.XC_PROBE_MS = '4000';
  const t2 = makeOnline(s.port, {});
  s.state.mode = 'ok';
  t2.online.start();
  await sleep(700);
  s.state.mode = 'bad-json';
  await sleep(4600);
  ok('T8 auto 模式单次 JSON 损坏 → 保持原档 + 待确认',
    t2.online.getTier() === 'ok' && t2.logs.some(l => l.indexOf('(待确认)') >= 0), String(t2.online.getTier()));
  t2.online.stop();
}

/* ---------- health.js 套件（stub 全局 fetch） ---------- */
function mkResp(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body)
  };
}

async function healthSuite() {
  console.log('H 套件：health.js 缓存 / 强 bypass / 硬收口（stub fetch）');
  const realFetch = global.fetch;
  let fetchCount = 0;
  global.fetch = async url => {
    fetchCount++;
    const u = String(url);
    if (u.includes('/VERSION')) return mkResp(200, 'v3.5.0');
    if (u.includes('tenant_access_token')) return mkResp(200, JSON.stringify({ code: 0, tenant_access_token: 'stub', expire: 7200 }));
    if (u.includes('/tables')) return mkResp(200, JSON.stringify({ code: 0 }));
    if (u.includes('/api/config')) return mkResp(200, JSON.stringify({ appToken: 'stub-app-token' }));
    return mkResp(404, '');
  };
  try {
    /* H1 用例15：CF 支路 13 秒慢响应 → 约 11.5 秒硬收口（修订2④） */
    const logs1 = [];
    const h1 = createHealthProbe({ cfBase: 'https://cf.test', feishu: () => ({}), cfDelayMs: 13000, log: l => logs1.push(l) });
    let t0 = Date.now();
    const r1 = await h1.check({});
    const el1 = Date.now() - t0;
    ok('H1 用例15：约 11.5 秒硬收口返回', el1 >= 11300 && el1 <= 12400, el1 + 'ms');
    ok('H1 未完成支路记超时失败（cf=false）', r1.cf === false);
    ok('H1 日志记「硬收口」', logs1.some(l => l.indexOf('硬收口') >= 0));
    ok('H1 飞书无凭据归 na', r1.feishu === 'na');

    /* H2 用例1/2：8.5 秒慢响应 → 正常返回 cf=true（外壳 16 秒内不会判不可达） */
    const h2 = createHealthProbe({ cfBase: 'https://cf.test', feishu: () => ({}), cfDelayMs: 8500, log: () => {} });
    t0 = Date.now();
    const r2 = await h2.check({});
    const el2 = Date.now() - t0;
    ok('H2 用例2：8.5 秒响应正常返回 cf=true', r2.cf === true && el2 >= 8400 && el2 <= 10000, el2 + 'ms cf=' + r2.cf);
    ok('H2 未记超时', r2.reason !== 'timeout');

    /* H3 修订2①：force=1 强 bypass；fresh=1 受 4 秒吸连点 */
    fetchCount = 0;
    const h3 = createHealthProbe({ cfBase: 'https://cf.test', feishu: () => ({}), log: () => {} });
    await h3.check({});
    ok('H3 普通探测发 1 次请求', fetchCount === 1, String(fetchCount));
    await h3.check({});
    ok('H3 10 秒内缓存命中不重发', fetchCount === 1, String(fetchCount));
    await h3.check({ force: true });
    ok('H3 force=1 绕过缓存重探', fetchCount === 2, String(fetchCount));
    await h3.check({ fresh: true });
    ok('H3 fresh=1 距强制探测 <4 秒被吸连点', fetchCount === 2, String(fetchCount));
    await sleep(4200);
    await h3.check({ fresh: true });
    ok('H3 fresh=1 满 4 秒后可新探', fetchCount === 3, String(fetchCount));
    await h3.check({ force: true });
    ok('H3 force=1 不受 4 秒间隔限制', fetchCount === 4, String(fetchCount));

    /* H4 用例4 服务端：cfFailFirst 首次失败、随后恢复 */
    const h4 = createHealthProbe({ cfBase: 'https://cf.test', feishu: () => ({}), cfFailFirst: true, log: () => {} });
    const r4a = await h4.check({ force: true });
    const r4b = await h4.check({ force: true });
    ok('H4 用例4：首次 CF 失败、第二次成功', r4a.cf === false && r4b.cf === true);
  } finally {
    global.fetch = realFetch;
  }
}

/* ---------- T9/T10：用例5/6 橙档（仅CF断 / 仅飞书断） ---------- */
async function t56case(s) {
  console.log('T9 用例5：CF断+飞书通 → 待确认 → 3秒force重探确认 → 橙档「与云服务器连接中断…」');
  /* 轮询须 > CONFIRM_MS(3s)，保证第二次失败来自 3 秒强探（force=1）而非自动轮询（生产 POLL_MS=30s 同理） */
  process.env.XC_PROBE_MS = '4000';
  const a = makeOnline(s.port, {});
  s.state.mode = 'ok';
  a.online.start();
  await sleep(700);
  ok('T9 初始全通', a.online.getTier() === 'ok');
  const reqBefore = s.state.requests.length;
  s.state.mode = 'cf-down';
  await sleep(4600);
  ok('T9 单次降档保持原档（待确认）', a.online.getTier() === 'ok' && a.logs.some(l => l.indexOf('(待确认)') >= 0));
  await sleep(3400);
  ok('T9 确认换档 → 仅CF断档', a.online.getTier() === 'cf-down', String(a.online.getTier()));
  ok('T9 橙档逐字文案注入', a.bannerLog[a.bannerLog.length - 1] === 'cf-down', String(a.bannerLog[a.bannerLog.length - 1]));
  ok('T9 确认重探走 ?force=1', s.state.requests.slice(reqBefore).some(r => r.qs === '?force=1'));
  a.online.stop();

  console.log('T10 用例6：飞书断+CF通 → 橙档「飞书直连中断…」（首探直接落档）');
  const b = makeOnline(s.port, {});
  s.state.mode = 'feishu-down';
  b.online.start();
  await sleep(800);
  ok('T10 仅飞书断档', b.online.getTier() === 'feishu-down', String(b.online.getTier()));
  ok('T10 橙档逐字文案注入', b.bannerLog[b.bannerLog.length - 1] === 'feishu-down', String(b.bannerLog[b.bannerLog.length - 1]));
  b.online.stop();
  s.state.mode = 'ok';
}

/* ---------- T11：用例3 CF超时(cf=fail)+feishu=na → 确认后全断红条 ---------- */
async function tCase3(s) {
  console.log('T11 用例3：CF超时(cf=fail)+feishu=na → 待确认 → 3秒force重探 → 确认全断红条+两条日志');
  /* health 层「超时≥12秒→cf=false」由 H1 覆盖；此处覆盖外壳档位层「连续两次失败→确认全断」 */
  process.env.XC_PROBE_MS = '4000';
  const a = makeOnline(s.port, {});
  s.state.mode = 'na';
  a.online.start();
  await sleep(700);
  ok('T11 初始档 = 设计内CF模式', a.online.getTier() === 'cf-mode', String(a.online.getTier()));
  const reqBefore = s.state.requests.length;
  s.state.mode = 'cf-fail-na';
  await sleep(4600);
  ok('T11 单次全断降档保持原档（待确认）', a.online.getTier() === 'cf-mode' && a.logs.some(l => l.indexOf('(待确认)') >= 0));
  ok('T11 待确认期间无红条', a.bannerLog[a.bannerLog.length - 1] !== 'all-down', String(a.bannerLog[a.bannerLog.length - 1]));
  await sleep(3400);
  ok('T11 确认 → 全断', a.online.getTier() === 'all-down', String(a.online.getTier()));
  ok('T11 日志记「待确认」+「确认」两条', a.logs.some(l => l.indexOf('(待确认)') >= 0) && a.logs.some(l => l.indexOf('(确认)') >= 0));
  ok('T11 全断红条逐字文案注入', a.bannerLog[a.bannerLog.length - 1] === 'all-down', String(a.bannerLog[a.bannerLog.length - 1]));
  ok('T11 确认重探走 ?force=1', s.state.requests.slice(reqBefore).some(r => r.qs === '?force=1'));
  a.online.stop();
  s.state.mode = 'ok';
}

/* ---------- 主流程 ---------- */
(async () => {
  const s = await startTestServer();
  try {
    await t13(s);
    await t4case(s);
    await t56case(s);
    await tCase3(s);
    await t34(s);
    await t58(s);
    await t916(s);
    await t10(s);
    await t1112(s);
    await tBadJson(s);
    await healthSuite();
  } catch (e) {
    failCount++;
    failures.push('套件异常：' + (e && e.message));
    console.log('  FAIL  套件异常：' + (e && e.stack || e));
  } finally {
    s.srv.close();
  }
  console.log('\n==== 汇总：' + passCount + ' PASS / ' + failCount + ' FAIL ====');
  if (failCount) console.log('失败项：' + failures.join(' | '));
  process.exitCode = failCount ? 1 : 0;
})();