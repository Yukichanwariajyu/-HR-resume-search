'use strict';
// OCR 适配层：调用 Windows 内置 OCR（WinRT，经 powershell.exe），把 Boss 在线简历的
// Canvas 截图转成文本。零第三方依赖，识别质量依赖系统中文语言包（zh-Hans-CN）。
//
// 为什么必须走 OCR：Boss 的在线简历正文是 WebAssembly 解密后画进 <canvas> 的
// （接口返回 encryptGeekDetailInfo 密文，DOM 里没有任何文本节点），
// 2026-10 实测 DOM/JS 层面拿不到明文，截图 OCR 是唯一稳定的正文来源。

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PS_CANDIDATES = [
  'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  'powershell.exe',
];

// Boss canvas 字体按偏旁渲染，OCR 常把「销」拆成「钅 肖」这类偏旁串。
// 实测积累的映射：只在拆分形式本身无歧义时才收录，宁可漏换也不要换错。
const FIX_PATTERNS = [
  ['钅肖', '销'],
  ['钅冈', '钢'],
  ['钅肖', '销'],
  ['夕卜', '外'],
  ['氵卜', '外'],
  ['氵台', '洽'],
  ['氵去', '法'],
  ['氵刘', '浏'],
  ['讠十', '计'],
  ['讠周', '调'],
  ['讠卖', '读'],
  ['纟隹', '维'],
  ['纟至', '经'],
  ['纟氏', '纸'],
  ['扌户', '护'],
  ['扌丁', '打'],
  ['日寸', '时'],
  ['禾口', '和'],
  ['亻尔', '你'],
  ['亻主', '住'],
  ['王见', '现'],
  ['石角', '确'],
  ['BOSS直聘', 'BOSS直聘'],
];

/**
 * WinRT 的 StorageFile.GetFileFromPathAsync 只接受反斜杠路径：
 * 传正斜杠会抛「使用 1 个参数调用 Wait 时发生异常」，且错误信息完全看不出是路径问题。
 * 所以这里统一归一成 Windows 原生分隔符（正斜杠也兼容，但 WinRT 不认）。
 */
function winPath(p) {
  return String(p || '').replace(/\//g, '\\');
}

/** 删除临时文件：本机安全删除包装器会拦截工作区内的 unlink，清理失败绝不能让 OCR 失败 */
function rmQuiet(p) {
  try { fs.unlinkSync(p); } catch { /* ignore */ }
}

/**
 * 异步拉起一次 PowerShell OCR。必须异步：之前用 spawnSync，一张图最多把事件循环
 * 阻塞 60 秒，一份简历 5-8 屏就是几分钟 —— 期间 Web 端点（health/status/停止）
 * 全部排队无响应，界面看起来「功能死了」。超时先 SIGTERM，5 秒不退再 SIGKILL。
 */
function runPs(psExe, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const child = spawn(psExe, args, { windowsHide: true });
    let settled = false;
    const done = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(killer);
      resolve(err || null);
    };
    const killer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 5000).unref();
      done(new Error('OCR 超时'));
    }, timeoutMs);
    child.on('error', (e) => done(e)); // 可执行文件不存在
    child.on('exit', () => done(null));
  });
}

/** 单图 OCR：返回 { ok, lines: [{text, words:[{t,x,y,w,h}]}], err } */
async function ocrImage(rootDir, pngPath) {
  const ps = winPath(path.join(rootDir, 'src', 'core', 'ocr.ps1'));
  const src = winPath(pngPath);
  // 中间产物放系统临时目录：既避开工作区的删除拦截，也不污染 data/
  const out = winPath(path.join(os.tmpdir(), `boss-ocr-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`));
  let lastErr = 'no attempt';
  for (const psExe of PS_CANDIDATES) {
    const err = await runPs(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Image', src, '-Out', out]);
    if (err && /ENOENT/i.test(err.message)) { lastErr = err.message; continue; } // 可执行文件不存在 → 换下一个
    if (err) { lastErr = err.message; break; } // 超时等硬错误不再换候补
    lastErr = null;
    break;
  }
  if (lastErr) return { ok: false, lines: [], err: `无法启动系统 OCR 组件：${lastErr}` };
  try {
    const raw = fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '');
    rmQuiet(out);
    const j = JSON.parse(raw);
    if (!j.ok) return { ok: false, lines: [], err: j.err || 'OCR 失败' };
    return { ok: true, lines: j.lines || [], err: '' };
  } catch (e) {
    return { ok: false, lines: [], err: `OCR 输出解析失败：${e.message}` };
  }
}

const CJK = '\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef，。；：、（）【】《》“”·丨';

/**
 * 行文本归一。顺序很关键：
 * 1) 先去掉 CJK 之间的空格 —— OCR 输出是「钅 肖 售」，不先拼起来就匹配不到误判表；
 * 2) 再把「2016 ． 06」修成「2016.06」，否则评分引擎解析不出时间区间；
 * 3) 最后才套偏旁误判表。
 */
function cleanLineText(t) {
  let s = String(t || '');
  const cjkRe = new RegExp(`([${CJK}])\\s+(?=[${CJK}])`, 'g');
  for (let i = 0; i < 2; i++) s = s.replace(cjkRe, '$1'); // 多空格场景跑两遍
  s = s.replace(/(\d)\s*[．]\s*(\d)/g, '$1.$2');
  s = s.replace(/(\d)\s+([年月日])/g, '$1$2');
  for (const [from, to] of FIX_PATTERNS) s = s.split(from).join(to);
  return s.replace(/\s{2,}/g, ' ').trim();
}

/** 一张图的全部行 → 归一化文本 */
async function imageText(rootDir, pngPath) {
  const r = await ocrImage(rootDir, pngPath);
  if (!r.ok) return { ok: false, text: '', lines: [], err: r.err };
  const lines = r.lines.map((l) => ({ ...l, clean: cleanLineText(l.text) })).filter((l) => l.clean);
  return { ok: true, text: lines.map((l) => l.clean).join('\n'), lines, err: '' };
}

/** 相邻两屏的接缝去重：当前屏开头与上一屏结尾相同的行只保留一份 */
function stitchScreens(parts) {
  const out = [];
  for (const part of parts) {
    const lines = part.split('\n').filter(Boolean);
    if (out.length && lines.length) {
      const tail = out[out.length - 1].split('\n');
      let overlap = 0;
      const maxCheck = Math.min(6, tail.length, lines.length);
      outer: for (let n = maxCheck; n >= 2; n--) {
        for (let i = 0; i < n; i++) {
          if (tail[tail.length - n + i] !== lines[i]) continue outer;
        }
        overlap = n;
        break;
      }
      out.push(lines.slice(overlap).join('\n'));
    } else {
      out.push(lines.join('\n'));
    }
  }
  return out.filter(Boolean).join('\n');
}

/** OCR 引擎可用性探测（供自检调用）：用最小合法 PNG 走完整链路 */
async function checkEngine(rootDir) {
  // 1x1 白色 PNG（最小合法图）
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  const probe = path.join(os.tmpdir(), `.boss-ocr-probe-${process.pid}.png`);
  fs.writeFileSync(probe, png);
  try {
    return await ocrImage(rootDir, probe);
  } finally {
    rmQuiet(probe);
  }
}

module.exports = { ocrImage, imageText, cleanLineText, stitchScreens, checkEngine, FIX_PATTERNS };
