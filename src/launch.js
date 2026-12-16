'use strict';
// 启动入口：优先 Electron 桌面窗口，未安装则回退到系统浏览器。
// 两种方式共用同一套 HTTP 服务与前端资源，所以调试时可直接用浏览器访问（node src/launch.js --browser）。
//
// 长期运行保障：
// - 写 data/server.pid 供看门狗识别主进程
// - 注册 uncaughtException / unhandledRejection / SIGTERM / SIGINT，让崩溃落到 data/logs/crash.log
// - 退出前清理 PID 文件、关闭 Chrome、保存运行快照
// - 单实例锁：同目录再启动会直接拒绝（避免端口之外的资源争抢）

const path = require('node:path');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { createServer } = require('./server');

const ROOT = path.resolve(__dirname, '..');
const PID_FILE = path.join(ROOT, 'data', 'server.pid');
const CRASH_LOG = path.join(ROOT, 'data', 'logs', 'crash.log');

function listen(server, port, maxTry = 20) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryPort = (p) => {
      server.once('error', (e) => {
        if (e.code === 'EADDRINUSE' && attempt < maxTry) { attempt += 1; tryPort(p + 1); }
        else reject(e);
      });
      server.listen(p, '127.0.0.1', () => resolve(p));
    };
    tryPort(port);
  });
}

async function startServer({ port = 39001 } = {}) {
  const ctx = createServer(ROOT);
  const actual = await listen(ctx.server, port);
  return { ...ctx, port: actual, url: `http://127.0.0.1:${actual}` };
}

function writePid(pid) {
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, String(pid));
  } catch (e) { console.warn('写 PID 文件失败:', e.message); }
}

function clearPid() {
  try { if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE); } catch {}
}

// 同一数据目录只能有一个服务实例（用文件锁思想：抢到锁的写 PID，启第二个时会发现 PID 文件存在且进程仍在 → 拒绝）
function acquireSingleton() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const old = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (Number.isFinite(old) && old > 0) {
        try {
          process.kill(old, 0); // 不抛错 = 进程还活着
          return { ok: false, reason: '已有实例在运行 (PID ' + old + ')。如确认要替换，请先结束旧实例或删除 ' + PID_FILE };
        } catch { /* 旧进程已死，PID 文件残留 → 当作无主，覆盖 */ }
      }
    }
  } catch {}
  writePid(process.pid);
  return { ok: true };
}

function electronBinary() {
  try {
    const e = require('electron');
    return typeof e === 'string' ? e : null;
  } catch { return null; }
}

async function gracefulShutdown(sig, ctx) {
  console.log(`[shutdown] 收到 ${sig}，开始优雅退出…`);
  try { if (ctx && ctx.closeServer) await ctx.closeServer(); } catch (e) { console.warn('关 HTTP 失败:', e.message); }
  try { if (ctx && ctx.shutdownBrowser) await ctx.shutdownBrowser(); } catch (e) { console.warn('关 Chrome 失败:', e.message); }
  clearPid();
  console.log('[shutdown] 完成。');
  // 给日志写盘留点时间
  setTimeout(() => process.exit(0), 200);
}

async function main() {
  const wantBrowser = process.argv.includes('--browser');
  const wantWatchdog = process.argv.includes('--as-daemon');

  // 单实例
  const lock = acquireSingleton();
  if (!lock.ok) {
    console.error(lock.reason);
    process.exit(2);
  }

  // 进程级异常记录
  fs.mkdirSync(path.dirname(CRASH_LOG), { recursive: true });
  const crashLogger = (kind, err) => {
    try {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        kind,
        name: err?.name,
        message: err?.message || String(err),
        stack: (err?.stack || '').slice(0, 800),
        pid: process.pid,
      }) + '\n';
      fs.appendFileSync(CRASH_LOG, line, 'utf8');
    } catch {}
  };
  process.on('uncaughtException', (e) => { crashLogger('uncaughtException', e); console.error('[uncaughtException]', e?.stack || e); });
  process.on('unhandledRejection', (e) => { crashLogger('unhandledRejection', e); console.error('[unhandledRejection]', e?.stack || e); });

  if (!wantBrowser) {
    const bin = electronBinary();
    if (bin) {
      const child = spawn(bin, [path.join(__dirname, 'main.js')], { detached: true, stdio: 'ignore' });
      child.unref();
      console.log('已启动桌面窗口。若窗口未出现，可改用：node src/launch.js --browser');
      console.log('守护模式：node src/launch.js --browser --as-daemon（可由看门狗拉起）');
      return;
    }
    console.log('未检测到 Electron，回退到浏览器模式。');
  }

  const ctx = await startServer();
  console.log(`界面地址：${ctx.url}（关闭本窗口即停止服务）`);
  console.log(`健康检查：${ctx.url}/api/health`);
  console.log(`PID 文件：${PID_FILE}（当前 ${process.pid}）`);

  // 优雅退出
  const onSig = (sig) => gracefulShutdown(sig, ctx);
  process.once('SIGINT', () => onSig('SIGINT'));
  process.once('SIGTERM', () => onSig('SIGTERM'));
  // Windows 没真正的 SIGTERM，但 close 事件来自用户关窗，Node 默认会触发 beforeExit/exit
  process.on('exit', () => { clearPid(); });

  // 首次自动打开浏览器（daemon 模式下跳过，避免重弹窗）
  if (!wantWatchdog) {
    const cmd = process.platform === 'win32' ? 'start "" ' : process.platform === 'darwin' ? 'open ' : 'xdg-open ';
    spawn(`${cmd}"${ctx.url}"`, { shell: true, detached: true, stdio: 'ignore' }).unref();
  } else {
    console.log('已以守护模式启动（不打开浏览器，由看门狗统一拉起）');
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('启动失败：', e.message); process.exit(1); });
}

module.exports = { startServer, listen, writePid, clearPid, acquireSingleton };
