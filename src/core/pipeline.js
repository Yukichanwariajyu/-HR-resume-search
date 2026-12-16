'use strict';
// 主流水线编排。全部确定性逻辑都在这里，模型只被调用两次（判阶段、评分）。
//
// 三条设计原则：
//  1) 代码编排，LLM 只在「判对话阶段」「简历评分」两处介入——把确定性动作交给
//     模型会导致不可复现、无法 debug。
//  2) 所有对外动作（求简历 / 不合适 / 发消息）都必须先过 guard 的行为节流门，
//     并在发送后回读会话做确认，避免「以为发出去了其实没有」的静默丢单。
//  3) 交互节奏由 humanize 引擎生成，不是固定区间随机。

const { Store } = require('./store');
const { Guard } = require('./guard');
const rubric = require('./resume-rubric');
const { LlmClient } = require('./llm');
const { Browser } = require('./browser');
const { ResumeService } = require('./resume');
const { buildReport, pushReport } = require('./report');
const selectors = require('./selectors');
const ocr = require('./ocr');

const fs = require('node:fs');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 求简历话术的兜底文案：配置里被清空时也要先说一句再点按钮，
// 否则「求简历」按钮是灰的，点下去不会有任何反应。
const DEFAULT_REQUEST_RESUME = '您好，方便发一份简历吗？';

class Pipeline {
  constructor({ rootDir, emit }) {
    this.rootDir = rootDir;
    this.emit = emit || (() => {});
    this.store = new Store(rootDir);
    this.guard = new Guard(this.store.getConfig(), this.store.dataDir);
    this.llm = new LlmClient(() => this.store.getConfig());
    this.browser = new Browser({ store: this.store, emit: this.emit });
    this.guard.attachHumanizer(this.browser.hz);
    this.resume = new ResumeService({
      browser: this.browser, store: this.store, guard: this.guard, emit: this.emit,
    });
    this.running = false;
    this.abortRequested = false;
    this.stats = null;
  }

  log(level, msg, extra = {}) {
    this.emit('log', { ts: Date.now(), level, msg, ...extra });
  }

  /** 每次状态变化都推一份护栏快照给界面 */
  pushGuard() {
    this.emit('guard', { ...this.guard.snapshot(), humanize: this.browser.hz.describe() });
  }

  stop(reason = '用户手动停止') {
    this.abortRequested = true;
    this.guard.abort(reason);
    this.log('warn', reason);
    this.pushGuard();
  }

  /**
   * 单次运行最多处理多少个未读会话。0 = 不限。
   * 读的是 guard.cfg（配置保存时服务端会刷新它），所以运行中调整也能即时生效。
   */
  conversationCap() {
    const v = Math.floor(Number(this.guard.cfg?.maxConversationsPerRun) || 0);
    return v > 0 ? v : 0;
  }

  /** 发完求简历话术后、点「求简历」按钮前的等待毫秒数（默认 500ms，可在配置页调） */
  requestResumeDelay(config) {
    const v = Math.floor(Number(config?.grading?.requestResumeDelayMs));
    // 注意不能写成 `v || 500`：那样把「配置成 0（发完立即点）」当成没配置，回落到 0.5 秒
    return Number.isFinite(v) && v >= 0 ? v : 500;
  }

  newStats(runId) {
    return {
      runId,
      date: new Date().toISOString().slice(0, 10),
      startedAt: Date.now(),
      finishedAt: null,
      total_processed: 0,
      success: 0,
      failed: 0,
      skipped_chat: 0,
      // 之前成功处理过、本轮不点开直接跳过的条数
      skipped_idempotent: 0,
      // 清单里出现「未配置岗位」而被跳过的条数（不算失败）
      skipped_unknown_position: 0,
      // 聊天记录里已有我方消息、判定为「非全新未读」而跳过的条数（不算失败）
      skipped_not_new: 0,
      remaining: 0,
      // 本轮处理条数上限（0 = 不限）与「是否因到量而收尾」
      conversation_cap: 0,
      cap_reached: false,
      count_request_resume: 0,
      count_received: 0,
      count_rejected: 0,
      // 求简历前先发出的文字话术条数（与按钮点击分开计）
      count_request_resume_msg: 0,
      grade_distribution: { A: 0, B: 0, C: 0, D: 0 },
      manual_c_list: [],
      cross_position_list: [],
      // A / B 级候选人名单（报告的「优先推进」主视图，HR 最想先看的就是这部分）
      shortlist: [],
      failures: [],
      durations: [],
      humanProfile: this.browser.hz.profileKey,
      humanSeed: this.browser.hz.seed,
    };
  }

  // ---------------- 配置校验 ----------------

  validate(config) {
    const problems = [];
    // 评分与阶段判断已本地化，不再依赖 LLM，这里不再检查 LLM 配置
    if (!config.positions?.length) problems.push('岗位列表为空，无法做简历评分与横向对比');
    const noJd = (config.positions || []).filter(
      (p) => !p.jdText && !config.sharedJd?.[p.group]
    );
    if (noJd.length) problems.push(`${noJd.length} 个岗位既没有专属 JD 也没有共享 JD：${noJd.map((p) => p.jobName).join('、')}`);
    // 「参与对比的岗位 < 2」不再阻断运行：现在的流程是用户在 Boss 页面手动选岗位、
    // 每次只处理清单里的那一个岗位，单岗位运行是常态。跨岗位对比没有对比对象时
    // ResumeService 会自行跳过并告警，不需要在这里拦死。
    return problems;
  }

  /** 不阻断运行的提示项 */
  validateWarnings(config) {
    const notes = [];
    const inComp = (config.positions || []).filter((p) => p.inComparison);
    if (inComp.length < 2) {
      notes.push(`参与跨岗位对比的只有 ${inComp.length} 个岗位，第二轮横向对比不会有结果（单岗位跑批时属正常）`);
    }
    return notes;
  }

  resolvePosition(jobLabel, config) {
    if (!jobLabel) return null;
    const norm = (s) => String(s || '').replace(/\s|\||｜/g, '').toLowerCase();
    const target = norm(jobLabel);
    let hit = (config.positions || []).find((p) => norm(p.jobName) === target);
    if (!hit) hit = (config.positions || []).find((p) => target.includes(norm(p.jobName)) || norm(p.jobName).includes(target));
    return hit || null;
  }

  // ---------------- 主流程 ----------------

  async run(opts = {}) {
    if (this.running) throw new Error('已有任务在运行中');
    // 每次运行前重新读取配置：配置页改完参数（含拟真画像、护栏额度）即时生效
    this.browser.reloadHumanize();
    this.guard.cfg = { ...this.store.getConfig().guard };
    this.guard.attachHumanizer(this.browser.hz);

    this.running = true;
    this.abortRequested = false;

    const config = this.store.getConfig();
    const runId = `${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`;
    this.stats = this.newStats(runId);
    // 「精准启动筛选」白名单；空数组 / 未传 = 全量跑
    const positionIds = Array.isArray(opts.positionIds) ? opts.positionIds.filter(Boolean) : [];
    this.stats.position_filter = positionIds;
    this.stats.filtered_out = 0;
    this.guard.startRun(runId);

    try {
      // ---- Step 0 ----
      this.emit('phase', { phase: 'init', label: 'Step 0 · 初始化' });
      this.pushGuard();

      // 硬闸门优先于配置校验：如果账号已被停止/熔断、或不在允许时段，
      // 先报这个——此时去改配置是解决不了问题的。
      this.guard.assertRunnable();
      const q0 = this.guard.quota();
      this.log('info', `护栏检查通过｜今日外发 ${q0.dailyUsed}/${q0.dailyCap}，本小时 ${q0.hourlyUsed}/${q0.hourlyCap}`);

      const problems = this.validate(config);
      if (problems.length) {
        this.log('error', '配置校验未通过：\n · ' + problems.join('\n · '));
        throw new Error('配置不完整，已终止。请到「配置」页补齐后重试。');
      }

      this.browser.setSelectors(selectors.load(this.rootDir));
      await this.browser.launchChrome();
      const page = await this.browser.attach();
      this.log('info', `已连接页面：${page.title} — ${page.url}`);

      // 不在消息列表页才导航过去；已经在列表页时原样保留，
      // 免得冲掉用户手动选好的岗位筛选与「未读」过滤。
      const nav = await this.browser.ensureChatPage();
      if (nav.navigated) {
        this.log('info', `已归位到消息列表页（读到 ${nav.conversations ?? 0} 个会话条目）`);
      } else if (nav.skippedByConfig) {
        this.log('warn', `当前不在消息列表页（${nav.url || '未知'}），且已关闭自动导航；本次遍历可能读不到会话`);
      } else {
        this.log('info', '已在消息列表页，保留页面上的岗位筛选与未读过滤');
      }

      const hzDesc = this.browser.hz.describe();
      this.log('info', `拟真画像：${hzDesc.label}（种子 ${hzDesc.seed}，走神概率 ${(hzDesc.distractRate * 100).toFixed(1)}%）`);

      const login = await this.browser.checkLogin();
      if (!login.loggedIn) {
        throw new Error('登录态失效。请在专用 profile 的 Chrome 窗口里手动登录 Boss直聘 后重试。');
      }
      this.log('info', '登录态正常');

      this.log('info', `已加载 ${config.positions.length} 个岗位配置，${Object.keys(config.sharedJd || {}).length} 组共享 JD`);
      for (const note of this.validateWarnings(config)) this.log('warn', note);
      const pruned = this.store.pruneJdCache();
      if (pruned) this.log('info', `清理过期 JD 缓存 ${pruned} 条`);

      // 上一轮若中途被停止，简历面板可能还开着，会挡住会话列表的点击 → 开跑前先收掉
      this.log('info', '检查上一轮遗留的在线简历面板…');
      try {
        const shut = await this.browser.closeOnlineResume();
        this.log('info', `遗留面板处理完成（shut=${shut}）`);
        if (shut) this.log('info', '已关闭上一轮遗留的在线简历面板');
      } catch (e) { this.log('warn', `遗留面板处理异常：${e.message}`); }

      // ---- Step 1 ----
      this.emit('phase', { phase: 'scan', label: 'Step 1 · 遍历未读会话' });
      const dryRun = !!config.grading.dryRun;
      if (dryRun) this.log('warn', '当前为试运行（dry-run）：只判断与记录，不会真正点击「求简历」「不合适」，也不会发送消息');
      const cap0 = this.conversationCap();
      this.stats.conversation_cap = cap0;
      if (cap0 > 0) this.log('info', `本次最多处理 ${cap0} 条未读会话，到量即收尾出报告`);

      let guardLoop = 0;
      let unknownStreak = 0;
      // 本轮因「岗位不对」被跳过的会话，避免重复取到同一条导致死循环
      const skipKeys = new Set();
      while (guardLoop++ < 200) {
        if (this.abortRequested) break;
        this.guard.checkRuntime();
        await this.browser.ensureAttached();

        // 渲染进程卡死守卫：卡住时所有 CDP 指令都会超时，程序表现为「不动了」却没有任何报错。
        // 每轮先花 5 秒验活，卡死则导航解卡；恢复不了就停轮，避免整轮空耗。
        if (!(await this.browser.probeRenderer(5000))) {
          const ok = await this.browser.recoverRenderer(config.profile.chatUrl).catch(() => false);
          if (!ok) {
            this.stats.fatal = '页面渲染进程无响应且无法恢复，已停轮；请手动刷新 Boss 页面后重新运行';
            this.log('error', this.stats.fatal);
            break;
          }
        }

        const convs = await this.browser.listConversations();
        // 用户流程：在 Boss 页面手动选岗位、点「未读」筛选，程序只处理当前清单。
        // 正常情况按未读徽标过滤；若徽标判定 0 命中但清单非空（徽标选择器被改版影响），
        // 回退为「清单全量处理」——已处理过的会话由幂等台账挡住，不会重复做动作。
        let unreadAll = (convs || []).filter((c) => c.unread);
        if (!unreadAll.length && (convs || []).length) {
          unreadAll = convs.slice();
          this.log('warn', `未读徽标判定 0 条命中（共 ${convs.length} 条清单），按当前清单全量处理；请确认已在 Boss 页面筛好岗位与未读`);
        }
        this.stats.remaining = unreadAll.length;
        const cap = this.conversationCap();
        this.stats.conversation_cap = cap;
        this.emit('stats', this.stats);

        const unread = unreadAll.filter((c) => !skipKeys.has(`${c.name || ''}|${c.preview || ''}`));
        if (!unread.length) {
          if (unreadAll.length) {
            this.log('info', `剩下的 ${unreadAll.length} 条未读都不属于本次要处理的岗位，未点开、保持未读`);
          } else {
            this.log('info', '没有未读会话了');
          }
          break;
        }

        // 到量收尾：剩下的未读留给下一次运行，不做任何点击（不会误标已读）
        if (cap > 0 && this.stats.total_processed >= cap) {
          this.stats.cap_reached = true;
          this.log('info', `已达本次处理上限 ${cap} 条，本轮收尾（剩余未读 ${unread.length} 条，下次运行继续）`);
          break;
        }

        const item = unread[0];
        // 记账必须在这条被处理**之前**：否则「判定为跳过」的会话不会被记账，
        // 下一轮 unread[0] 又是它，同一条被反复点开 —— 页面上就表现为「不停刷新」。
        skipKeys.add(`${item.name || ''}|${item.preview || ''}`);
        this.log('info', `处理会话：${item.name || '(未识别姓名)'}｜岗位：${item.job || '(未识别)'}`);
        const t0 = Date.now();

        // 岗位前置过滤：在点开会话之前判定。命中就整条跳过，
        // 不点开 → 不会被误标成已读（这点是必须的：误标等于把候选人的消息"吃掉"）。
        const pre = this.preFilterConversation(item, config, positionIds);
        if (pre.skip) {
          skipKeys.add(`${item.name || ''}|${item.preview || ''}`);
          this.log('warn', pre.msg);
          this.stats[pre.field] = (this.stats[pre.field] || 0) + 1;
          this.stats.total_processed += 1;
          // 注意：这里**不停轮**。清单里混入非目标岗位时中途刹车，会把排在其后的
          // 目标岗位会话一起丢掉；正确做法是把整份清单走完，最后再统一提示。
          if (pre.field === 'skipped_unknown_position') {
            unknownStreak += 1;
            if (unknownStreak === 3) {
              this.log('warn', `已连续 ${unknownStreak} 条会话的岗位不在配置表里，建议核对 Boss 页面的岗位筛选与「岗位」页设置（继续向后走完清单）`);
            }
          } else {
            unknownStreak = 0;
          }
          this.emit('stats', this.stats);
          continue;
        }
        unknownStreak = 0;

        try {
          const handled = await this.handleOne(item, config, { dryRun, positionIds });
          if (handled !== 'skipped_idempotent') this.guard.noteSuccess();
          this.stats.success += 1;
          // 连续多条都是「未配置岗位」→ 多半是 Boss 页面的岗位筛选 和 39001 里勾选的岗位对不上，
          // 再往下只会把一屏未读全部点成已读却什么都没做，直接停轮提示用户。
          if (handled === 'skipped_unknown_position') {
            unknownStreak += 1;
            if (unknownStreak >= 3) {
              this.log('error', `连续 ${unknownStreak} 条会话的岗位都不在岗位配置表里，已停轮。请确认 Boss 页面上筛选的岗位与「岗位」页勾选的岗位一致`);
              this.stats.fatal = `连续 ${unknownStreak} 条会话岗位未配置，疑似 Boss 页面岗位筛选与本工具设置不一致`;
              this.abortRequested = true;
            }
          } else {
            unknownStreak = 0;
          }
        } catch (e) {
          const reason = e.message || String(e);
          this.log('error', `会话处理失败：${reason}`);
          this.stats.failed += 1;
          this.stats.failures.push({
            name: item.name || '(未识别)', position: item.job || '(未识别)',
            stage: e.stage || 'unknown', reason,
          });
          this.store.upsertRecord({
            conversationKey: item.name || String(item.index), messageKey: item.preview || '',
            status: 'failed', reason, retryCount: 1, position: item.job, name: item.name,
          });
          // 连续失败熔断：多半意味着页面改版/选择器失效，继续跑只会重复踩坑
          const nf = this.guard.noteFailure(reason);
          if (nf.tripped) {
            this.log('error', nf.msg);
            this.abortRequested = true;
          }
        }

        this.stats.total_processed += 1;
        this.stats.durations.push({ name: item.name, ms: Date.now() - t0 });
        this.emit('stats', this.stats);
        this.pushGuard();

        // 单条之间的拟真停顿
        await this.guard.pace('消息间隔');
      }

      // 整份清单走完后统一体检：一条都没处理成，且大量被岗位过滤掉 → 多半是设置不一致
      const skippedByPos = (this.stats.skipped_unknown_position || 0) + (this.stats.filtered_out || 0);
      if (skippedByPos >= 3) {
        const acted = this.stats.count_request_resume + this.stats.count_received + this.stats.count_rejected
          + this.stats.skipped_chat;
        if (acted === 0) {
          this.log('error', `本轮 ${skippedByPos} 条会话都被岗位过滤掉了（未配置 ${this.stats.skipped_unknown_position || 0} 条、非目标岗位 ${this.stats.filtered_out || 0} 条）。请确认 Boss 页面筛选的岗位 与「岗位」页勾选的岗位一致`);
        }
      }

      if (!this.abortRequested) await this.guard.betweenTasks();

      // ---- Step 2 ----
      this.emit('phase', { phase: 'cache', label: 'Step 2 · 更新 JD 缓存' });
      const pruned2 = this.store.pruneJdCache();
      this.log('info', `JD 缓存整理完成（新增 ${this.cacheWrites || 0} 条，清理 ${pruned2} 条）`);

      // ---- Step 3 ----
      this.emit('phase', { phase: 'log', label: 'Step 3 · 写入运行日志' });
      this.stats.finishedAt = Date.now();
      this.stats.duration_seconds = Math.round((this.stats.finishedAt - this.stats.startedAt) / 1000);
      const logFile = this.store.appendRunLog(this.stats);
      this.log('info', `运行日志已写入 ${logFile}`);
      this.store.pruneRunLogs(30);

      // ---- Step 4 ----
      this.emit('phase', { phase: 'report', label: 'Step 4 · 生成并推送报告' });
      const envelope = {
        ...this.guard.run,
        maxRequestsPerRun: config.guard.maxRequestsPerRun,
        maxPagesPerRun: config.guard.maxPagesPerRun,
        quota: this.guard.quota(),
        humanize: this.browser.hz.describe(),
        stopRequested: this.guard.run?.abortReason || '',
      };
      // 台账兜底：让 A/B 名单在报告里永远有内容（早期运行日志没有 shortlist 字段）
      const ledgerRecords = this.store.getLedger().records || [];
      const markdown = buildReport(this.stats, envelope, { ledgerRecords });
      const reportFile = this.store.saveReport(this.stats.date, markdown);
      // 同时落盘扁平可视化 HTML 报告（界面/新窗口可直开；自包含无 CDN）
      try {
        const { buildHtmlReport } = require('./report');
        const html = buildHtmlReport(this.stats, envelope, {
          thresholds: config.grading?.thresholds || { A: 90, B: 72, C: 55 },
          ledgerRecords,
        });
        const htmlFile = this.store.saveReport(this.stats.date, html, 'html');
        this.log('info', `可视化报告已保存 ${htmlFile}`);
      } catch (e) {
        this.log('warn', '可视化报告生成失败：' + e.message);
      }
      this.log('info', `报告已保存 ${reportFile}`);
      const push = await pushReport(config.notify, markdown, this.log);
      if (push.ok) this.log('info', '报告已推送');
      else if (config.notify.webhookUrl) this.log('warn', `报告推送失败（${push.reason}），已回落本地：${reportFile}`);

      this.emit('report', { markdown, stats: this.stats, reportFile });
      return { ok: true, stats: this.stats, reportFile, markdown };
    } catch (e) {
      this.log('error', e.message || String(e));
      if (this.stats) {
        this.stats.finishedAt = Date.now();
        this.stats.duration_seconds = Math.round((this.stats.finishedAt - this.stats.startedAt) / 1000);
        this.stats.fatal = e.message || String(e);
        this.store.appendRunLog(this.stats);
      }
      return { ok: false, error: e.message || String(e), stats: this.stats };
    } finally {
      this.running = false;
      this.pushGuard();
      this.emit('finished', { ok: !this.stats?.fatal, stats: this.stats });
    }
  }

  /**
   * 岗位前置过滤（在点开会话之前）。
   * 现在的流程是：用户在 Boss 页面手动选好岗位 + 点「未读」，本工具只处理这个清单。
   * 所以凡是不属于目标岗位的会话，一律不点开——点开就会把未读变成已读，等于吃掉候选人的消息。
   * @returns {{skip: boolean, field?: string, msg?: string}}
   */
  preFilterConversation(item, config, positionIds = []) {
    const jobLabel = item.job || '(未识别)';
    const position = this.resolvePosition(item.job, config);
    if (!position) {
      return {
        skip: true,
        field: 'skipped_unknown_position',
        msg: `跳过「${item.name || '未识别'}」：岗位「${jobLabel}」不在岗位配置表里，未点开（保持未读）。请到「岗位」页补上该岗位`,
      };
    }
    if (positionIds.length && !positionIds.includes(position.jobId)) {
      const targets = positionIds
        .map((id) => config.positions.find((p) => p.jobId === id)?.jobName || id)
        .join('、');
      return {
        skip: true,
        field: 'filtered_out',
        msg: `跳过「${item.name || '未识别'}」：岗位「${jobLabel}」不在本次目标岗位（${targets}）内，未点开（保持未读）`,
      };
    }
    return { skip: false };
  }

  /**
   * 打开在线简历 → canvas 逐屏截图 → OCR → 关闭面板，返回简历全文。
   * 背景：Boss 在线简历正文是 WASM 解密后画进 canvas 的（DOM 无文本、接口给的是密文），
   * 所以正文唯一来源是截图 OCR；Windows 内置 OCR（zh 语言包）零依赖可跑。
   */
  async readResumeByOcr(item, genderSelector = '') {
    // CDP 会被页面重载/反调试偶发踢断。断线时重连后重试一次，
    // 否则一条简历直接判失败，白丢一个候选人。
    let rect;
    try {
      rect = await this.browser.openOnlineResume();
    } catch (e) {
      if (!/CDP 连接已断开|CDP 未连接/.test(String(e.message || ''))) throw e;
      this.log('warn', `CDP 连接断开，重连后重试打开在线简历（${e.message}）`);
      await this.browser.ensureAttached();
      rect = await this.browser.openOnlineResume();
    }

    // 简历真实总高写在 iframe 的 height 上，是 iframe 加载完才由 JS 回填的。
    // 回填之前 scrollHeight == clientHeight，滚动循环会立刻判定「到底」→ 只截一页。
    // 所以开跑前先等 iframe 撑开（最多 5 秒），撑开了才相信 scrollH。
    let geo = rect;
    if (geo && !geo.ifrReady) {
      const until = Date.now() + 5000;
      let readyTimes = 0;
      while (Date.now() < until) {
        await sleep(250);
        const g2 = await this.browser.resumePanelGeometry();
        if (!g2) { readyTimes = 0; continue; }
        geo = g2;
        if (g2.ifrReady) { readyTimes += 1; if (readyTimes >= 2) break; } else readyTimes = 0;
      }
      this.log('info', `简历高度等待结束：ifrReady=${!!geo.ifrReady} ifrH=${geo.ifrH} scrollH=${geo.scrollH} clientH=${geo.clientH}`);
    }

    const dir = path.join(this.rootDir, 'data', 'resume_shots', this.stats.runId);
    fs.mkdirSync(dir, { recursive: true });
    const safeName = String(item.name || 'geek').replace(/[\\/:*?"<>|\s]+/g, '');
    const base = `${Date.now()}-${safeName}`;

    const shotAndOcr = async (tag) => {
      const buf = await this.browser.shotResumeClip(rect, 2);
      const png = path.join(dir, `${base}_${tag}.png`);
      fs.writeFileSync(png, buf);
      const r = await ocr.imageText(this.rootDir, png);
      r.png = png;
      return r;
    };

    // 第一屏：canvas 里的自我简介常折叠，OCR 找到「查看全部」就真实点击展开
    let first = await shotAndOcr('0');
    if (!first.ok) throw new Error(`第 1 屏 OCR 失败：${first.err}`);

    // 性别角标在首屏头像上，是图形符号 OCR 读不到；趁面板打开只读补抓一次，
    // 供全文评分时的性别硬门槛使用（未走预筛时也拿得到）。绝不点击、不改会话状态。
    try {
      // 优先用最终生效的那套硬门槛（岗位级优先、全局覆盖时取全局），再回退全局配置
      const sel = genderSelector || this.store.getConfig().hardFilter?.genderSelector || '';
      const badge = await this.browser.readGenderBadge(sel);
      if (badge) this.lastGenderBadge = badge;
    } catch (e) {
      this.log('warn', `全文读取时性别角标抓取失败（按未读到放行）：${e.message}`);
    }
    const findExpand = (shot) => {
      for (const l of shot.lines || []) {
        for (const w of l.words || []) {
          if (/查看全部/.test(String(w.t || ''))) {
            // 截图是 scale=2 的，换算回页面坐标要除 2
            return { x: rect.x + (w.x + w.w / 2) / 2, y: rect.y + (w.y + w.h / 2) / 2 };
          }
        }
      }
      return null;
    };
    let expand = findExpand(first);
    if (expand) {
      this.log('info', '简介处于折叠状态（查看全部），点击展开');
      await this.browser.clickPagePoint(expand.x, expand.y);
      await sleep(1200);
      const g = await this.browser.resumePanelGeometry();
      if (g) { rect.scrollH = g.scrollH; geo = g; }
      first = await shotAndOcr('0'); // 展开后重截第一屏
      if (!first.ok) throw new Error(`展开后第 1 屏 OCR 失败：${first.err}`);
    }
    const parts = [first.text];

    // 逐屏滚动采集：0.92 步长保证接缝行不丢；scrollH 可能因展开变化，实时重读
    const step = Math.max(320, Math.round((geo.clientH || rect.clientH) * 0.92));
    let top = step;
    let lastTop = 0;
    for (let idx = 1; idx < 12; idx++) {
      const cur = await this.browser.resumePanelGeometry();
      if (!cur) { this.log('warn', `简历滚动终止（第 ${idx + 1} 屏）：容器几何读不到（面板 DOM 可能未匹配）`); break; }
      const maxTop = cur.scrollH - cur.clientH;
      if (maxTop <= 4) { this.log('info', `简历只有一屏（scrollH=${cur.scrollH} clientH=${cur.clientH}），无需滚动`); break; }
      // 关键：目标位置必须 clamp 到 maxTop。
      // 以前是「top > maxTop 就退出」，于是只要剩余可滚高度不足一个步长，
      // 最后一屏整屏被跳过——实测吴泽佳 scrollH=1238/clientH=709，maxTop=529 < step=652，
      // 结果只截了第一屏，尾部 43% 的简历内容（含工作经历）永远采不到。
      const target = Math.min(top, maxTop);
      await this.browser.scrollResumePanel(target);
      const after = await this.browser.resumePanelGeometry();
      const r = await shotAndOcr(String(idx));
      if (!r.ok) throw new Error(`第 ${idx + 1} 屏 OCR 失败：${r.err}`);
      parts.push(r.text);
      if (!after) { this.log('warn', `简历滚动终止（第 ${idx + 1} 屏）：滚动后读不到几何`); break; }
      if (after.scrollTop >= maxTop - 4) { this.log('info', `简历滚动到底：scrollTop=${after.scrollTop}/${maxTop}`); break; }
      if (after.scrollTop <= lastTop + 4) { this.log('warn', `简历滚动未生效（scrollTop 停在 ${after.scrollTop}），提前结束采集`); break; }
      lastTop = after.scrollTop;
      top += step;
    }
    if (parts.length >= 12) this.log('warn', '简历采集达到 12 屏上限，超长简历可能被截断，请人工复核');
    this.log('info', `简历采集完成：共 ${parts.length} 屏`);

    const closed = await this.browser.closeOnlineResume();
    if (!closed) this.log('warn', '简历面板未能确认关闭，可能影响下一条会话的点击，建议人工看一眼');

    const text = ocr.stitchScreens(parts);
    this.stats.ocr_screens = parts.length;
    if (!text || text.length < 60) {
      throw new Error(`OCR 简历内容过短（${text.length} 字），面板可能渲染异常`);
    }
    return text;
  }

  /**
   * 硬筛选快速预筛：只截首屏 + 末两屏，判学历/年限/院校标签/性别，不合格直接返回，
   * 合格则关面板走完整读取。硬筛选关闭或预筛信息不足时不拦截（放行到完整流程）。
   * 跳槽频率不参与快筛：工作经历时间段散落在中间屏，只开跳槽时直接走完整读取。
   * 返回 { filtered:boolean, reason, detail }；filtered=true 时调用方直接走 reject。
   */
  async precheckHardFilter(item, hardFilter) {
    if (!hardFilter || !hardFilter.enabled) return { filtered: false, reason: '' };
    const noDegrees = !(hardFilter.degrees || []).length;
    const noYears = !(hardFilter.yearRanges || []).length;
    const noSchools = !(hardFilter.schools || []).length;
    const noGender = !hardFilter.gender || hardFilter.gender === 'any';
    // jobHop 故意不参与触发条件；性别角标是图形，只能趁面板打开时用 DOM 读
    if (noDegrees && noYears && noSchools && noGender) return { filtered: false, reason: '' };

    let rect;
    try {
      rect = await this.browser.openOnlineResume();
    } catch (e) {
      this.log('warn', `硬筛选预筛打开简历失败，放行到完整流程：${e.message}`);
      return { filtered: false, reason: '', error: e.message };
    }

    // 等 iframe 撑开（同完整读取），否则滚动高度不准
    let geo = rect;
    if (geo && !geo.ifrReady) {
      const until = Date.now() + 5000;
      let readyTimes = 0;
      while (Date.now() < until) {
        await sleep(250);
        const g2 = await this.browser.resumePanelGeometry();
        if (!g2) { readyTimes = 0; continue; }
        geo = g2;
        if (g2.ifrReady) { readyTimes += 1; if (readyTimes >= 2) break; } else readyTimes = 0;
      }
    }

    // 性别角标是图形图标（OCR 读不到），趁面板打开只读抓一次 DOM 值。
    // 抓不到就留空，判定层一律放行，绝不因读不到而淘汰。
    try {
      this.lastGenderBadge = await this.browser.readGenderBadge(hardFilter.genderSelector || '');
      if (this.lastGenderBadge) this.log('info', `预筛读到性别角标：${this.lastGenderBadge}`);
    } catch (e) {
      this.lastGenderBadge = '';
      this.log('warn', `性别角标只读抓取失败（按未读到放行）：${e.message}`);
    }

    const dir = path.join(this.rootDir, 'data', 'resume_shots', this.stats.runId);
    fs.mkdirSync(dir, { recursive: true });
    const safeName = String(item.name || 'geek').replace(/[\\/:*?"<>|\s]+/g, '');
    const base = `${Date.now()}-${safeName}-pre`;
    const snap = async (tag) => {
      const buf = await this.browser.shotResumeClip(rect, 2);
      const png = path.join(dir, `${base}_${tag}.png`);
      fs.writeFileSync(png, buf);
      const r = await ocr.imageText(this.rootDir, png);
      return r.ok ? r.text : '';
    };

    try {
      const texts = [];
      // 首屏：年限摘要在这里
      texts.push(await snap('first'));

      const cur = await this.browser.resumePanelGeometry();
      const maxTop = cur ? cur.scrollH - cur.clientH : 0;
      // 学历和院校标签都在末尾的教育经历段，两者任一开启都要读末两屏
      if (maxTop > 4 && (!noDegrees || !noSchools)) {
        // 末屏：直接滚到底
        await this.browser.scrollResumePanel(maxTop);
        texts.push(await snap('last'));
        // 倒数第二屏：末屏没读到教育经历时补一屏
        const lastText = texts[texts.length - 1];
        if (!/教育经历|教育背景|教育情况|学历/.test(lastText)) {
          await this.browser.scrollResumePanel(Math.max(0, maxTop - Math.round((cur.clientH || 700) * 0.9)));
          texts.push(await snap('prevlast'));
        }
      }

      const partial = texts.join('\n');
      // 预筛显式跳过跳槽判定：首屏+末两屏读不到完整工作经历，判了会误杀。
      const out = rubric.checkHardFilter(partial, hardFilter, {
        skipJobHop: true, genderBadge: this.lastGenderBadge || '',
      });
      if (out.filtered) {
        this.log('warn', `硬筛选预筛淘汰「${item.name}」：${out.reason}（仅读 ${texts.length} 屏，未读完整简历）`);
        this.stats.hard_filter_early_reject = (this.stats.hard_filter_early_reject || 0) + 1;
        return { filtered: true, reason: out.reason, detail: out.detail, screens: texts.length };
      }
      this.log('info', `硬筛选预筛通过「${item.name}」（读 ${texts.length} 屏）：${[
        noDegrees ? '' : `学历${out.degreeOk ? '达标' : '信息不足放行'}`,
        noYears ? '' : `年限${out.yearsOk ? '达标' : '信息不足放行'}`,
        noSchools ? '' : `院校${out.schoolOk ? '达标' : '信息不足放行'}`,
        noGender ? '' : `性别${out.genderOk ? '达标' : '信息不足放行'}`,
      ].filter(Boolean).join(' ') || '无快筛项'}`);
      return { filtered: false, reason: '', detail: out.detail, screens: texts.length };
    } catch (e) {
      this.log('warn', `硬筛选预筛异常，放行到完整流程：${e.message}`);
      return { filtered: false, reason: '', error: e.message };
    } finally {
      const closed = await this.browser.closeOnlineResume().catch(() => false);
      if (!closed) this.log('warn', '预筛后简历面板未能确认关闭，建议人工看一眼');
    }
  }

  // ---------------- 单条会话处理 ----------------

  async handleOne(item, config, { dryRun, positionIds = [] }) {
    const conversationKey = `${item.name || item.index}`;
    const messageKey = item.preview || '';

    // 幂等必须放在点击之前：先点再判幂等，等于每轮都把同一个会话点开一次，
    // 页面上表现为「反复点开/不停刷新」，而且会白白把未读点成已读。
    if (messageKey && this.store.isProcessed(conversationKey, messageKey)) {
      this.log('info', `跳过已处理会话：${item.name || '未识别'}（未点开，保持原状态）`);
      this.stats.skipped_idempotent = (this.stats.skipped_idempotent || 0) + 1;
      return 'skipped_idempotent';
    }

    // 注意：这里不再「先用选择器点第一条、再按索引点目标」——那等于每次都会先误点一个
    // 无关会话（把别人的未读点掉）。直接按索引点目标会话。
    const clicked = await this.browser.clickConversation(item.index);
    if (!clicked) { const e = new Error('点击会话失败'); e.stage = 'click_conversation'; throw e; }

    const risk = await this.browser.detectRisk();
    if (risk.risk) {
      this.guard.tripCircuit(null, `页面出现风控提示「${risk.keyword}」`);
      const e = new Error(`检测到风控提示「${risk.keyword}」，已熔断`);
      e.stage = 'risk_control';
      throw e;
    }

    const messages = await this.browser.readMessages();
    if (!messages?.length) { const e = new Error('读取不到聊天消息'); e.stage = 'read_messages'; throw e; }

    const transcript = messages.map((m) => `${m.fromSelf ? '我方' : '候选人'}：${m.text}`).join('\n');
    const hasAttachmentResume = messages.some((m) => m.hasResumeCard);
    const lastSpeaker = messages[messages.length - 1]?.fromSelf ? '我方' : '候选人';

    // 「看聊天记录」的自然停顿：与内容长度相关（上限 9 秒，避免拖垮整轮）
    await sleep(this.browser.dwellOnContent(transcript, { baseMs: 700, perCharMs: 9, capMs: 9000 }));

    // ---- 阶段判定（本地规则，原为 LLM 调用点 1）----
    const stage = rubric.classifyStage({ transcript, hasAttachmentResume, lastSpeaker });
    this.log('info', `阶段判定：${stage.stage}（置信度 ${stage.confidence.toFixed(2)}）${stage.reason ? '｜' + stage.reason : ''}`);

    // 「已进入沟通阶段」不等于不用看简历。HR 的实际流程是：点开一个未读候选人，
    // 就要看在线简历来筛选。所以这里只在用户显式关掉「沟通中也看简历」时才整条跳过。
    const chatty = stage.stage === 'chat';
    if (chatty && config.grading?.readResumeOnChat === false) {
      this.stats.skipped_chat += 1;
      this.store.upsertRecord({ conversationKey, messageKey, status: 'success', action: 'skip_chat', name: item.name, position: item.job });
      return 'skipped_chat';
    }
    if (chatty) {
      this.log('info', '该会话的聊天内容被判定为「沟通中」，但仍按流程读取在线简历并执行动作（只要没有我方消息就是全新未读）');
    }
    if (stage.stage === 'unclear') {
      const e = new Error(`阶段判断不确定：${stage.reason}`);
      e.stage = 'classify_stage';
      throw e;
    }

    const position = this.resolvePosition(item.job, config);
    if (!position) {
      // 岗位不在配置表：按「清单外的岗位不处理」跳过，而不是算失败。
      // 算失败的话，连续 3 条就会触发熔断，把整轮已经排好的会话全部丢掉——
      // Boss 页面换岗位筛选后很容易连着几条都不匹配，那样会误伤整轮。
      this.stats.skipped_unknown_position = (this.stats.skipped_unknown_position || 0) + 1;
      this.log('warn', `跳过未配置岗位：会话「${item.name || '未识别'}」的岗位是「${item.job || '未识别'}」，不在岗位配置表里，请在「岗位」页补上`);
      this.store.upsertRecord({ conversationKey, messageKey, status: 'skipped', reason: 'unconfigured_position', name: item.name, position: item.job });
      return 'skipped_unknown_position';
    }

    // 精准启动筛选：会话岗位不在白名单里 → 直接跳过（不计入成功 / 失败 / 失败明细）
    if (positionIds.length && !positionIds.includes(position.jobId)) {
      this.stats.filtered_out = (this.stats.filtered_out || 0) + 1;
      return 'skipped_position_filter';
    }

    if (stage.stage === 'received') {
      // 对方已发附件简历 → 发感谢话术（不分析简历）
      this.stats.count_received += 1;
      const script = config.scripts.received_resume;
      if (dryRun) {
        this.log('info', `[试运行] 将发送感谢话术：「${script}」（未实际发送）`);
      } else if (config.grading.autoSendThankYou) {
        await this.sendOutbound(script, { kind: '感谢话术', stage: 'send_thankyou' });
      }
      this.store.upsertRecord({ conversationKey, messageKey, status: 'success', action: 'thank_you', name: item.name, position: item.job });
      return 'thank_you';
    }

    // ---- 点「在线简历」之前：先确认这条是「全新未读」----
    // 规则：聊天记录里只要出现过我方发出的消息，就说明这条已经沟通过，
    // 不再看简历、也不再自动动作——否则会对同一个人重复发求简历话术、或重复点「不合适」。
    // Boss 聊天窗口默认只渲染最近若干条，必须先把历史滚出来才判得准。
    await this.browser.scrollChatThroughHistory();
    const historyMessages = await this.browser.readMessages();
    const dedup = new Set();
    const allMessages = [...(messages || []), ...(historyMessages || [])].filter((m) => {
      const k = (m.fromSelf ? 'S' : 'C') + (m.text || '');
      if (dedup.has(k)) return false;
      dedup.add(k);
      return true;
    });
    const selfSent = allMessages.filter((m) => m.fromSelf);
    if (selfSent.length) {
      this.stats.skipped_not_new = (this.stats.skipped_not_new || 0) + 1;
      this.log('info', `跳过非全新未读：${item.name || '未识别'}（聊天记录中已有 ${selfSent.length} 条我方消息，未点开在线简历、未执行任何动作）`);
      // 状态必须写 success：isProcessed 只认 status==='success'，
      // 写 skipped 的话下一轮还会把这条重新点开一次（白白把未读点成已读）。
      this.store.upsertRecord({
        conversationKey, messageKey, status: 'success', reason: 'not_new_unread',
        action: 'skip_not_new', name: item.name, position: item.job,
      });
      return 'skipped_not_new';
    }

    // ---- 硬筛选快速预筛 ----
    // 全局或本岗位开启硬门槛时，先只截首屏 + 末两屏判学历/年限；不合格直接点「不合适」，
    // 不读完整简历、不跑七维评分。信息不足一律放行到完整流程，避免 OCR 漏字误杀。
    const hardFilter = rubric.resolveHardFilter(config.hardFilter, position.hardFilter);
    if (hardFilter.enabled && !dryRun) {
      const pre = await this.precheckHardFilter(item, hardFilter);
      if (pre.filtered) {
        if (config.grading.autoReject) {
          await this.guard.pace('不合适');
          await this.clickOutbound('chat.btnReject', { kind: '不合适', stage: 'hard_filter_reject', label: '不合适按钮' });
        }
        this.store.upsertRecord({
          conversationKey, messageKey, status: 'success', name: item.name, position: item.job,
          action: 'reject', autoActed: !!config.grading.autoReject, stage: stage.stage,
          grade: 'D', score: 0, vetoed: true, vetoReason: pre.reason,
          hardFilter: true, hardFilterDetail: pre.detail || null,
        });
        this.stats.count_rejected += 1;
        return 'hard_filter_reject';
      }
    }

    // ---- 初次沟通 → 两轮评分 → 决策 ----
    // 简历正文是 WASM canvas（DOM 无文本），流程：点「在线简历」→ 逐屏截图 → OCR → 关闭面板
    const resumeText = await this.readResumeByOcr(item, hardFilter.genderSelector || '').catch((err) => {
      throw Object.assign(new Error(`读取在线简历失败：${err.message}`), { stage: err.stage || 'read_resume' });
    });
    this.log('info', `已读取简历文本 ${resumeText.length} 字（截图 OCR）`);

    const thresholds = config.grading.thresholds;
    const primary = await this.resume.roundOne({
      resumeText, position, thresholds, genderBadge: this.lastGenderBadge || '',
    });
    this.stats.grade_distribution[primary.grade] = (this.stats.grade_distribution[primary.grade] || 0) + 1;
    if (primary.vetoed) {
      this.log('warn', `一票否决：${item.name}（${primary.veto_reason}）`);
    }
    this.log('info', `第一轮：${primary.total_score} 分 → ${primary.grade} 级（依据：${primary.matchedBy === 'position_jd' ? '岗位专属 JD' : '共享 JD'}｜置信度 ${primary.confidence ?? '-'}/5）`);

    let roundTwo = null;
    if (primary.grade === 'C') {
      roundTwo = await this.resume.roundTwo({ resumeText, appliedPosition: position, thresholds }).catch((err) => {
        this.log('warn', `第二轮对比失败，降级为 C 级待人工筛选：${err.message}`);
        return null;
      });
    }

    const decision = this.resume.decide({
      gradePrimary: primary.grade, roundTwoResult: roundTwo, thresholds,
      vetoed: primary.vetoed, vetoReason: primary.veto_reason,
    });

    if (decision.toList === 'cross_position') {
      this.stats.cross_position_list.push({
        name: item.name, from: item.job, fromGrade: primary.grade, fromScore: primary.total_score,
        to: decision.recommended.jobName, toGrade: decision.recommended.grade, toScore: decision.recommended.total_score,
      });
      this.log('info', `跨岗位推荐：${item.name} → ${decision.recommended.jobName}（${decision.recommended.total_score} 分 / ${decision.recommended.grade} 级）`);
    } else if (decision.toList === 'manual_c') {
      this.stats.manual_c_list.push({ name: item.name, position: item.job, score: primary.total_score });
      this.log('info', `进入 C 级待人工筛选列表：${item.name}（${primary.total_score} 分）`);
    }

    // 能不能动作，只由「是不是全新未读」决定，不再由阶段判定二次拦截。
    // 上面已经拦掉了「聊天记录里出现过我方消息」的会话，走到这里必然是没有我方消息的
    // 全新未读——按需求就该走完动作（求简历 / 不合适）。
    // 之前用 `!chatty` 判定：候选人连发两三条招呼就会被 classifyStage 判成 chat
    // （candLines >= 2），于是整批人只评估、不点不合适、也不求简历。
    const canAct = selfSent.length === 0 || !!config.grading.autoActOnChat;

    if (decision.action === 'request_resume') {
      this.stats.count_request_resume += 1;
      // 求简历话术：Boss 的「求简历」在有对话之前点不动，必须先发一句话。
      // 配置里话术被清空时用默认文案兜底，避免「没话术就直接点按钮」必然失败。
      const script = (config.scripts?.request_resume || '').trim() || DEFAULT_REQUEST_RESUME;
      if (dryRun) {
        this.log('info', `[试运行] 将先发送求简历话术「${script}」，等待 ${this.requestResumeDelay(config)}ms 后点击「求简历」并在确认浮层点「确定」（均未实际执行）`);
      } else if (!canAct) {
        this.log('info', `「${item.name}」评估 ${primary.total_score} 分 / ${primary.grade} 级 → 建议求简历；会话已进入沟通阶段，按设置未自动执行`);
      } else if (config.grading.autoRequestResume) {
        await this.requestResumeAction(script, config);
      } else {
        this.log('info', `「${item.name}」评 ${primary.total_score} 分 / ${primary.grade} 级 → 建议求简历（「自动点击求简历」关闭，未执行）`);
      }
    } else if (decision.action === 'reject') {
      this.stats.count_rejected += 1;
      if (dryRun) {
        this.log('info', '[试运行] 决定：点击「不合适」（未实际点击）');
      } else if (!canAct) {
        this.log('info', `「${item.name}」评估 ${primary.total_score} 分 / ${primary.grade} 级 → 建议不合适；会话已进入沟通阶段，按设置未自动点击`);
      } else if (config.grading.autoReject) {
        await this.guard.pace('不合适');
        await this.clickOutbound('chat.btnReject', { kind: '不合适', stage: 'reject', label: '不合适按钮' });
      }
    }

    // A / B 级进「优先推进」名单。 vetoed 的分数是 0 且等级恒为 D，这里再判一次更保险。
    if (!primary.vetoed && (primary.grade === 'A' || primary.grade === 'B')) {
      this.stats.shortlist.push({
        name: item.name,
        position: item.job,
        grade: primary.grade,
        score: primary.total_score,
        action: decision.action,
        autoActed: !!canAct && !dryRun,
        stage: stage.stage,
        kwRate: primary.keyword?.rate ?? null,
        kwBonus: primary.keyword?.bonus ?? 0,
        highlights: (primary.highlights || []).slice(0, 3),
        gaps: (primary.gaps || []).slice(0, 2),
        at: Date.now(),
        source: 'run',
      });
      this.log('info', `★ ${primary.grade} 级候选人：${item.name}（${primary.total_score} 分）已加入优先推进名单`);
    }

    this.store.upsertRecord({
      conversationKey, messageKey, status: 'success', name: item.name, position: item.job,
      action: decision.action, autoActed: canAct, stage: stage.stage,
      grade: primary.grade, score: primary.total_score,
      vetoed: primary.vetoed || false, vetoReason: primary.veto_reason || '',
      confidence: primary.confidence ?? null,
      // 亮点落台账：历史轮次的报告要靠台账还原 A/B 名单（旧运行日志里没有 shortlist 字段）
      highlights: (primary.highlights || []).slice(0, 3),
      kwRate: primary.keyword?.rate ?? null,
      kwBonus: primary.keyword?.bonus ?? 0,
      roundTwo: roundTwo ? roundTwo.position_results : null,
    });
    return decision.action;
  }

  /**
   * 外发文字消息：过护栏 → 输入 → 发送 → 回读确认 → 记账。
   * 回读确认这一步是修掉「以为发出去了其实没发出去」静默丢单的关键。
   */
  async sendOutbound(text, { kind = '消息', stage = 'send_message' } = {}) {
    const waited = await this.guard.acquireOutbound(kind);
    if (waited > 0) this.log('info', `外发节流：为满足最小间隔等待 ${(waited / 1000).toFixed(1)}s`);
    try {
      await this.browser.humanTypeAndSend(text);
    } catch (e) {
      throw Object.assign(new Error(`发送「${kind}」失败：${e.message}`), { stage });
    }
    const v = await this.browser.verifySent(text);
    if (!v.ok) {
      throw Object.assign(new Error(`「${kind}」发出后未在会话中回读到该内容，判定发送失败`), { stage });
    }
    const q = this.guard.recordOutbound(kind);
    this.log('info', `${kind}已发送并确认｜今日额度 ${q.dailyUsed}/${q.dailyCap}`);
    this.pushGuard();
    return v;
  }

  /**
   * 求简历动作：发话术 → 等按钮响应 → 点「求简历」→ 确认浮层点「确定」。
   * 单独抽出来是为了单会话验证时能复用与批量运行完全相同的代码路径。
   */
  async requestResumeAction(script, config) {
    const text = (script || '').trim() || DEFAULT_REQUEST_RESUME;
    await this.sendOutbound(text, { kind: '求简历话术', stage: 'send_request_resume' });
    if (this.stats) this.stats.count_request_resume_msg = (this.stats.count_request_resume_msg || 0) + 1;
    // 发完话术稍等一下再点按钮，让两条动作在时间上分开
    await sleep(this.requestResumeDelay(config || this.store.getConfig()));

    const waited = await this.guard.acquireOutbound('求简历');
    if (waited > 0) this.log('info', `外发节流：为满足最小间隔等待 ${(waited / 1000).toFixed(1)}s`);
    await this.guard.pace('求简历');
    this.guard.countPage('request_resume');

    const r = await this.browser.clickRequestResume();
    if (!r.confirmed) {
      this.log('warn', `「求简历」未生效：${r.reason}。话术已发出，但求简历请求没有确认发出，本条不记求简历成功`);
      this.pushGuard();
      return r;
    }
    const q = this.guard.recordOutbound('求简历');
    this.log('info', `「求简历」已点击并在浮层点「确定」（浮层文案：${r.tipText || '—'}）｜今日额度 ${q.dailyUsed}/${q.dailyCap}`);
    this.pushGuard();
    return r;
  }

  /** 外发一次点击动作（求简历 / 不合适） */
  async clickOutbound(selPath, { kind = '动作', stage = 'click', label = '' } = {}) {
    const waited = await this.guard.acquireOutbound(kind);
    if (waited > 0) this.log('info', `外发节流：为满足最小间隔等待 ${(waited / 1000).toFixed(1)}s`);
    this.guard.countPage(stage);
    try {
      await this.browser.humanClickSelector(selPath, { required: true, label: label || kind, hoverFirst: true });
    } catch (e) {
      throw Object.assign(new Error(`点击「${kind}」失败：${e.message}`), { stage });
    }
    // 点完「不合适」，Boss 会弹出一个「选择原因」的小浮层。不需要选原因：
    // 鼠标移开浮层就自己收起，然后直接继续下一个候选人。
    // （不再用按钮文案判断是否生效——那个文案随会话状态变化，会误报「未生效」。）
    if (kind === '不合适') {
      await this.browser.parkMouse();
      await sleep(this.browser.hz.isOff ? 150 : 400);
      this.log('info', `${kind}已点击，鼠标已移开（原因面板自动收起），继续下一位`);
    }
    const q = this.guard.recordOutbound(kind);
    if (kind !== '不合适') {
      const stillThere = await this.browser.countMatches(selPath).catch(() => 0);
      this.log('info', `${kind}已点击${stillThere > 0 ? '（按钮仍在，可能需人工确认）' : '并确认'}`);
    }
    this.log('info', `今日外发额度 ${q.dailyUsed}/${q.dailyCap}`);
    this.pushGuard();
    return { ok: true };
  }

  /** 单独用于「配置页自检」：不改动列表，只返回诊断结果 */
  async diagnose() {
    const out = { steps: [] };
    const push = (name, ok, detail) => out.steps.push({ name, ok, detail });
    try {
      const config = this.store.getConfig();

      // 护栏自检放最前：不通过时直接说清楚是哪一条卡住了
      try {
        this.guard.assertRunnable();
        const q = this.guard.quota();
        push('安全护栏', true, `紧急停止未生效；今日外发 ${q.dailyUsed}/${q.dailyCap}，本小时 ${q.hourlyUsed}/${q.hourlyCap}`);
      } catch (e) {
        push('安全护栏', false, e.message);
      }

      const problems = this.validate(config);
      push('配置完整性', problems.length === 0, problems.length ? problems.join('；') : '通过');

      const hz = this.browser.hz.describe();
      push('拟真交互', true, `画像「${hz.label}」已启用；鼠标轨迹 ${hz.scale.mouseDur}×，打字 ${hz.scale.typeDur}×，走神概率 ${(hz.distractRate * 100).toFixed(1)}%`);

      // 简历评分引擎自检：用内置样例真跑一遍，证明离线可用
      try {
        const probe = rubric.scoreSingle({
          resumeText: [
            '【教育背景】2015.09-2019.06 某大学 计算机科学与技术 本科',
            '【工作经历】2019.07-至今 某公司 Java 工程师',
            '【项目经验】订单系统重构：主导微服务拆分，QPS 提升至 8000，接口响应从 300ms 降至 90ms',
            '【技能】Java、Spring Boot、MySQL、Redis、Kafka',
          ].join('\n'),
          jdText: '要求：本科及以上，3 年以上经验。技术栈：Java、Spring Boot、MySQL、Redis。职责：架构设计、性能优化',
          jobName: '自检样例',
          thresholds: config.grading?.thresholds,
        });
        push(
          '简历评分引擎（本地）',
          !probe.vetoed && probe.total_score > 0,
          `样例评分 ${probe.total_score} 分 / ${probe.grade} 级（一票否决 → 7 维等级 → 加权）`
        );
      } catch (e) {
        push('简历评分引擎（本地）', false, `引擎执行失败：${e.message}`);
      }

      // OCR 引擎自检：Boss 在线简历正文是 WASM canvas，只能靠 OCR 取字。
      // 引擎不可用会导致每条都在「读取简历」阶段失败，所以必须在开跑前先验明。
      try {
        const t0 = Date.now();
        const r = await ocr.checkEngine(this.rootDir);
        push(
          'OCR 引擎（简历正文来源）',
          r.ok,
          r.ok
            ? `可用，探测耗时 ${Date.now() - t0}ms（简历正文在 canvas 里，走系统 OCR）`
            : `不可用：${r.err}｜需安装中文 OCR 语言包（设置 → 语言 → 中文简体）`
        );
      } catch (e) {
        push('OCR 引擎（简历正文来源）', false, `探测异常：${e.message}`);
      }

      // LLM 仅作可选连通性测试，评分与阶段判断已不依赖它
      if (config.llm.enabled && config.llm.apiKey) {
        try {
          const r = await this.llm.ping();
          push('LLM 连通性（可选）', true, `${r.latencyMs}ms，返回「${r.reply}」`);
        } catch (e) { push('LLM 连通性（可选）', false, e.message); }
      }

      try {
        await this.browser.launchChrome();
        push('Chrome 启动/CDP 端口', true, `端口 ${config.profile.cdpPort} 可用`);
      } catch (e) { push('Chrome 启动/CDP 端口', false, e.message); }

      try {
        const page = await this.browser.attach();
        push('消息页连接', true, `${page.title}`);
        this.browser.setSelectors(selectors.load(this.rootDir));
        const login = await this.browser.checkLogin();
        const sig = `头像标志=${login.loggedFlag ? '有' : '无'}｜会话条目=${login.hasConversation ? '有' : '无'}｜登录弹层=${login.loginPanel ? '有' : '无'}｜登录文案=${login.loginText ? '有' : '无'}`;
        push('登录态', login.loggedIn, login.loggedIn ? `已登录（${sig}）` : `未登录（${sig}）`);
        const n = await this.browser.countMatches('chat.conversationItem');
        push('会话列表选择器', n > 0, n > 0 ? `命中 ${n} 个会话条目` : '命中 0 个，需要校准 data/selectors.json → chat.conversationItem');
      } catch (e) { push('消息页连接', false, e.message); }

      return out;
    } finally {
      await this.browser.detach().catch(() => {});
    }
  }
}

module.exports = { Pipeline };
