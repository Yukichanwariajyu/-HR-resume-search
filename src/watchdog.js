'use strict';
// 看门狗：独立进程，守护 boss-recruit-agent 主服务
//
// 工作方式：
// - 每 15s 探测一次 /api/health（超时 5s）
// - 连续 N 次失败 → 通过 data/server.pid 文件杀旧进程，重新启动
// - 杀旧进程前先清僵尸 chrome.exe（防止无人收的浏览器吃内存）
// - 短时间内（默认 5 分钟）崩溃 ≥ M 次 → 停止拉起并打印告警（避免崩死循环）
//
// 用法：
//   node src/watchdog.js
//   配套启动脚本：启动-watchdog.bat
//
// 参数（环境变量）：
//   WATCHDOG_PORT=39001         健康检查端口
//   WATCHDOG_INTERVAL_MS=15000  检测间隔
//   WATCHDOG_TIMEOUT_MS=5000    单次 HTTP 超时
//   WATCHDOG_FAIL_THRESHOLD=3   连续失败几次才重启
//   WATCHDOG_MAX_RESTARTS=8     时间窗内最大重启次数
//   WATCHDOG_WINDOW_MS=300000   时间窗长度（默认 5 分钟）

const path = require('node:path');
const fs = require('node:fs');
const { spawn, execSync } = require('node:child_process');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const PORT = parseInt(process.env.WATCHDOG_PORT || '39001', 10);
const INTERVAL_MS = parseInt(process.env.WATCHDOG_INTERVAL_MS || '15000', 10);
const TIMEOUT_MS = parseInt(process.env.WATCHDOG_TIMEOUT_MS || '5000', 10);
const FAIL_THRESHOLD = parseInt(process.env.WATCHDOG_FAIL_THRESHOLD || '3', 10);
const MAX_RESTARTS = parseInt(process.env.WATCHDOG_MAX_RESTARTS || '8', 10);
const WINDOW_MS = parseInt(process.env.WATCHDOG_WINDOW_MS || '300000', 10);

const PID_FILE = path.join(ROOT, 'data', 'server.pid');
const WD_LOG = path.join(ROOT, 'data', 'logs', 'watchdog.log');
const CRASH_LOG = path.join(ROOT, 'data', 'logs', 'crash.log');
const STOP_FILE = path.join(ROOT, 'data', 'WATCHDOG.STOP');

function nowISO() { return new Date().toISOString(); }
function log(...args) {
  const line = `[${nowISO()}] [watchdog] ${args.join(' ')}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(WD_LOG), { recursive: true });
    fs.appendFileSync(WD_LOG, line + '\n', 'utf8');
  } catch {}
}

// 探测健康
function probeHealth() {
  return new Promise((resolve) => {
    const req = http.get({ hostname: '127.0.0.1', port: PORT, path: '/api/health', timeout: TIMEOUT_MS }, (res) => {
      let body = '';
      res.on('data', (c) => body += c);
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, reason: 'HTTP ' + res.statusCode });
        try {
          const j = JSON.parse(body);
          // 进程如果 fatalErrors 太多或内存 > 700MB，也算不健康
          if (j.memoryMB && j.memoryMB.rss > 700) return resolve({ ok: false, reason: 'RSS>' + j.memoryMB.rss + 'MB' });
          resolve({ ok: true, health: j });
        } catch { resolve({ ok: false, reason: 'invalid JSON' }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, reason: 'timeout' }); });
    req.on('error', (e) => resolve({ ok: false, reason: e.code || e.message }));
  });
}

function readPid() {
  try {
    if (!fs.existsSync(PID_FILE)) return null;
    const pid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

function killPid(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch {}
  // Windows 上 SIGTERM 常被忽略，5s 后强杀
  setTimeout(() => {
    try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', shell: 'cmd.exe' }); } catch {}
  }, 5000);
}

function cleanZombies() {
  // 【安全边界】只清理「本项目专用 Chrome」，绝不能碰用户自己开的浏览器。
  // 判据：进程命令行里包含本项目的 userDataDir（data/chrome-profile）。
  //
  // 旧实现的坑：`if (pid === process.pid) continue` —— process.pid 是看门狗自己这个 node 进程的
  // pid，chrome.exe 的 pid 永远不等于它，所以那个白名单恒不成立，实际效果等同于无差别杀掉
  // 所有 chrome.exe（含用户日常浏览器）。2026-10-21 修正。
  //
  // fail-safe：任何一步取不到命令行，就一个都不杀 —— 宁可留残骸，不能误杀。
  const marker = path.join(ROOT, 'data', 'chrome-profile').toLowerCase();
  // 命令刻意只用一层外层双引号 + 内部单引号：cmd 不识别 \" 转义，写成 -Filter \"...\" 会让
  // 引号配对错乱、管道符跑到引号外面被 cmd 当管道处理。改用 Where-Object 就不需要内层双引号。
  // [char]9 = Tab，作为 PID 与命令行的分隔符（命令行里可能含逗号/空格，只有换行也被 split 掉了）。
  const ps = 'powershell -NoProfile -NonInteractive -Command '
    + '"Get-CimInstance Win32_Process | Where-Object { $_.Name -eq \'chrome.exe\' } '
    + '| ForEach-Object { $_.ProcessId.ToString() + [char]9 + $_.CommandLine }"';

  let lines;
  try {
    lines = execSync(ps, { shell: 'cmd.exe', encoding: 'utf8', timeout: 20000, windowsHide: true })
      .split(/\r?\n/).filter(Boolean);
  } catch (e) {
    log('清理跳过：无法读取 chrome.exe 命令行，为避免误杀不做清理 (' + String(e.message).slice(0, 60) + ')');
    return;
  }
  if (!lines.length) return;

  let killed = 0; let skipped = 0;
  for (const line of lines) {
    const tab = line.indexOf('\t');
    if (tab < 0) { skipped++; continue; }
    const pid = parseInt(line.slice(0, tab), 10);
    if (!Number.isFinite(pid) || pid <= 0) { skipped++; continue; }
    const cmd = line.slice(tab + 1).toLowerCase();
    if (!cmd.includes(marker)) { skipped++; continue; }   // 不是本项目专用 → 放过
    try { process.kill(pid, 'SIGTERM'); killed++; } catch {}
  }
  log(`清理本项目专用 Chrome：终止 ${killed} 个，放过 ${skipped} 个（非本项目的 chrome.exe 一律不动）`);
}

function startServer() {
  const isWin = process.platform === 'win32';
  const child = spawn(
    process.execPath,
    [path.join(ROOT, 'src', 'launch.js'), '--browser', '--as-daemon'],
    {
      cwd: ROOT,
      detached: true,
      stdio: 'ignore',
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=512' },
      shell: isWin,
      windowsHide: true,
    }
  );
  child.unref();
  log('已拉起新进程 PID=' + child.pid);
  return child;
}

// 滑动窗口内的重启次数
const restarts = []; // [{at, reason}]
function recordRestart(reason) {
  restarts.push({ at: Date.now(), reason });
  // 清理窗口外
  while (restarts.length && Date.now() - restarts[0].at > WINDOW_MS) restarts.shift();
}

let failStreak = 0;
let stopping = false;

async function tick() {
  if (stopping) return;

  // 用户可放置 STOP 文件让看门狗退出
  if (fs.existsSync(STOP_FILE)) {
    log(`检测到 STOP 文件 ${STOP_FILE}，看门狗正常退出`);
    stopping = true;
    process.exit(0);
  }

  const r = await probeHealth();
  if (r.ok) {
    if (failStreak > 0) log('恢复：健康检查通过（之前失败 ' + failStreak + ' 次）');
    failStreak = 0;
    return;
  }

  failStreak++;
  log(`健康检查失败（${failStreak}/${FAIL_THRESHOLD}） reason=${r.reason}`);

  if (failStreak < FAIL_THRESHOLD) return;

  // 触发重启
  if (restarts.length >= MAX_RESTARTS) {
    log(`!! ${MAX_RESTARTS} 次重启已用尽（窗口 ${WINDOW_MS / 1000}s），停止重试，请人工排查。最近 5 次原因：`);
    restarts.slice(-5).forEach((x) => log('  - ' + new Date(x.at).toISOString() + ' ' + x.reason));
    log('排查后请删除 data/WATCHDOG.STOP（如果存在）并重新启动看门狗');
    stopping = true;
    // 不退出进程，持续日志（方便排查）；但停止再启
    setInterval(() => {}, 1 << 30);
    return;
  }

  const reason = r.reason;
  recordRestart(reason);

  // 杀旧 + 清理 + 起新
  const oldPid = readPid();
  if (oldPid) {
    log('杀旧进程 PID=' + oldPid);
    killPid(oldPid);
    setTimeout(() => {
      try { fs.unlinkSync(PID_FILE); } catch {}
    }, 6000);
  }
  cleanZombies();

  // 错峰等待，再起
  setTimeout(() => {
    if (stopping) return;
    try { startServer(); } catch (e) { log('拉起新进程失败: ' + e.message); }
    failStreak = 0;
  }, 3000);
}

function main() {
  fs.mkdirSync(path.dirname(WD_LOG), { recursive: true });
  log('===== 看门狗启动 =====');
  log(`PORT=${PORT} INTERVAL=${INTERVAL_MS}ms FAIL_THRESHOLD=${FAIL_THRESHOLD} MAX_RESTARTS=${MAX_RESTARTS}/${WINDOW_MS}ms`);
  // 启动时主动拉起一次（如果没人跑）
  setTimeout(async () => {
    const r = await probeHealth();
    if (!r.ok) {
      log('启动时无服务，主动拉起');
      try { startServer(); } catch (e) { log('主动拉起失败: ' + e.message); }
    } else {
      log('启动时服务已在运行 PID=' + (r.health?.pid || '?'));
    }
  }, 1500);
  setInterval(tick, INTERVAL_MS);

  // 看门狗自身的优雅退出
  process.on('SIGINT', () => { log('SIGINT, exit'); process.exit(0); });
  process.on('SIGTERM', () => { log('SIGTERM, exit'); process.exit(0); });
}

main();
