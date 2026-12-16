'use strict';
// 磁盘自动清理：按保留天数裁剪三类数据
//   - run-log 日志：默认 90 天
//   - report 报告：默认 30 天
//   - crash 崩溃日志：默认 14 天（更激进，太多崩溃日志说明有问题）
// 文件名形如 2026-10-14.json / 2026-10-14.md / 2026-10-14.html，全部按 YYYY-MM-DD 前缀判定日期。
//
// 用法：
//   const cleanup = require('./cleanup'); cleanup.run(rootDir); // 同步执行
//   cleanup.startSchedule(rootDir);                              // 启动后立即一次 + 每天一次

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  runLog:    { dir: 'data/runs',    ext: ['.json'],                 keepDays: 90, label: 'run-log' },
  report:    { dir: 'data/reports', ext: ['.md', '.html'],          keepDays: 30, label: '报告' },
  crashLog:  { dir: 'data/logs',    ext: ['.log'],                  keepDays: 14, label: '崩溃日志' },
};

function parseDateFromName(name) {
  // 2026-10-14.md / 2026-10-14_xxxxx.json / crash.log 不匹配
  const m = name.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, d = +m[3];
  const t = new Date(y, mo, d);
  return Number.isFinite(t.getTime()) ? t : null;
}

function sweepDir(absDir, exts, keepDays, now) {
  if (!fs.existsSync(absDir)) return { deleted: 0, kept: 0, scanned: 0 };
  const cutoff = now.getTime() - keepDays * 86400000;
  const files = fs.readdirSync(absDir);
  let deleted = 0, kept = 0, scanned = 0;
  for (const f of files) {
    if (!exts.some((e) => f.endsWith(e))) continue;
    scanned++;
    const d = parseDateFromName(f);
    if (!d) { kept++; continue; }
    if (d.getTime() < cutoff) {
      try { fs.unlinkSync(path.join(absDir, f)); deleted++; }
      catch (e) { kept++; }
    } else { kept++; }
  }
  return { deleted, kept, scanned };
}

function run(rootDir, opts = {}) {
  const now = new Date();
  const out = {};
  for (const [k, spec] of Object.entries(DEFAULTS)) {
    if (opts[k] && opts[k].keepDays != null) spec = { ...spec, ...opts[k] };
    const absDir = path.join(rootDir, spec.dir);
    const res = sweepDir(absDir, spec.ext, spec.keepDays, now);
    out[k] = { dir: absDir, keepDays: spec.keepDays, ...res };
  }
  return out;
}

function startSchedule(rootDir) {
  // 启动立即跑一次
  try {
    const res = run(rootDir);
    for (const [k, v] of Object.entries(res)) {
      if (v.deleted > 0) console.log(`[cleanup] ${k}: 删除 ${v.deleted} 个 / 保留 ${v.kept} 个（${v.keepDays} 天）`);
    }
  } catch (e) { console.warn('[cleanup] 启动清理失败:', e.message); }
  // 每 24 小时一次
  const timer = setInterval(() => {
    try {
      const res = run(rootDir);
      for (const [k, v] of Object.entries(res)) {
        if (v.deleted > 0) console.log(`[cleanup] ${k}: 删除 ${v.deleted} 个`);
      }
    } catch (e) { console.warn('[cleanup] 定时清理失败:', e.message); }
  }, 24 * 3600 * 1000);
  timer.unref();
  return timer;
}

module.exports = { run, startSchedule, DEFAULTS };
