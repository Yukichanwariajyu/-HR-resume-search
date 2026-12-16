'use strict';
/**
 * 安全护栏（Safety Envelope）
 * ---------------------------------------------------------------
 * 分两类约束，注意它们的性质不同：
 *
 *  A. 运行预算 —— 单轮请求数、页面数、总时长。防止程序跑飞把一次运行拖成灾难。
 *  B. 行为节流 —— 每日/每小时外发上限、工作时段、两次外发之间的最小硬间隔、
 *     连续失败熔断、紧急停止。这是「安全范围」的实体：把单位时间内的行为密度
 *     压到正常人类使用者量级，并确保异常时能立刻停下。
 *
 * 所有计数持久化在 data/guard-state.json，进程重启不丢。
 * 紧急停止同时支持内存标志与磁盘标志文件 data/STOP（外部也能一键叫停）。
 *
 * 原提示词把这些写成给 LLM 的自然语言约束，模型一旦"忘记"就失效；
 * 这里全部是代码强约束，调用方无法绕过。
 */

const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function todayKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${dd}`;
}

function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = Number(m[1]); const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

class Guard {
  constructor(config, dataDir) {
    this.cfg = { ...(config.guard || {}) };
    this._humanizer = null;
    this.dataDir = dataDir;
    this.stateFile = path.join(dataDir, 'guard-state.json');
    this.stopFile = path.join(dataDir, 'STOP');
    this.state = this._load();
    this.run = null;
  }

  /** 注入拟真引擎：pace()/betweenTasks() 的时长改由它生成 */
  attachHumanizer(hz) { this._humanizer = hz; }

  _load() {
    const base = {
      circuitOpenUntil: null, circuitReason: '', circuitCode: null,
      stop: false, stopReason: '', stopFileStamp: '', stopClearedAt: 0,
      days: {},               // { '2026-10-14': { outbound: n, hours: { '9': n }, runs: n } }
      lastOutboundAt: 0,
      consecutiveFailures: 0,
    };
    try { return { ...base, ...JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) }; }
    catch { return base; }
  }

  _persist() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
    } catch { /* 状态写失败不应中断主流程 */ }
  }

  _day(key = todayKey()) {
    if (!this.state.days[key]) this.state.days[key] = { outbound: 0, hours: {}, runs: 0 };
    const d = this.state.days[key];
    if (!d.hours) d.hours = {};
    return d;
  }

  /** 清理 N 天前的计数，避免状态文件无限增长 */
  _pruneDays(keepDays = 30) {
    const cutoff = new Date(Date.now() - keepDays * 86400000);
    let changed = false;
    for (const k of Object.keys(this.state.days)) {
      const t = new Date(`${k}T00:00:00`);
      if (!Number.isNaN(t.getTime()) && t < cutoff) { delete this.state.days[k]; changed = true; }
    }
    if (changed) this._persist();
  }

  // ---------------- 运行生命周期 ----------------

  startRun(runId) {
    this._pruneDays();
    this._day().runs += 1;
    this._persist();
    this.run = {
      runId,
      startedAt: Date.now(),
      requests: 0,
      pagesOpened: 0,
      outbound: 0,
      lastActionAt: 0,
      aborted: false,
      abortReason: '',
    };
    return this.run;
  }

  abort(reason) {
    if (this.run) { this.run.aborted = true; this.run.abortReason = reason; }
  }

  get aborted() { return !!this.run?.aborted; }

  // ---------------- 熔断 ----------------

  get circuitOpen() {
    const until = this.state.circuitOpenUntil;
    if (!until) return false;
    if (Date.now() >= until) {
      this.state.circuitOpenUntil = null;
      this._persist();
      return false;
    }
    return true;
  }

  get circuitInfo() {
    if (!this.circuitOpen) return null;
    const ms = this.state.circuitOpenUntil - Date.now();
    return { code: this.state.circuitCode, reason: this.state.circuitReason, remainingMs: ms };
  }

  tripCircuit(code, reason) {
    const hours = this.cfg.circuitBreakerHours ?? 12;
    this.state.circuitOpenUntil = Date.now() + hours * 3600 * 1000;
    this.state.circuitCode = code ?? null;
    this.state.circuitReason = reason || `命中风控码 ${code}`;
    this._persist();
    this.abort(`风控熔断：${this.state.circuitReason}`);
    return this.state;
  }

  clearCircuit() {
    this.state.circuitOpenUntil = null;
    this.state.circuitCode = null;
    this.state.circuitReason = '';
    this._persist();
    return this.state;
  }

  // ---------------- 紧急停止 ----------------

  /** STOP 文件的指纹（修改时间 + 大小）：用来判断"这是不是已经被解除过的那个文件" */
  _stopFileStamp() {
    try {
      if (!fs.existsSync(this.stopFile)) return '';
      const st = fs.statSync(this.stopFile);
      return `${st.mtimeMs}:${st.size}`;
    } catch { return ''; }
  }

  get stopped() {
    if (this.state.stop) return true;
    const stamp = this._stopFileStamp();
    if (!stamp) return false;
    // 删除 STOP 文件有时会被系统的安全删除机制拦下（本机遇到过）。
    // 只要这个文件是被 clearStop 处理过的那一个，就认定为已解除，不再生效。
    if (this.state.stopFileStamp && this.state.stopFileStamp === stamp) return false;
    return true;
  }

  get stopInfo() {
    if (!this.stopped) return null;
    let reason = this.state.stopReason;
    if (!reason) {
      try {
        reason = (fs.readFileSync(this.stopFile, 'utf8') || '').trim().replace(/^\S+Z\s*/, '');
      } catch { /* ignore */ }
    }
    return { reason: reason || '已触发紧急停止' };
  }

  emergencyStop(reason = '手动紧急停止') {
    this.state.stop = true;
    this.state.stopReason = reason;
    try { fs.writeFileSync(this.stopFile, `${new Date().toISOString()} ${reason}\n`, 'utf8'); } catch { /* ignore */ }
    this.state.stopFileStamp = '';        // 新写入的文件视为一次新的停止
    this._persist();
    this.abort(reason);
    return this.stopInfo;
  }

  clearStop() {
    const stamp = this._stopFileStamp();  // 先记指纹再删：删不掉也认这个已被解除
    this.state.stop = false;
    this.state.stopReason = '';
    this.state.stopFileStamp = stamp;
    this.state.stopClearedAt = Date.now();
    // 停止通常发生在人工介入排查之后，连败计数一并清零，避免解除后下一轮一失败就中断
    this.state.consecutiveFailures = 0;
    let fileRemoved = true;
    try { if (fs.existsSync(this.stopFile)) fs.unlinkSync(this.stopFile); } catch { fileRemoved = false; }
    fileRemoved = !fs.existsSync(this.stopFile);
    this._persist();
    return { cleared: !this.stopped, fileRemoved };
  }

  /** 运行前总闸：任何一条不满足都不允许开始 */
  assertRunnable(now = new Date()) {
    if (this.stopped) throw new Error(`紧急停止生效中：${this.stopInfo.reason}。请在「安全护栏」里点「解除停止」后再运行。`);
    if (this.circuitOpen) {
      const i = this.circuitInfo;
      throw new Error(`风控熔断中，剩余冷却 ${(i.remainingMs / 3600000).toFixed(1)} 小时（原因：${i.reason}）`);
    }
    const w = this.checkWindow(now);
    if (!w.ok) throw new Error(w.reason);
    const q = this.quota(now);
    if (q.dailyRemaining <= 0) throw new Error(`今日外发额度已用尽（${q.dailyUsed}/${q.dailyCap}）。明天再跑，或到「安全护栏」上调每日上限。`);
    return true;
  }

  /** 工作时段 + 星期限制 */
  checkWindow(now = new Date()) {
    const win = this.cfg.workingHours;
    if (win && win.enabled) {
      const days = Array.isArray(win.days) && win.days.length ? win.days : [1, 2, 3, 4, 5, 6, 7];
      const dow = now.getDay() === 0 ? 7 : now.getDay();
      if (!days.includes(dow)) {
        return { ok: false, reason: `今天是周${'一二三四五六日'[dow - 1]}，不在允许运行的工作日范围内` };
      }
      const start = parseHHMM(win.start || '09:00');
      const end = parseHHMM(win.end || '19:00');
      if (start == null || end == null) return { ok: true, reason: '' };
      const nowMin = now.getHours() * 60 + now.getMinutes();
      if (nowMin < start || nowMin > end) {
        return { ok: false, reason: `当前 ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')} 不在允许运行时段 ${win.start}~${win.end} 内` };
      }
    }
    return { ok: true, reason: '' };
  }

  /** 额度视图（界面与运行前校验共用） */
  quota(now = new Date()) {
    const key = todayKey(now);
    const d = this._day(key);
    const hour = String(now.getHours());
    return {
      date: key,
      dailyUsed: d.outbound || 0,
      dailyCap: this.cfg.maxOutboundPerDay ?? 60,
      dailyRemaining: Math.max(0, (this.cfg.maxOutboundPerDay ?? 60) - (d.outbound || 0)),
      hourlyUsed: d.hours[hour] || 0,
      hourlyCap: this.cfg.maxOutboundPerHour ?? 12,
      hourlyRemaining: Math.max(0, (this.cfg.maxOutboundPerHour ?? 12) - (d.hours[hour] || 0)),
      runsToday: d.runs || 0,
    };
  }

  // ---------------- 外发节流（求简历 / 不合适 / 发消息都算） ----------------

  /**
   * 每次「对外发送」前必须先调用。返回本次需要额外等待的毫秒数。
   * 注意这是硬约束，不是建议：超限直接抛错。
   */
  async acquireOutbound(kind = '') {
    const now = new Date();
    if (this.stopped) throw new Error(`紧急停止生效中，拒绝外发动作：${this.stopInfo.reason}`);
    const w = this.checkWindow(now);
    if (!w.ok) throw new Error(w.reason);

    const q = this.quota(now);
    if (q.dailyRemaining <= 0) throw new Error(`今日外发额度已用尽（${q.dailyUsed}/${q.dailyCap}），已阻止本次「${kind || '外发'}」`);
    if (q.hourlyRemaining <= 0) throw new Error(`本小时外发额度已用尽（${q.hourlyUsed}/${q.hourlyCap}），已阻止本次「${kind || '外发'}」`);

    // 两次外发之间的最小硬间隔
    const minGap = this.cfg.minGapBetweenOutboundMs ?? 20000;
    const since = Date.now() - (this.state.lastOutboundAt || 0);
    let waitMs = 0;
    if (this.state.lastOutboundAt && since < minGap) waitMs = minGap - since;

    if (waitMs > 0) await sleep(waitMs);
    return waitMs;
  }

  /** 外发成功后记账 */
  recordOutbound(kind = '') {
    const key = todayKey();
    const hour = String(new Date().getHours());
    const d = this._day(key);
    d.outbound = (d.outbound || 0) + 1;
    d.hours[hour] = (d.hours[hour] || 0) + 1;
    this.state.lastOutboundAt = Date.now();
    if (this.run) this.run.outbound = (this.run.outbound || 0) + 1;
    this._persist();
    return this.quota();
  }

  // ---------------- 连续失败熔断 ----------------

  noteSuccess() {
    if (this.state.consecutiveFailures) { this.state.consecutiveFailures = 0; this._persist(); }
  }

  /** 连续失败达到阈值 → 直接中断本轮（通常意味着选择器失效或页面改版） */
  noteFailure(reason = '') {
    this.state.consecutiveFailures = (this.state.consecutiveFailures || 0) + 1;
    this._persist();
    const limit = this.cfg.maxConsecutiveFailures ?? 3;
    if (this.state.consecutiveFailures >= limit) {
      const msg = `连续失败 ${this.state.consecutiveFailures} 次，已自动中断本轮（最后原因：${reason || '未知'}）`;
      this.abort(msg);
      return { tripped: true, msg };
    }
    return { tripped: false, count: this.state.consecutiveFailures };
  }

  get consecutiveFailures() { return this.state.consecutiveFailures || 0; }

  /** 手动清零当日计数（调试/试跑用） */
  resetQuota() {
    const key = todayKey();
    this.state.days[key] = { outbound: 0, hours: {}, runs: 0 };
    this.state.lastOutboundAt = 0;
    this.state.consecutiveFailures = 0;
    this._persist();
    return this.quota();
  }

  // ---------------- 运行预算 ----------------

  countRequest(label = '') {
    if (!this.run) return;
    const max = this.cfg.maxRequestsPerRun ?? 500;
    this.run.requests += 1;
    if (this.run.requests > max) {
      this.abort(`请求预算耗尽（${max} 次）`);
      throw new Error(`已超出单次运行请求预算（${max} 次），运行终止。最后请求：${label}`);
    }
  }

  countPage(label = '') {
    if (!this.run) return;
    const max = this.cfg.maxPagesPerRun ?? 20;
    this.run.pagesOpened += 1;
    if (this.run.pagesOpened > max) {
      this.abort(`页面上限耗尽（${max} 页）`);
      throw new Error(`已超出单次运行页面上限（${max} 页），运行终止。最后页面：${label}`);
    }
  }

  /** 动作间隔：有拟真引擎时用真人分布，否则回落均匀随机 */
  async pace(actionLabel = '') {
    if (!this.run) return 0;
    let ms;
    if (this._humanizer) ms = this._humanizer.think('short');
    else {
      const [min, max] = this.cfg.actionIntervalMs || [1200, 3000];
      ms = min + Math.random() * Math.max(0, max - min);
    }
    await sleep(ms);
    this.run.lastActionAt = Date.now();
    if (actionLabel) this.run.lastActionLabel = actionLabel;
    return ms;
  }

  /** 任务之间的长停顿：优先用拟真「走神」模型 */
  async betweenTasks() {
    let ms = 0;
    if (this._humanizer) {
      ms = this._humanizer.distraction();
      if (!ms) ms = this._humanizer.think('long');
    } else {
      const [min, max] = this.cfg.sleepBetweenTasksMs || [45000, 120000];
      ms = min + Math.random() * Math.max(0, max - min);
    }
    await sleep(ms);
    return ms;
  }

  checkRuntime() {
    if (!this.run) return;
    const limit = (this.cfg.maxRuntimeMinutes ?? 90) * 60 * 1000;
    if (Date.now() - this.run.startedAt > limit) {
      this.abort('整体执行超时');
      throw new Error(`整体执行已超过 ${this.cfg.maxRuntimeMinutes} 分钟，停止遍历（已处理结果均已落盘，可直接再跑一次续做）`);
    }
  }

  async withRetry(fn, { label = '', retries, delayMs } = {}) {
    const n = retries ?? this.cfg.maxRetries ?? 3;
    const d = delayMs ?? this.cfg.retryDelayMs ?? 5000;
    let lastErr;
    for (let i = 1; i <= n; i++) {
      try { return await fn(i); }
      catch (e) {
        lastErr = e;
        if (i < n) await sleep(d);
      }
    }
    throw new Error(`${label || '操作'} 重试 ${n} 次仍失败：${lastErr?.message || lastErr}`);
  }

  /** 给界面用的完整状态快照 */
  snapshot() {
    const q = this.quota();
    const w = this.checkWindow();
    return {
      stopped: this.stopped,
      stopReason: this.state.stopReason || '',
      circuit: this.circuitInfo,
      consecutiveFailures: this.consecutiveFailures,
      quota: q,
      window: { ...(this.cfg.workingHours || {}), ok: w.ok, reason: w.reason },
      run: this.run ? { ...this.run } : null,
    };
  }
}

module.exports = { Guard, sleep, todayKey };
