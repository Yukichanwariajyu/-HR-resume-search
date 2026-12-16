'use strict';
// 文件存储层：配置、台账、JD 缓存、运行日志。
// 用原生 JSON + 原子写，避免引入 better-sqlite3 这类需要编译的原生依赖。
// 台账用「会话幂等键」去重，修掉原提示词「消息变已读即视为完成、失败后永久丢单」的问题。

const fs = require('node:fs');
const path = require('node:path');

function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

function writeJsonAtomic(file, data) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

const DEFAULT_CONFIG = {
  profile: {
    label: '专用招聘 profile',
    chromePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    userDataDir: '',
    cdpPort: 9222,
    // 专用 Chrome 的起始页，也是「归位」时的目标。
    // 必须是列表页 index，不能是 /web/chat/ 这种会被 Boss 重定向到子页的模糊地址。
    chatUrl: 'https://www.zhipin.com/web/chat/index',
    // 「若当前不在消息列表页，就自动导航过去」。
    // 关键：已经在列表页时**不会**重新导航——否则会冲掉用户手动选好的岗位筛选与「未读」过滤。
    autoGotoChat: true,
    launchTimeoutMs: 30000,
  },
  llm: {
    enabled: false,
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    temperature: 0.2,
    timeoutMs: 60000,
  },
  reader: {
    mode: 'dom',
    ocrEndpoint: 'http://127.0.0.1:8866/ocr',
    ocrFallback: true,
  },
  guard: {
    // ---- 运行预算 ----
    maxRequestsPerRun: 500,
    maxPagesPerRun: 20,
    maxRuntimeMinutes: 90,
    // 单次运行最多处理多少个未读会话（0 = 不限制）。试跑时填 10 这类小数字，
    // 到量即收尾出报告，而不是必须把未读清空。
    maxConversationsPerRun: 0,
    perMessageTimeoutMs: 120000,
    maxRetries: 3,
    retryDelayMs: 5000,
    circuitBreakerCodes: [31, 37],
    circuitBreakerHours: 12,
    // ---- 行为节流（「安全范围」的实体）----
    maxOutboundPerDay: 60,
    maxOutboundPerHour: 12,
    minGapBetweenOutboundMs: 20000,
    maxConsecutiveFailures: 3,
    workingHours: { enabled: true, start: '08:30', end: '22:00', days: [1, 2, 3, 4, 5, 6, 7] },
    // 无拟真引擎时的回落参数
    actionIntervalMs: [1200, 3000],
    sleepBetweenTasksMs: [45000, 120000],
  },
  humanize: {
    enabled: true,
    // conservative | standard | aggressive
    profile: 'standard',
    // 固定种子 → 整轮行为可复现，便于复现问题；0 表示每次随机
    seed: 0,
    // 覆盖画像默认的走神概率（0~1）；null 表示用画像默认值
    distractRate: null,
    overrides: {},
  },
  grading: {
    thresholds: { A: 90, B: 72, C: 55 },
    useOwnJdForPrimary: true,
    autoRequestResume: true,
    autoReject: true,
    autoSendThankYou: true,
    dryRun: true,
    // 会话已被判为「沟通中」（我方此前有过动作 / 多轮往来）时，是否仍然读取在线简历来筛选。
    // 默认 true：HR 的流程就是点开未读候选人 → 看在线简历 → 筛选，跟聊过几轮无关。
    readResumeOnChat: true,
    // 「沟通中」的会话是否也自动点击「求简历 / 不合适」。默认 false：
    // 对方已经在聊，贸然点「不合适」不合常理，默认只评估、不动作。
    autoActOnChat: false,
    // 先发「求简历话术」文字、再点「求简历」按钮，中间等待的毫秒数（默认 1000）
    requestResumeDelayMs: 1000,
  },
  notify: {
    webhookUrl: '',
    channel: 'generic',
    timeoutMs: 10000,
  },
  // 硬门槛筛选：全局默认 + 岗位级开关。
  // 全局 enabled=true 时覆盖所有岗位；关闭时每个岗位用自己的 hardFilter。
  // degrees：专科/本科/硕士/博士，选项自带「全日制」要求（任一段全日制学历达门槛即通过）。
  // yearRanges：1-3/3-5/5-8/8-10/10+ 多选，年限必须落在所选区间之一。
  // schools：院校标签多选（任一命中即通过）；无标签但读到了教育段 → 视为四非 → 淘汰。
  // gender：any/male/female，依赖浏览器只读抓取的性别角标；读不到一律放行。
  // jobHop：any/lt3in5y/tenure1y，只在全文评分时判定，不进入首屏快筛。
  // genderSelector：可选，浏览器抓角标时优先使用的 CSS 选择器（留作现场校准）。
  hardFilter: {
    enabled: false,
    degrees: [],
    yearRanges: [],
    schools: [],
    gender: 'any',
    jobHop: 'any',
    genderSelector: '',
  },
  // 简历评分配置：两层权重（3 大类 → 类内维度），还原 resume-analyzer 技能标准公式。
  // 类权重合计 100、每类内 ratio 合计 100；最终维度权重 = 类权重 × 类内占比。
  // 维度可停用（占比归零，其余维度按比例回摊）；自定义维度 dims 归到某个 group。
  scoringConfig: {
    version: 1,
    groups: [
      { key: 'basic', label: '基础情况', weight: 20, tag: '冰山上 · 可见', dims: [
        { key: 'basic_fit', label: '基础情况', ratio: 100, enabled: true, builtin: true },
      ] },
      { key: 'professional', label: '专业情况', weight: 50, tag: '冰山上 · 可验证', dims: [
        { key: 'skill_match', label: '专业技能', ratio: 30, enabled: true, builtin: true },
        { key: 'experience_match', label: '工作经历', ratio: 35, enabled: true, builtin: true },
        { key: 'project_evidence', label: '项目经验', ratio: 35, enabled: true, builtin: true },
      ] },
      { key: 'potential', label: '潜力', weight: 30, tag: '冰山下 · 难速测', dims: [
        { key: 'learning_agility', label: '学习敏锐度', ratio: 35, enabled: true, builtin: true },
        { key: 'communication', label: '沟通协作', ratio: 30, enabled: true, builtin: true },
        { key: 'resilience', label: '抗压能力', ratio: 35, enabled: true, builtin: true },
      ] },
    ],
    customDimensions: [],
  },
  // 七维文字描述（只作说明，不参与打分）。key 与 resume-rubric.js 的 DIMS 对应。
  // 默认取自 resume-analyzer 技能 scoring-rubric.md，可在「维度」页修改。
  dimensionDescriptions: {
    basic_fit: '综合评估教育背景、专业背景、年龄与工作年限。教育看学历层次（博士>硕士>统招本科>统招专科）；年限以 JD 要求为基准，超出为优、略低（≤2年）合格、差距较大为不足。其他维度为 A 时，年限略低可放宽一级。',
    skill_match: '评估技术栈与 JD 的匹配度与生态兼容性，不靠关键词机械匹配。看核心语言/框架是否一致、是否有「精通/源码级/二次开发」等深度信号、生态工具是否重叠。罗列 10+ 技术栈却无深度信号要降级。',
    experience_match: '看行业/业务是否匹配、职级与年限是否合理、工作重心是否与 JD 职责重叠、公司规模是否对标。2 年从 P5 到 P7 需警惕降级，5 年未晋升需关注潜力。',
    project_evidence: '看项目规模（QPS/数据量/分布式复杂度）、候选人角色（主导/负责 vs 参与）、成果是否量化（响应时间、转化率、GMV）、是否有攻坚与救场记录。规模+量化同时具备才给 A。',
    learning_agility: '看跨技术领域迁移是否成功且有产出、是否有博客/GitHub/开源等技术社区信号、是否体现行业认知。GitHub 只有 Fork 或博客全是入门笔记加分有限。',
    communication: '看协作范围（跨产品/运营/测试等多角色）、协作角色（推动 vs 配合）、领导力信号（带团队/主持评审）、简历文字表达是否清晰。均为独立开发、无协作信号为 D。',
    resilience: '不看形容词，看动词、数据、归因方式。看并行项目与时间管理痕迹、困难叙事是否「我+拆解步骤」、是否承认失误并复盘、有无救火/On-Call/灾备关键词、离职归因是否客观。归因外部化或抱怨为低分。',
  },
  positions: [
    {
      jobId: 'demo-cv',
      jobType: 'tech',
      kwGate: 40,
      kwBonus: 15,
      kwPenalty: 25,
      kwFloor: 25,
      industryVeto: false,
      vetoRules: '',
      hardFilter: { enabled: false, degrees: [], yearRanges: [], schools: [], gender: 'any', jobHop: 'any', genderSelector: '' },
      jobName: 'AI研发工程师（CV方向）',
      group: 'AI研发工程师',
      keywords: ['计算机视觉', 'PyTorch', 'CNN', '图像识别'],
      inComparison: true,
      jdText: '负责计算机视觉算法研发，要求熟悉 PyTorch、CNN、目标检测与图像识别，有工程落地经验。',
    },
    {
      jobId: 'demo-nlp',
      jobType: 'tech',
      kwGate: 40,
      kwBonus: 15,
      kwPenalty: 25,
      kwFloor: 25,
      industryVeto: false,
      vetoRules: '',
      hardFilter: { enabled: false, degrees: [], yearRanges: [], schools: [], gender: 'any', jobHop: 'any', genderSelector: '' },
      jobName: 'AI研发工程师（NLP方向）',
      group: 'AI研发工程师',
      keywords: ['自然语言处理', 'Transformer', 'BERT', 'LLM'],
      inComparison: true,
      jdText: '负责自然语言处理与大模型应用研发，要求熟悉 Transformer、BERT、LLM 微调与推理优化。',
    },
    {
      jobId: 'demo-mm',
      jobType: 'tech',
      kwGate: 40,
      kwBonus: 15,
      kwPenalty: 25,
      kwFloor: 25,
      industryVeto: false,
      vetoRules: '',
      hardFilter: { enabled: false, degrees: [], yearRanges: [], schools: [], gender: 'any', jobHop: 'any', genderSelector: '' },
      jobName: 'AI研发工程师（多模态方向）',
      group: 'AI研发工程师',
      keywords: ['多模态', 'CLIP', '图文对齐'],
      inComparison: false,
      jdText: '负责多模态理解与生成，要求熟悉 CLIP、图文对齐、跨模态检索。',
    },
  ],
  sharedJd: {
    AI研发工程师: 'AI 算法研发岗通用要求：扎实的机器学习基础，熟悉 Python 与主流深度学习框架，有论文或工程落地成果。',
  },
  scripts: {
    received_resume: '收到，谢谢！我们会尽快评估，合适的话联系你安排面试。',
    request_resume: '你好，方便发一份简历吗？我这边同步评估一下。',
    ask_availability: '你好，请问近期方便安排一次线上面聊吗？大约 30 分钟。',
  },
};

class Store {
  constructor(rootDir) {
    this.root = rootDir;
    this.dataDir = path.join(rootDir, 'data');
    this.configFile = path.join(this.dataDir, 'config.json');
    this.ledgerFile = path.join(this.dataDir, 'ledger.json');
    this.jdCacheFile = path.join(this.dataDir, 'jd_cache.json');
    this.logDir = path.join(this.dataDir, 'logs');
    this.reportDir = path.join(this.dataDir, 'reports');
    ensureDir(this.dataDir);
    ensureDir(this.logDir);
    ensureDir(this.reportDir);
    if (!fs.existsSync(this.configFile)) writeJsonAtomic(this.configFile, DEFAULT_CONFIG);
    if (!fs.existsSync(this.jdCacheFile)) writeJsonAtomic(this.jdCacheFile, {});
    if (!fs.existsSync(this.ledgerFile)) writeJsonAtomic(this.ledgerFile, { records: [] });
  }

  getConfig() {
    const raw = readJson(this.configFile, {});
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      profile: { ...DEFAULT_CONFIG.profile, ...(raw.profile || {}) },
      llm: { ...DEFAULT_CONFIG.llm, ...(raw.llm || {}) },
      reader: { ...DEFAULT_CONFIG.reader, ...(raw.reader || {}) },
      guard: {
        ...DEFAULT_CONFIG.guard,
        ...(raw.guard || {}),
        workingHours: { ...DEFAULT_CONFIG.guard.workingHours, ...(raw.guard?.workingHours || {}) },
      },
      humanize: {
        ...DEFAULT_CONFIG.humanize,
        ...(raw.humanize || {}),
        overrides: { ...DEFAULT_CONFIG.humanize.overrides, ...(raw.humanize?.overrides || {}) },
      },
      grading: {
        ...DEFAULT_CONFIG.grading,
        ...(raw.grading || {}),
        thresholds: { ...DEFAULT_CONFIG.grading.thresholds, ...(raw.grading?.thresholds || {}) },
      },
      notify: { ...DEFAULT_CONFIG.notify, ...(raw.notify || {}) },
      hardFilter: { ...DEFAULT_CONFIG.hardFilter, ...(raw.hardFilter || {}) },
      dimensionDescriptions: { ...DEFAULT_CONFIG.dimensionDescriptions, ...(raw.dimensionDescriptions || {}) },
      // scoringConfig 是含数组的两层结构，只做整体替换，避免浅合并把 groups 冲掉。
      scoringConfig: (raw.scoringConfig && Array.isArray(raw.scoringConfig.groups))
        ? raw.scoringConfig : DEFAULT_CONFIG.scoringConfig,
      positions: raw.positions?.length ? raw.positions : DEFAULT_CONFIG.positions,
      sharedJd: raw.sharedJd || DEFAULT_CONFIG.sharedJd,
      scripts: { ...DEFAULT_CONFIG.scripts, ...(raw.scripts || {}) },
    };
  }

  /**
   * 保存配置。对已知的子对象做逐层合并——界面只提交某一项时，
   * 不会把同一子对象下的其它字段冲掉。
   */
  saveConfig(patch) {
    const cur = this.getConfig();
    const next = { ...cur, ...patch };
    for (const key of ['profile', 'llm', 'reader', 'guard', 'humanize', 'grading', 'notify', 'scripts', 'hardFilter', 'dimensionDescriptions']) {
      if (patch[key] && typeof patch[key] === 'object' && !Array.isArray(patch[key])) {
        next[key] = { ...cur[key], ...patch[key] };
      }
    }
    if (patch.guard?.workingHours) {
      next.guard.workingHours = { ...cur.guard.workingHours, ...patch.guard.workingHours };
    }
    if (patch.grading?.thresholds) {
      next.grading.thresholds = { ...cur.grading.thresholds, ...patch.grading.thresholds };
    }
    if (patch.humanize?.overrides) {
      next.humanize.overrides = { ...cur.humanize.overrides, ...patch.humanize.overrides };
    }
    // 评分配置整体替换；非法提交（缺 groups）保留原值，防止把结构写坏。
    if (patch.scoringConfig) {
      next.scoringConfig = Array.isArray(patch.scoringConfig.groups)
        ? patch.scoringConfig : cur.scoringConfig;
    }
    writeJsonAtomic(this.configFile, next);
    return this.getConfig();
  }

  // ---------- JD 缓存：key 统一为 positionKey(group|jobId)，修掉原提示词的 key 错配 ----------
  static positionKey(pos) { return `${pos.group || 'default'}|${pos.jobId || pos.jobName}`; }

  getJdCache() { return readJson(this.jdCacheFile, {}); }

  readJdCache(key) {
    const cache = this.getJdCache();
    const hit = cache[key];
    if (!hit) return null;
    if (hit.expiresAt && Date.now() > hit.expiresAt) return null;
    return hit;
  }

  writeJdCache(key, { jobId, jobName, group, jdText }) {
    const cache = this.getJdCache();
    const ttlDays = 30;
    cache[key] = {
      jobId, jobName, group, jdText,
      cachedAt: new Date().toISOString(),
      expiresAt: Date.now() + ttlDays * 86400000,
    };
    writeJsonAtomic(this.jdCacheFile, cache);
  }

  pruneJdCache() {
    const cache = this.getJdCache();
    const now = Date.now();
    let removed = 0;
    for (const k of Object.keys(cache)) {
      if (cache[k].expiresAt && now > cache[k].expiresAt) { delete cache[k]; removed += 1; }
    }
    writeJsonAtomic(this.jdCacheFile, cache);
    return removed;
  }

  // ---------- 台账：幂等 + 失败可重试 ----------
  getLedger() { return readJson(this.ledgerFile, { records: [] }); }

  saveLedger(ledger) { writeJsonAtomic(this.ledgerFile, ledger); }

  /** 判断该会话本条消息是否已成功处理过（幂等） */
  isProcessed(conversationKey, messageKey) {
    const { records } = this.getLedger();
    return records.some(
      (r) => r.conversationKey === conversationKey && r.messageKey === messageKey && r.status === 'success'
    );
  }

  upsertRecord(record) {
    const ledger = this.getLedger();
    const idx = ledger.records.findIndex(
      (r) => r.conversationKey === record.conversationKey && r.messageKey === record.messageKey
    );
    if (idx >= 0) ledger.records[idx] = { ...ledger.records[idx], ...record, updatedAt: Date.now() };
    else ledger.records.push({ ...record, createdAt: Date.now(), updatedAt: Date.now() });
    this.saveLedger(ledger);
    return record;
  }

  /** 取出上次运行失败、且尚未成功的记录，供本次重试 */
  pendingRetries(max = 200) {
    const { records } = this.getLedger();
    return records.filter((r) => r.status === 'failed' && (r.retryCount || 0) < 3).slice(-max);
  }

  // ---------- 运行日志 ----------
  appendRunLog(entry) {
    const day = (entry.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
    const file = path.join(this.logDir, `run_log_${day}.json`);
    const arr = readJson(file, []);
    arr.push(entry);
    writeJsonAtomic(file, arr);
    return file;
  }

  listRunLogs() {
    return fs.readdirSync(this.logDir).filter((f) => f.endsWith('.json')).sort().reverse().slice(0, 30);
  }

  readRunLog(name) { return readJson(path.join(this.logDir, name), []); }

  pruneRunLogs(retentionDays = 30) {
    const cutoff = Date.now() - retentionDays * 86400000;
    let removed = 0;
    for (const f of fs.readdirSync(this.logDir)) {
      const p = path.join(this.logDir, f);
      if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); removed += 1; }
    }
    return removed;
  }

  saveReport(date, content, ext = 'md') {
    const file = path.join(this.reportDir, `${date}.${ext}`);
    fs.writeFileSync(file, content, 'utf8');
    return file;
  }
}

module.exports = { Store, DEFAULT_CONFIG, readJson, writeJsonAtomic, ensureDir };
