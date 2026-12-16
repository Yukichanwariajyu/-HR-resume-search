'use strict';
// 本地 HTTP 服务：同时提供 API 与前端静态资源。
// 桌面窗口（Electron）与浏览器访问的是同一套界面，因此可以先在浏览器里调试。

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { URL } = require('node:url');
const { Pipeline } = require('./core/pipeline');
const { Store } = require('./core/store');
const { buildHtmlReport, buildReport, filterReal } = require('./core/report');
const cleanup = require('./cleanup');
const { LlmClient } = require('./core/llm');
/** 探测专用 Chrome 的 CDP 端口是否活着（1 秒超时） */
function probeCdp(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 1000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

const selectors = require('./core/selectors');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 4_000_000) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (!buf) return resolve({});
      try { resolve(JSON.parse(buf)); } catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function createServer(rootDir, { onEvent } = {}) {
  const store = new Store(rootDir);
  const sseClients = new Set();

  const ctxStartedAt = new Date().toISOString();
  const ctxVersion = require('../package.json').version || '0.0.0';
  let ctxFatalCount = 0;
  // 全局异常记录（watchdog / 监控据此判定是否需要重启）
  const crashLog = (kind, err) => {
    ctxFatalCount += 1;
    try {
      const logDir = path.join(rootDir, 'data', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        kind, name: err?.name, message: err?.message || String(err),
        stack: (err?.stack || '').slice(0, 800),
        pid: process.pid, uptimeSec: Math.round(process.uptime()),
      }) + '\n';
      fs.appendFileSync(path.join(logDir, 'crash.log'), line, 'utf8');
    } catch {}
  };
  process.on('uncaughtException', (e) => { crashLog('uncaughtException', e); console.error('[crash]', e); });
  process.on('unhandledRejection', (e) => { crashLog('unhandledRejection', e); console.error('[crash]', e); });

  const emit = (event, payload) => {
    const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try { res.write(data); } catch { sseClients.delete(res); }
    }
    if (onEvent) onEvent(event, payload);
  };

  const pipeline = new Pipeline({ rootDir, emit });
  const uiDir = path.join(__dirname, 'ui');

  // 启动时立即清理过期文件 + 启动每日清理定时器
  try { cleanup.startSchedule(rootDir); } catch (e) { console.warn('清理调度启动失败:', e.message); }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const p = url.pathname;

    if (p === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (p.startsWith('/api/')) {
      try {
        return await handleApi(req, res, p, url, { pipeline, store, emit, rootDir, startedAt: ctxStartedAt, getFatalCount: () => ctxFatalCount, version: ctxVersion });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message || String(e) });
      }
    }

    // 静态资源
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const file = path.join(uiDir, rel);
    if (!file.startsWith(uiDir)) { res.writeHead(403); return res.end('Forbidden'); }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });

  // 优雅退出：关 HTTP + 关 Chrome + 等 SSE 客户端断开
  const closeServer = () => new Promise((resolve) => {
    server.close(() => resolve());
    // 主动断开所有 SSE 长连接，让浏览器自动重连（→ 看门狗拉起后会回到可用状态）
    for (const r of sseClients) { try { r.end(); } catch {} }
    sseClients.clear();
    setTimeout(resolve, 1500); // 兜底超时
  });
  const shutdownBrowser = () => pipeline.browser.close ? pipeline.browser.close() : Promise.resolve();

  return { server, pipeline, store, emit, rootDir, closeServer, shutdownBrowser };
}

async function handleApi(req, res, p, url, ctx) {
  const { pipeline, store, rootDir, emit } = ctx;

  if (p === '/api/config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, config: store.getConfig() });
  }
  if (p === '/api/positions/suggest-keywords' && req.method === 'POST') {
    const body = await readBody(req);
    const jobName = String(body.jobName || '').trim().slice(0, 200);
    const jdText = String(body.jdText || '').trim().slice(0, 12000);
    const direction = String(body.direction || '').trim().slice(0, 300);
    const jobType = String(body.jobType || 'general').slice(0, 30);
    const existingKeywords = Array.isArray(body.existingKeywords)
      ? body.existingKeywords.filter((x) => typeof x === 'string').slice(0, 100).map((x) => x.slice(0, 100))
      : [];
    if (!jobName && !jdText && !direction) return sendJson(res, 400, { ok: false, error: '请先填写岗位名称、JD 或补充方向' });
    const llm = new LlmClient(() => store.getConfig());
    if (!llm.ready) return sendJson(res, 400, { ok: false, error: '请先在「配置」中启用并填写可用的 LLM 接口' });
    const result = await llm.suggestKeywords({ jobName, jobType, jdText, direction, existingKeywords });
    return sendJson(res, 200, { ok: true, ...result });
  }
  if (p === '/api/llm/ping' && req.method === 'POST') {
    const body = await readBody(req);
    const current = store.getConfig();
    const input = body.llm && typeof body.llm === 'object' ? body.llm : {};
    const llmConfig = {
      ...current.llm,
      enabled: input.enabled === undefined ? current.llm.enabled : !!input.enabled,
      baseUrl: String(input.baseUrl ?? current.llm.baseUrl ?? '').trim(),
      apiKey: String(input.apiKey ?? current.llm.apiKey ?? '').trim(),
      model: String(input.model ?? current.llm.model ?? '').trim(),
      timeoutMs: Math.max(1000, Math.min(180000, Number(input.timeoutMs) || current.llm.timeoutMs || 60000)),
    };
    const llm = new LlmClient(() => ({ ...current, llm: llmConfig }));
    try {
      const result = await llm.ping();
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message || String(e) });
    }
  }
  if (p === '/api/config' && req.method === 'POST') {
    const patch = await readBody(req);
    const config = store.saveConfig(patch);
    // 拟真参数改完立刻生效，不必重启
    pipeline.guard.cfg = { ...config.guard };
    pipeline.guard.attachHumanizer(pipeline.browser.hz);
    const hz = pipeline.browser.reloadHumanize();
    emit('guard', { ...pipeline.guard.snapshot(), humanize: pipeline.browser.hz.describe() });
    return sendJson(res, 200, { ok: true, config, humanize: hz });
  }

  // ---------------- 安全护栏 ----------------
  if (p === '/api/guard' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      ...pipeline.guard.snapshot(),
      humanize: pipeline.browser.hz.describe(),
    });
  }
  if (p === '/api/guard/stop' && req.method === 'POST') {
    const body = await readBody(req).catch(() => ({}));
    const info = pipeline.guard.emergencyStop(body.reason || '界面手动紧急停止');
    pipeline.stop('紧急停止');
    emit('guard', { ...pipeline.guard.snapshot(), humanize: pipeline.browser.hz.describe() });
    return sendJson(res, 200, { ok: true, ...info });
  }
  if (p === '/api/guard/resume' && req.method === 'POST') {
    const r = pipeline.guard.clearStop();
    emit('guard', { ...pipeline.guard.snapshot(), humanize: pipeline.browser.hz.describe() });
    return sendJson(res, 200, {
      ok: true, ...r,
      msg: r.cleared
        ? (r.fileRemoved ? '已解除紧急停止' : '已解除紧急停止（data/STOP 文件删除被拦截，已按指纹标记为失效）')
        : '解除指令已执行，但停止状态仍存在，请检查 data/STOP 文件',
    });
  }
  if (p === '/api/guard/clear-circuit' && req.method === 'POST') {
    pipeline.guard.clearCircuit();
    emit('guard', { ...pipeline.guard.snapshot(), humanize: pipeline.browser.hz.describe() });
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/guard/reset-quota' && req.method === 'POST') {
    const quota = pipeline.guard.resetQuota();
    emit('guard', { ...pipeline.guard.snapshot(), humanize: pipeline.browser.hz.describe() });
    return sendJson(res, 200, { ok: true, quota });
  }

  // ---------------- 拟真配色画像 ----------------
  if (p === '/api/humanize' && req.method === 'GET') {
    const { PROFILES } = require('./core/humanize');
    return sendJson(res, 200, {
      ok: true,
      profiles: Object.entries(PROFILES).map(([key, v]) => ({
        key, label: v.label, description: v.description, scale: v.scale, distractRate: v.distractRate,
      })),
      current: pipeline.browser.hz.describe(),
    });
  }
  if (p === '/api/humanize/preview' && req.method === 'GET') {
    // 给定画像，预览一组行为样本（用于界面上的「节奏预览」）
    const { Humanizer } = require('./core/humanize');
    const key = url.searchParams.get('profile') || 'standard';
    const h = new Humanizer({ profile: key, seed: 20261014 });
    h.setViewport(1440, 900);
    const move = h.planMoveTo({ x: 720, y: 430, w: 120, h: 32 });
    const typing = h.typingPlan('你好，请问近期方便安排一次线上面聊吗？大约 30 分钟。');
    const scroll = h.scrollPlan(1600);
    const thinks = Array.from({ length: 60 }).map(() => h.think('normal'));
    const sorted = [...thinks].sort((a, b) => a - b);
    return sendJson(res, 200, {
      ok: true,
      profile: key,
      mouse: { points: move.path.length, durationMs: move.path[move.path.length - 1].t, pressMs: h.pressDuration() },
      typing: { chars: typing.length, totalMs: typing.reduce((s, x) => s + x.delayMs, 0) },
      scroll: { ticks: scroll.length, totalMs: scroll.reduce((s, x) => s + x.delayMs, 0), distance: scroll.reduce((s, x) => s + x.deltaY, 0) },
      think: { p10: sorted[5], p50: sorted[29], p90: sorted[53], max: sorted[sorted.length - 1] },
    });
  }
  if (p === '/api/selectors' && req.method === 'GET') {
    const f = path.join(rootDir, 'data', 'selectors.json');
    const sel = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : require('./core/selectors').DEFAULTS;
    return sendJson(res, 200, { ok: true, selectors: sel });
  }
  if (p === '/api/selectors' && req.method === 'POST') {
    const body = await readBody(req);
    const f = path.join(rootDir, 'data', 'selectors.json');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(body.selectors || body, null, 2), 'utf8');
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/run/start' && req.method === 'POST') {
    if (pipeline.running) return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
    pipeline.run().catch(() => {});
    return sendJson(res, 200, { ok: true, started: true });
  }
  if (p === '/api/run/start-screening' && req.method === 'POST') {
    // 「岗位」Tab 触发的精准启动：只跑指定 jobId 的会话
    if (pipeline.running) return sendJson(res, 409, { ok: false, error: '已有任务在运行中' });
    const body = await readBody(req).catch(() => ({}));
    const ids = Array.isArray(body.positionIds) ? body.positionIds.filter((s) => typeof s === 'string' && s) : [];
    if (!ids.length) return sendJson(res, 400, { ok: false, error: 'positionIds 不能为空' });
    const known = new Set((store.getConfig().positions || []).map((p) => p.jobId));
    const valid = ids.filter((id) => known.has(id));
    if (!valid.length) return sendJson(res, 400, { ok: false, error: '所选岗位都不在配置表里' });
    pipeline.run({ positionIds: valid }).catch(() => {});
    return sendJson(res, 200, { ok: true, started: true, positionIds: valid, skipped: ids.length - valid.length });
  }
  if (p === '/api/run/stop' && req.method === 'POST') {
    pipeline.stop('用户手动停止');
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/api/run/status' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true,
      running: pipeline.running,
      stats: pipeline.stats,
      guard: pipeline.guard.run,
      circuit: pipeline.guard.circuitInfo,
      envelope: pipeline.guard.snapshot(),
      humanize: pipeline.browser.hz.describe(),
    });
  }

  // 看门狗 + 监控探针：轻量、零依赖、永不抛错
  if (p === '/api/health' && req.method === 'GET') {
    const mem = process.memoryUsage();
    let diskBytes = 0;
    try {
      const dirs = [store.runDir, store.reportDir];
      for (const d of dirs) {
        const files = fs.readdirSync(d).filter((f) => f.endsWith('.json') || f.endsWith('.md') || f.endsWith('.html'));
        for (const f of files) {
          try { diskBytes += fs.statSync(path.join(d, f)).size; } catch {}
        }
      }
    } catch {}
    // countChrome 走 tasklist，本机沙箱下常常取不到数（恒为 0），
    // 所以它不可信；CDP 端口是否活着才是「专用 Chrome 在不在」的判据。
    let chromeCount = 0;
    try { chromeCount = require('./core/browser').countChrome(); } catch {}
    const cdpPort = store.getConfig().profile?.cdpPort || 9222;
    const cdpReady = await probeCdp(cdpPort);
    return sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      startedAt: ctx.startedAt,
      memoryMB: { rss: Math.round(mem.rss / 1048576), heapUsed: Math.round(mem.heapUsed / 1048576) },
      diskReportMB: +(diskBytes / 1048576).toFixed(1),
      chromeProcesses: chromeCount,
      cdpReady,
      cdpPort,
      running: pipeline.running,
      fatalErrors: ctx.getFatalCount ? ctx.getFatalCount() : 0,
      version: ctx.version,
    });
  }
  if (p === '/api/diagnose' && req.method === 'POST') {
    const r = await pipeline.diagnose();
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (p === '/api/open-chrome' && req.method === 'POST') {
    try {
      const r = await pipeline.browser.launchChrome();
      // 启动/复用浏览器后统一归位到消息列表页，方便用户先手动选岗位与「未读」过滤。
      // 已经在列表页时不会重复导航，不会冲掉用户刚做的筛选。
      let nav = null;
      try {
        pipeline.browser.setSelectors(selectors.load(store.root));
        nav = await pipeline.browser.ensureChatPage();
      } catch (e) { nav = { error: e.message }; }
      return sendJson(res, 200, { ok: true, ...r, nav });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  // 手动归位：把浏览器拉回消息列表页。force=1 会强制重载（会重置页面上的岗位筛选）
  if (p === '/api/nav-chat' && req.method === 'POST') {
    try {
      const force = String(url.searchParams.get('force') || '') === '1';
      pipeline.browser.setSelectors(selectors.load(store.root));
      const nav = await pipeline.browser.ensureChatPage({ force });
      return sendJson(res, 200, { ok: true, ...nav });
    } catch (e) { return sendJson(res, 200, { ok: false, error: e.message }); }
  }
  if (p === '/api/dashboard' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...buildDashboard(store) });
  }

  // ---------------- 岗位汇总（用于「岗位」Tab 的卡片渲染）----------------
  if (p === '/api/positions/summary' && req.method === 'GET') {
    const summary = buildPositionsSummary(store);
    return sendJson(res, 200, { ok: true, ...summary });
  }
  if (p === '/api/reports' && req.method === 'GET') {
    const mdFiles = fs.readdirSync(store.reportDir).filter((f) => f.endsWith('.md')).sort().reverse();
    const htmlFiles = fs.readdirSync(store.reportDir).filter((f) => f.endsWith('.html')).sort().reverse();
    // 汇总成按日期的清单（同一日期可同时有 .md 与 .html）
    const dates = new Set([...mdFiles.map((f) => f.replace(/\.md$/, '')), ...htmlFiles.map((f) => f.replace(/\.html$/, ''))]);
    const reports = [...dates].sort().reverse().map((d) => ({
      date: d,
      hasMd: mdFiles.includes(d + '.md'),
      hasHtml: htmlFiles.includes(d + '.html'),
    }));
    return sendJson(res, 200, { ok: true, reports });
  }
  if (p === '/api/report' && req.method === 'GET') {
    const name = url.searchParams.get('name') || '';
    const file = path.join(store.reportDir, path.basename(name));
    if (!fs.existsSync(file)) return sendJson(res, 404, { ok: false, error: '报告不存在' });
    let markdown = fs.readFileSync(file, 'utf8');
    // 旧报告没有「优先推进名单」段落 → 现场按台账重建并回写，保证 A/B 名单可见
    if (markdown && !markdown.includes('## 优先推进名单')) {
      const run = findRunByDate(store, path.basename(name).replace(/\.md$/, ''));
      if (run) {
        try {
          markdown = buildReport(run, pipeline.guard.run, { ledgerRecords: store.getLedger().records || [] });
          fs.writeFileSync(file, markdown, 'utf8');
        } catch (_) { /* 重建失败就退回原文 */ }
      }
    }
    return sendJson(res, 200, { ok: true, name: path.basename(name), markdown });
  }
  if (p === '/api/report-html' && req.method === 'GET') {
    const date = url.searchParams.get('date') || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { ok: false, error: 'date 格式 YYYY-MM-DD' });
    const file = path.join(store.reportDir, date + '.html');
    if (!fs.existsSync(file)) return sendJson(res, 404, { ok: false, error: '该日期尚无 HTML 报告' });
    let html = fs.readFileSync(file, 'utf8');
    // 兜底：若落盘文件被误写成 JSON（如 {"ok":true,"html":"..."}），自动解包并回写修复
    if (html.trimStart().startsWith('{')) {
      try {
        const j = JSON.parse(html);
        if (j && typeof j.html === 'string' && j.html.includes('<')) {
          html = j.html;
          fs.writeFileSync(file, html, 'utf8');
        }
      } catch (_) { /* 不是 JSON，按原文返回 */ }
    }
    // 旧报告没有「优先推进名单」区块 → 现场按台账重建并回写，保证 A/B 名单可见
    if (html && !html.includes('优先推进名单')) {
      const run = findRunByDate(store, date);
      if (run) {
        try {
          html = buildHtmlReport(run, pipeline.guard.run, {
            thresholds: store.getConfig().grading?.thresholds || { A: 90, B: 72, C: 55 },
            ledgerRecords: store.getLedger().records || [],
          });
          fs.writeFileSync(file, html, 'utf8');
        } catch (_) { /* 重建失败就退回原文 */ }
      }
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(html);
  }
  if (p === '/api/report-html-data' && req.method === 'GET') {
    // 现场根据日志生成 HTML（不落盘），给界面"打开即看"用。
    const date = url.searchParams.get('date') || '';
    const run = findRunByDate(store, date);
    if (!run) return sendJson(res, 404, { ok: false, error: '该日期无运行记录' });
    const cfg = store.getConfig();
    const html = buildHtmlReport(run, pipeline.guard.run, {
      thresholds: cfg.grading?.thresholds || { A: 90, B: 72, C: 55 },
      ledgerRecords: (store.getLedger().records || []),
    });
    return sendJson(res, 200, { ok: true, date, html, runId: run.runId });
  }
  return sendJson(res, 404, { ok: false, error: '未知接口 ' + p });
}

/** A / B 级优先推进名单（看板用）：本轮 shortlist + 台账兜底，按分数降序去重 */
function buildShortlist(runs, store) {
  const fromRuns = runs.flatMap((r) => (r.shortlist || []).map((x) => ({ ...x, source: x.source || 'run' })));
  let fromLedger = [];
  try {
    fromLedger = (store.getLedger().records || [])
      .filter((r) => r && r.status === 'success' && (r.grade === 'A' || r.grade === 'B') && !r.vetoed)
      .map((r) => ({
        name: r.name, position: r.position, grade: r.grade, score: r.score, action: r.action,
        autoActed: !!r.autoActed, kwRate: r.kwRate ?? null, kwBonus: r.kwBonus ?? 0,
        highlights: r.highlights || [], at: r.updatedAt || r.createdAt || 0, source: 'ledger',
      }));
  } catch (_) { /* 台账读不了就只用本轮数据 */ }

  const byKey = new Map();
  for (const x of [...fromRuns, ...fromLedger]) {
    if (!x.name) continue;
    const k = `${x.name}|${x.position || ''}`;
    const prev = byKey.get(k);
    if (!prev || (x.source === 'run' && prev.source !== 'run')) byKey.set(k, x);
  }
  return [...byKey.values()].sort((a, b) => (b.score || 0) - (a.score || 0));
}

/** 按日期定位一次运行记录（已过滤 demo 示例数据） */
function findRunByDate(store, date) {
  const files = store.listRunLogs();
  const allRuns = [];
  for (const f of files) allRuns.push(...(store.readRunLog(f) || []));
  const realRuns = filterReal(allRuns);
  return realRuns.find((r) => r.date === date)
    || realRuns.find((r) => (r.startedAt && new Date(r.startedAt).toISOString().slice(0, 10) === date))
    || null;
}

/** 看板数据：把运行日志聚合成图表可直接消费的形状。
 * 看板聚合**包含** demo:true 示例数据（让初次打开有内容看）；
 * 但报告生成 / 报告查询路径会过滤 demo（避免示例污染真实报告）。
 */
function buildDashboard(store) {
  const files = store.listRunLogs();
  const runs = [];
  for (const f of files) runs.push(...(store.readRunLog(f) || []));
  const hasDemo = runs.some((r) => r.demo);
  runs.sort((a, b) => a.startedAt - b.startedAt);

  const sum = (k) => runs.reduce((s, r) => s + (r[k] || 0), 0);
  const grades = { A: 0, B: 0, C: 0, D: 0 };
  for (const r of runs) for (const g of Object.keys(grades)) grades[g] += r.grade_distribution?.[g] || 0;

  const byDay = {};
  for (const r of runs) {
    const d = r.date || '未知';
    if (!byDay[d]) byDay[d] = { processed: 0, success: 0, failed: 0, request_resume: 0, rejected: 0 };
    byDay[d].processed += r.total_processed || 0;
    byDay[d].success += r.success || 0;
    byDay[d].failed += r.failed || 0;
    byDay[d].request_resume += r.count_request_resume || 0;
    byDay[d].rejected += r.count_rejected || 0;
  }

  const failStages = {};
  for (const r of runs) for (const f of r.failures || []) failStages[f.stage] = (failStages[f.stage] || 0) + 1;

  return {
    demo: hasDemo,
    totals: {
      runs: runs.length,
      processed: sum('total_processed'),
      success: sum('success'),
      failed: sum('failed'),
      skipped: sum('skipped_chat'),
      requestResume: sum('count_request_resume'),
      received: sum('count_received'),
      rejected: sum('count_rejected'),
      avgDurationSec: runs.length ? Math.round(runs.reduce((s, r) => s + (r.duration_seconds || 0), 0) / runs.length) : 0,
    },
    grades,
    daily: Object.entries(byDay).map(([date, v]) => ({ date, ...v })).slice(-14),
    failStages,
    recentRuns: runs.slice(-12).reverse().map((r) => ({
      runId: r.runId, date: r.date, processed: r.total_processed, success: r.success, failed: r.failed,
      duration: r.duration_seconds, fatal: r.fatal || null,
    })),
    // A/B 级优先推进名单：本轮 shortlist 为主，台账兜底补齐（台账只有真实记录，不受 demo 影响）
    shortlist: buildShortlist(runs, store),
    manualC: runs.flatMap((r) => r.manual_c_list || []).slice(-50),
    crossPosition: runs.flatMap((r) => r.cross_position_list || []).slice(-50),
    failures: runs.flatMap((r) => r.failures || []).slice(-50),
  };
}

module.exports = { createServer, buildDashboard, buildPositionsSummary };

/**
 * 岗位汇总：每个 jobId 的最近 7 天 C 待人工数 / 跨岗位推荐数 / 失败数 /
 * 最近一次运行时间 / 累计运行的「精准筛选次数」+ 「被过滤掉的会话数」。
 * 来源：所有 run log 的明细数组（manual_c_list / cross_position_list / failures）。
 * 注意：run log 的明细数组里只有「jobName」字段，没有「jobId」；
 *       这里用模糊匹配反向连回 config.positions[].jobId。
 */
function buildPositionsSummary(store) {
  const config = store.getConfig();
  const positions = config.positions || [];

  // jobName -> jobId 的映射（与 pipeline.resolvePosition 的归一化口径一致）
  const norm = (s) => String(s || '').replace(/\s|\||｜/g, '').toLowerCase();
  const findJobId = (jobName) => {
    if (!jobName) return null;
    const target = norm(jobName);
    let hit = positions.find((p) => norm(p.jobName) === target);
    if (!hit) hit = positions.find((p) => target.includes(norm(p.jobName)) || norm(p.jobName).includes(target));
    return hit ? hit.jobId : null;
  };

  const byJobId = new Map();
  const ensure = (jobId) => {
    if (!byJobId.has(jobId)) byJobId.set(jobId, {
      jobId,
      manualC: 0, crossOut: 0, crossIn: 0, fail: 0,
      lastRunAt: 0, runCount: 0, filteredOut: 0,
    });
    return byJobId.get(jobId);
  };

  const files = store.listRunLogs();
  const runs = [];
  for (const f of files) runs.push(...(store.readRunLog(f) || []));
  const cutoff = Date.now() - 7 * 86400000;

  for (const r of runs) {
    if (r.demo) continue;  // 汇总不混入示例数据
    const runAt = r.startedAt || 0;
    const recent = runAt >= cutoff;
    const filter = Array.isArray(r.position_filter) && r.position_filter.length ? new Set(r.position_filter) : null;

    // 仅近 7 天的明细才计入「手动 / 跨岗位 / 失败」计数；runAt / filteredOut 任何时候都更新
    if (recent) {
      for (const x of (r.manual_c_list || [])) {
        const id = findJobId(x.position); if (!id) continue;
        ensure(id).manualC += 1;
      }
      for (const x of (r.cross_position_list || [])) {
        const fromId = findJobId(x.from); const toId = findJobId(x.to);
        if (fromId) ensure(fromId).crossOut += 1;
        if (toId) ensure(toId).crossIn += 1;
      }
      for (const x of (r.failures || [])) {
        const id = findJobId(x.position); if (!id) continue;
        ensure(id).fail += 1;
      }
    }

    // 「最近一次运行时间 / 累计运行次数 / 被过滤掉的会话数」
    // ——精准筛选时只对白名单岗位记账；全量跑时不写具体岗位（避免误把全量结果归到所有岗位）
    if (filter) {
      for (const id of r.position_filter) {
        const o = ensure(id);
        o.lastRunAt = Math.max(o.lastRunAt, runAt);
        o.runCount += 1;
        o.filteredOut += r.filtered_out || 0;
      }
    }
  }

  return { positions: [...byJobId.values()], generatedAt: Date.now() };
}
