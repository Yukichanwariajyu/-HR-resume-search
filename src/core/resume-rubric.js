'use strict';
// 本地简历评估引擎 —— resume-analyzer 技能规则的确定性实现（零 LLM 依赖）
//
// 规则来源（单一真源，改口径时对着改，不要另起一套）：
//   C:\Users\admin\.workbuddy\skills\resume-analyzer\SKILL.md
//   C:\Users\admin\.workbuddy\skills\resume-analyzer\references\scoring-rubric.md
//
// 执行链路：Step0 一票否决 → 7 维「先选等级再映射分数」→ 加权求和 → 推荐等级 + 置信度
// 与技能完全一致的部分：等级映射 A=100/B=85/C=70/D=50/E=0、7 维权重、加权公式、否决项定义。
//
// 对技能做的三处必要适配（技能是给 AI 看的，程序必须把弹性判断改成确定性判断）：
//   1) 合规适配（仅约束「七维评分」）：年龄、院校层次、性别、婚育、籍贯、民族、外貌一律不参与评分维度。
//      学历只对照 JD 明确要求，不按「985/211」或「专科及以下」绝对淘汰。
//      另有一层「全局硬门槛」是使用者显式开启的前置淘汰（院校 / 性别等），与七维评分相互独立，
//      其岗位客观要求与合规责任由使用者自行确认并承担；本引擎不替使用者做合规判断。
//   2) 否决从严：技能的否决标准（如「统招专科及以下」）在无 JD 上下文时会误杀，
//      这里改为「JD 明确要求了 X 且候选人明确不满足 X」才否决，有疑虑时降分而不否决。
//   3) 输入适配：输入是 Boss 在线简历文本（信息量有限），信息缺失的维度一律选保守等级 C 并降置信度。
//   4) 关键词契合度（本项目的业务口径，技能里没有）：简历命中岗位关键词的比例 ≥ 门槛时，
//      按比例给总分加分，并暂时放行「学历/年限」这类软性硬门槛（改为基础情况降级说明），
//      避免「差 2 年管理经验但业务高度对口」的人被一刀切掉。造假、方向完全不对仍是硬否决。

// ---------------------------------------------------------------- 常量

const GRADE_SCORE = { A: 100, B: 85, C: 70, D: 50, E: 0 };

// 对总分的贡献权重（合计 100%）
const WEIGHTS = {
  basic_fit: 0.20,
  skill_match: 0.15,
  experience_match: 0.175,
  project_evidence: 0.175,
  learning_agility: 0.105,
  communication: 0.09,
  resilience: 0.105,
};

const DIMS = Object.keys(WEIGHTS);

const DIM_LABEL = {
  basic_fit: '基础情况',
  skill_match: '专业技能',
  experience_match: '工作经历',
  project_evidence: '项目经验',
  learning_agility: '学习敏锐度',
  communication: '沟通协作',
  resilience: '抗压能力',
};

// 技能标准阈值（当前项目默认 90/72/55，略严于技能标准；配置页可改）
const SKILL_THRESHOLDS = { A: 90, B: 70, C: 50 };

// ---------------------------------------------------------------- 简历评分配置（两层权重 + 自定义维度）
// 技能标准本身就是两层：维度一 基础情况 20%、维度二 专业情况 50%、维度三 潜力 30%，
// 类内再按 30/35/35 等比例拆到子项，展开后正好等于 WEIGHTS。
// 配置结构（config.scoringConfig）：
//   { version, groups:[{key,label,weight,tag,dims:[{key,label,ratio,enabled,builtin}]}],
//     customDimensions:[{key,label,group,ratio,enabled,mode,words,excludes,gradeA,gradeB,soft,desc}] }
// 最终权重 = 类权重 / 类权重合计 × 维度 ratio / 类内有效 ratio 合计（合计恒为 1）。
// 停用维度不参与，其占比自动回摊给同类其余维度；自定义维度按 key 合并进有效维度集。
function resolveScoring(sc) {
  const valid = sc && Array.isArray(sc.groups) && sc.groups.length ? sc : null;
  const fallback = () => ({
    version: 0, keys: [...DIMS], weights: { ...WEIGHTS }, labels: { ...DIM_LABEL },
    customDefs: {}, softKeys: new Set(), groups: [],
  });
  if (!valid) return fallback();

  const customs = Array.isArray(valid.customDimensions) ? valid.customDimensions : [];
  const groupSum = valid.groups.reduce((a, g) => a + (Math.max(0, +g.weight) || 0), 0);
  const weights = {}, labels = {}, customDefs = {}, softKeys = new Set(), keys = [], groups = [];
  for (const g of valid.groups) {
    if (!g || !Array.isArray(g.dims)) continue;
    const gw = groupSum > 0 ? (Math.max(0, +g.weight) || 0) / groupSum : 0;
    const members = [];
    for (const d of g.dims) {
      if (!d || d.enabled === false || !d.key) continue;
      members.push({ key: d.key, label: d.label || d.key, ratio: Math.max(0, +d.ratio) || 0 });
    }
    for (const c of customs) {
      if (!c || c.enabled === false || !c.key || c.group !== g.key) continue;
      members.push({ key: c.key, label: c.label || c.key, ratio: Math.max(0, +c.ratio) || 0, def: c });
    }
    const ratioSum = members.reduce((a, m) => a + m.ratio, 0);
    for (const m of members) {
      weights[m.key] = ratioSum > 0 ? gw * (m.ratio / ratioSum) : 0;
      labels[m.key] = m.label;
      keys.push(m.key);
      if (m.def) {
        customDefs[m.key] = m.def;
        if (m.def.mode !== 'keyword' || m.def.soft) softKeys.add(m.key);
      }
    }
    groups.push({ key: g.key, label: g.label, weight: +g.weight || 0, tag: g.tag || '', memberKeys: members.map((m) => m.key) });
  }
  if (!keys.length) return fallback();
  return { version: +valid.version || 1, keys, weights, labels, customDefs, softKeys, groups };
}

// 特质型自定义维度的默认「行为证据词」：复用内置抗压能力的判定口径——
// 不看形容词，看动词、角色、长期投入与归因。自评形容词所在行整行剔除后再统计。
const DEFAULT_EVIDENCE_WORDS = [
  '主导', '牵头', '独立负责', '从0到1', '从0到一', '从零到一', '主动承担',
  'On-Call', 'oncall', '救火', '线上故障', '灾备', '值守', '应急响应',
  '复盘', '归因', '连续任职', '长期负责', '并行推进', '攻坚', '全流程负责',
];
const DEFAULT_EXCLUDE_WORDS = [
  '责任心强', '工作敬业', '吃苦耐劳', '认真负责', '积极主动', '热爱工作',
  '任劳任怨', '敬业精神', '有责任心', '有敬业', '抗压能力强', '勤奋',
];

/**
 * 自定义维度打分（行为证据规则，零 LLM 依赖）。
 * - mode='keyword' 事实型：命中词按组计数（| 分隔同义词，组内任一命中算一次）。
 * - mode='evidence' 特质型：先剔除自评形容词所在行，再统计行为证据词；标低置信度。
 * gradeA / gradeB 为命中数阈值；达不到 gradeB 一律保守取 C（不产生 D/E，不参与负面淘汰）。
 */
function gradeCustomDimension(raw, def) {
  const d = def || {};
  const mode = d.mode === 'keyword' ? 'keyword' : 'evidence';
  const words = Array.isArray(d.words) && d.words.length
    ? d.words : (mode === 'evidence' ? DEFAULT_EVIDENCE_WORDS : []);
  const excludes = Array.isArray(d.excludes) && d.excludes.length
    ? d.excludes : (mode === 'evidence' ? DEFAULT_EXCLUDE_WORDS : []);
  const lines = String(raw || '').split('\n');
  const cleaned = lines.filter((l) => !excludes.some((x) => String(x).trim() && l.includes(String(x).trim()))).join('\n');
  const hits = [];
  for (const w of words) {
    const alts = String(w || '').split(/[|｜]/).map((x) => x.trim()).filter(Boolean);
    if (alts.some((a) => cleaned.includes(a))) hits.push(String(w).trim());
  }
  const a = Math.max(1, +d.gradeA || 3);
  const b = Math.max(1, +d.gradeB || 1);
  const grade = hits.length >= a ? 'A' : (hits.length >= b ? 'B' : 'C');
  const lowConfidence = mode === 'evidence';
  const label = d.label || '自定义维度';
  const hitText = hits.slice(0, 4).join('、') || '无';
  const note = `${mode === 'evidence' ? '行为证据' : '关键词'}命中 ${hits.length} 项：${hitText}`;
  return {
    grade,
    note,
    rationale: lowConfidence ? `${note}；软信号，判定深度低于内置维度，仅供参考` : note,
    advantage: hits.length ? `${label}证据：${hitText}` : '',
    disadvantage: hits.length ? '' : `${label}：未提取到可验证的行为/事实证据`,
    lowConfidence,
    hits,
  };
}

// ---------------------------------------------------------------- 硬门槛筛选
// 与七维评分完全独立的「前置淘汰」层：岗位或全局开启后，学历/年限任一不达标即淘汰。
// 口径（用户确认）：
//   - 学历：专科/本科/硕士/博士四档，每档自带「全日制」要求；按段解析教育经历，
//     只要有一段「全日制 + 学历达门槛」就通过（非全硕士但有全日制本科 → 通过）。
//     明确写了非全日制/自考/成教/函授/网络教育的段不算全日制；OCR 没读到标记时按全日制处理。
//   - 年限：区间多选（1-3/3-5/5-8/8-10/10+），年限必须落在所选区间之一，超出或不足都淘汰。
const HARD_DEGREES = ['college', 'bachelor', 'master', 'phd'];
const HARD_DEGREE_LABEL = { college: '大专', bachelor: '本科', master: '硕士', phd: '博士' };
const HARD_YEAR_RANGES = ['1-3', '3-5', '5-8', '8-10', '10+'];
const HARD_YEAR_LABEL = { '1-3': '1-3 年', '3-5': '3-5 年', '5-8': '5-8 年', '8-10': '8-10 年', '10+': '10 年以上' };

// 院校要求：按 Boss 简历上的蓝底标签词匹配，不内置校名名单。
// 实证标签形如「211院校」「QS世界大学排名TOP50」。用户口径：985/双一流/QS 一定显示标签，
// 读到教育经历但没有任何标签 → 视为四非学校 → 不达标；完全读不到教育段才放行。
const HARD_SCHOOLS = ['doubleFirstClass', 'c211', 'c985', 'overseas', 'qs100', 'qs500'];
const HARD_SCHOOL_LABEL = {
  doubleFirstClass: '双一流院校', c211: '211院校', c985: '985院校',
  overseas: '留学生', qs100: 'QS 100', qs500: 'QS 500',
};
const HARD_QS_CAP = { qs100: 100, qs500: 500 };
const HARD_GENDERS = ['male', 'female'];
const HARD_GENDER_LABEL = { male: '男', female: '女' };
const HARD_JOB_HOPS = ['lt3in5y', 'tenure1y'];
const HARD_JOB_HOP_LABEL = { lt3in5y: '5年少于3份', tenure1y: '每份任职≥1年' };

function extractSchoolTags(raw) {
  const text = String(raw || '');
  const found = [];
  if (/双一流/.test(text)) found.push('doubleFirstClass');
  if (/211\s*院校|211高校/.test(text)) found.push('c211');
  if (/985\s*院校|985高校/.test(text)) found.push('c985');
  if (/留学生|海外留学|境外院校|留学经历/.test(text)) found.push('overseas');
  let qsRank = null;
  const re = /QS\s*(?:世界大学排名)?\s*TOP\s*(\d+)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const n = +m[1];
    if (qsRank == null || n < qsRank) qsRank = n;
  }
  const hasEdu = /教育经历|教育背景|教育情况/.test(text)
    || /(大学|学院|学校|University|College)[\s\S]{0,60}(本科|硕士|博士|大专|专科|学士)/i.test(text);
  return { found, qsRank, hasEdu, hasTag: found.length > 0 || qsRank != null };
}

function checkSchools(raw, selected) {
  const info = extractSchoolTags(raw);
  if (!info.hasEdu) return { ok: true, unknown: true, info, matched: [] };
  const matched = [];
  for (const s of selected) {
    if (s === 'qs100' || s === 'qs500') {
      // 数字包含：TOP50 满足 QS 100，TOP100 满足 QS 500
      if (info.qsRank != null && info.qsRank <= HARD_QS_CAP[s]) matched.push(s);
    } else if (info.found.includes(s)) matched.push(s);
  }
  return { ok: matched.length > 0, fourNon: !info.hasTag, unknown: false, info, matched };
}

/**
 * 跳槽频率：只在全文评分时判定，预筛调用方会显式跳过。
 * 只认「工作经历」章节里的时间区间；找不到独立章节标题时按信息不足放行，不误杀。
 * lt3in5y：近 5 年内开始的工作段 < 3 才通过。
 * tenure1y：每段任职 ≥ 1 年；「至今」的当前这份不足 1 年豁免（避免新人被误杀）。
 */
function checkJobHop(raw, mode) {
  if (!mode || mode === 'any') return { ok: true, applicable: false };
  const work = sliceWorkSection(raw);
  if (!work) return { ok: true, unknown: true, spans: 0 };
  const spans = parseSpans(work);
  if (spans.length < 2) return { ok: true, unknown: true, spans: spans.length };
  const now = new Date();
  const nowY = now.getFullYear() + now.getMonth() / 12;
  if (mode === 'lt3in5y') {
    const recent = spans.filter((s) => s.s >= nowY - 5).length;
    return { ok: recent < 3, unknown: false, recent, spans: spans.length };
  }
  if (mode === 'tenure1y') {
    const short = spans.filter((s) => {
      const current = Math.abs(s.e - nowY) < 0.2;
      return (s.e - s.s) < 1 && !current;
    }).length;
    return { ok: short === 0, unknown: false, short, spans: spans.length };
  }
  return { ok: true, applicable: false };
}

// 把一段教育经历文本解析成 { degree, fullTime }。degree 未识别返回 null。
function parseEduSegment(seg) {
  const s = String(seg || '');
  let degree = null;
  if (/博士|phd/i.test(s)) degree = 'phd';
  else if (/硕士|研究生|mba|emba/i.test(s)) degree = 'master';
  else if (/本科|学士/.test(s)) degree = 'bachelor';
  else if (/大专|专科/.test(s)) degree = 'college';
  // 只有明确出现非全日制标记才判为非全日制；没写就按全日制（Boss 页面会标注）
  const fullTime = !/非全日制|成人教育|自考|函授|网络教育|电大|在职学历/i.test(s);
  return { degree, fullTime };
}

// 从简历全文切出教育经历段。兼容「教育经历/教育背景/教育情况」标题，
// 也兼容没标题时「学校名 + 学历词」散落在文末的情况（退化为全段扫描）。
function educationSegments(raw) {
  const lines = String(raw || '').split('\n');
  const headIdx = lines.findIndex((l) => /^\s*(教育经历|教育背景|教育情况|教育|Education)\s*[:：]?\s*$/i.test(l));
  let scope;
  if (headIdx >= 0) {
    // 截到下一个同级章节标题
    let end = lines.length;
    for (let i = headIdx + 1; i < lines.length; i++) {
      if (/^\s*(工作经历|工作经验|项目经历|专业技能|自我评价|荣誉|证书)\s*[:：]?\s*$/.test(lines[i])) { end = i; break; }
    }
    scope = lines.slice(headIdx + 1, end);
  } else {
    scope = lines;
  }
  // 每段按空行/学校行切分：先按空行分组，组内再按「学历词」各起一段
  const groups = [];
  let buf = [];
  for (const l of scope) {
    if (!l.trim()) { if (buf.length) { groups.push(buf.join('\n')); buf = []; } continue; }
    buf.push(l);
  }
  if (buf.length) groups.push(buf.join('\n'));
  // 一个 group 里可能含多段学历（如本科+硕士），按学历词再切
  const segs = [];
  for (const g of groups) {
    const parts = g.split(/(?=博士|phd|硕士|研究生|mba|emba|本科|学士|大专|专科)/i).filter((x) => x && x.trim());
    if (parts.length > 1) segs.push(...parts);
    else segs.push(g);
  }
  return segs.filter((s) => /博士|phd|硕士|研究生|mba|emba|本科|学士|大专|专科/i.test(s));
}

// 年限区间判定：落在任一所选区间即达标。区间边界按左闭右开，10+ 为 >=10。
function yearInRanges(years, ranges) {
  if (years == null || !isFinite(years)) return false;
  const list = Array.isArray(ranges) ? ranges : [];
  if (!list.length) return true;
  const inRange = (y, r) => {
    switch (r) {
      case '1-3': return y >= 1 && y < 3;
      case '3-5': return y >= 3 && y < 5;
      case '5-8': return y >= 5 && y < 8;
      case '8-10': return y >= 8 && y < 10;
      case '10+': return y >= 10;
      default: return false;
    }
  };
  return list.some((r) => inRange(years, r));
}

/**
 * 解析最终生效的硬筛选配置：全局开启则强制覆盖岗位，否则用岗位自己的。
 * globalFilter / positionFilter 形如 { enabled, degrees, yearRanges }。
 */
function resolveHardFilter(globalFilter, positionFilter) {
  const pick = (x) => ({
    enabled: !!x.enabled,
    degrees: x.degrees || [],
    yearRanges: x.yearRanges || [],
    schools: x.schools || [],
    gender: x.gender || 'any',
    jobHop: x.jobHop || 'any',
    genderSelector: x.genderSelector || '',
  });
  const g = globalFilter || {};
  const p = positionFilter || {};
  if (g.enabled) return { ...pick(g), source: 'global' };
  if (p.enabled) return { ...pick(p), source: 'position' };
  return { ...pick({}), source: 'none' };
}

/**
 * 硬门槛判定。filter 已由调用方处理全局覆盖。
 * opts: { skipJobHop:boolean, genderBadge:'male'|'female'|'' }
 * 返回 { filtered, reason, degreeOk, yearsOk, schoolOk, genderOk, jobHopOk, detail }。
 * 口径：读到且明确不达标才淘汰；信息不足一律放行，避免 OCR 漏字误杀。
 * 例外：院校标签按用户口径——读到教育经历但无任何标签视为「四非」，属于明确不达标。
 */
function checkHardFilter(resumeText, filter, opts = {}) {
  const f = filter || {};
  const degrees = Array.isArray(f.degrees) ? f.degrees.filter((d) => HARD_DEGREES.includes(d)) : [];
  const ranges = Array.isArray(f.yearRanges) ? f.yearRanges.filter((r) => HARD_YEAR_RANGES.includes(r)) : [];
  const schools = Array.isArray(f.schools) ? f.schools.filter((s) => HARD_SCHOOLS.includes(s)) : [];
  const gender = HARD_GENDERS.includes(f.gender) ? f.gender : 'any';
  const jobHop = HARD_JOB_HOPS.includes(f.jobHop) ? f.jobHop : 'any';
  const raw = String(resumeText || '');
  const out = {
    filtered: false, reason: '', degreeOk: true, yearsOk: true,
    schoolOk: true, genderOk: true, jobHopOk: true, detail: {},
  };
  const add = (why) => { out.filtered = true; out.reason = out.reason ? `${out.reason}；${why}` : why; };

  // 学历：任一段「全日制 + 达门槛」即通过
  if (degrees.length) {
    const minRank = Math.min(...degrees.map((d) => DEGREE_RANK[d]));
    const segs = educationSegments(raw).map(parseEduSegment);
    const qualified = segs.find((s) => s.degree && s.fullTime && DEGREE_RANK[s.degree] >= minRank);
    // 没解析到任何带学历的段（信息不足）→ 放行，不因读不到就淘汰
    out.degreeOk = segs.length === 0 ? true : !!qualified;
    out.detail.education = segs.map((s) => `${DEGREE_LABEL[s.degree] || '未识别'}${s.fullTime ? '全日制' : '非全日制'}`);
    out.detail.degreeNeed = degrees.map((d) => HARD_DEGREE_LABEL[d]).join('/');
    if (!out.degreeOk) add(`硬筛选[学历]：要求全日制${out.detail.degreeNeed}及以上，简历学历（${out.detail.education.join('、') || '未标明'}）不达标`);
  }

  // 年限：解析年数后判是否落在所选区间
  if (ranges.length) {
    const r = parseResume(raw, DEFAULT_JOB_TYPE);
    const years = r.years;
    out.detail.years = years;
    out.detail.yearNeed = ranges.map((x) => HARD_YEAR_LABEL[x]).join('/');
    out.yearsOk = years == null ? true : yearInRanges(years, ranges);
    if (!out.yearsOk) add(`硬筛选[年限]：要求 ${out.detail.yearNeed}，简历约 ${years} 年`);
  }

  // 院校：按蓝底标签词匹配；QS 按数字包含（TOP50 满足 QS 100）
  if (schools.length) {
    const s = checkSchools(raw, schools);
    out.schoolOk = s.ok;
    out.detail.schools = {
      need: schools.map((x) => HARD_SCHOOL_LABEL[x]).join('/'),
      tags: s.info.found.map((x) => HARD_SCHOOL_LABEL[x]),
      qsRank: s.info.qsRank,
      fourNon: !!s.fourNon,
      unknown: !!s.unknown,
      matched: s.matched.map((x) => HARD_SCHOOL_LABEL[x]),
    };
    if (!s.ok) {
      const tags = out.detail.schools.tags.join('、') || (s.info.qsRank != null ? `QS TOP${s.info.qsRank}` : '无');
      add(s.fourNon
        ? `硬筛选[院校]：要求 ${out.detail.schools.need}，简历教育经历无院校标签（按四非学校处理）`
        : `硬筛选[院校]：要求 ${out.detail.schools.need}，简历标签为 ${tags}，不匹配`);
    }
  }

  // 性别：依赖浏览器只读抓取的角标；读不到一律放行
  if (gender !== 'any') {
    const badge = String(opts.genderBadge || '').toLowerCase();
    const known = badge === 'male' || badge === 'female';
    out.genderOk = !known || badge === gender;
    out.detail.gender = { need: HARD_GENDER_LABEL[gender], read: known ? HARD_GENDER_LABEL[badge] : '未读到（放行）' };
    if (!out.genderOk) add(`硬筛选[性别]：要求${HARD_GENDER_LABEL[gender]}，简历角标为${HARD_GENDER_LABEL[badge]}`);
  }

  // 跳槽频率：预筛跳过（首屏+末两屏读不到完整工作经历），只在全文评分时判
  if (jobHop !== 'any') {
    if (opts.skipJobHop) {
      out.detail.jobHop = { need: HARD_JOB_HOP_LABEL[jobHop], skipped: true, note: '预筛跳过，留待全文判定' };
    } else {
      const h = checkJobHop(raw, jobHop);
      out.jobHopOk = h.ok;
      out.detail.jobHop = { need: HARD_JOB_HOP_LABEL[jobHop], ...h };
      if (!h.ok) {
        add(jobHop === 'lt3in5y'
          ? `硬筛选[跳槽]：要求 5年少于3份，近5年识别到 ${h.recent} 段工作经历（共 ${h.spans} 段）`
          : `硬筛选[跳槽]：要求每份任职≥1年，有 ${h.short} 段不足1年（共 ${h.spans} 段）`);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- 词表

// 技术栈（中文直接匹配，英文按单词边界匹配，避免 Go 命中 good 这类误伤）
const TECH_TERMS = [
  // 语言
  'Java', 'Python', 'Golang', 'Go语言', 'C++', 'C#', 'JavaScript', 'TypeScript',
  'PHP', 'Ruby', 'Scala', 'Rust', 'Kotlin', 'Swift', 'MATLAB', 'Shell', 'Lua', 'Dart',
  'Objective-C', 'Perl', 'Erlang', 'Elixir', 'Julia',
  // 前端
  'Vue', 'React', 'Angular', 'jQuery', 'Bootstrap', 'ElementUI', 'Ant Design', 'uni-app',
  '小程序', 'Webpack', 'Vite', 'Sass', 'ECharts', 'Three.js', 'WebGL', 'Canvas',
  'HTML5', 'CSS3', '微前端', 'Taro', 'Electron', 'Flutter',
  // 后端框架
  'Spring', 'SpringBoot', 'Spring Cloud', 'MyBatis', 'Hibernate', 'Dubbo', 'Netty',
  'gRPC', 'Thrift', 'Django', 'Flask', 'FastAPI', 'Gin', 'Beego', 'Express', 'NestJS',
  'Laravel', 'Tomcat', 'Nginx', 'Node.js', 'Nodejs',
  // 存储
  'MySQL', 'PostgreSQL', 'Oracle', 'SQL Server', 'MongoDB', 'Redis', 'Memcached',
  'Elasticsearch', 'ClickHouse', 'HBase', 'Cassandra', 'TiDB', 'Doris', 'Hive',
  'Neo4j', 'InfluxDB', 'SQLite', '分库分表', '读写分离', '时序数据库',
  // 消息队列 / 中间件
  'Kafka', 'RabbitMQ', 'RocketMQ', 'Pulsar', 'ActiveMQ', 'ZooKeeper', 'etcd', 'Consul',
  // 大数据
  'Hadoop', 'HDFS', 'MapReduce', 'Spark', 'Flink', 'Storm', 'Pig', 'Sqoop', 'Flume',
  'Airflow', 'DolphinScheduler', 'DataX', '数据仓库', '数据湖', '湖仓一体',
  '实时计算', '离线计算', 'OLAP', 'StarRocks', 'Presto', 'Trino',
  // 云原生 / 架构
  'Docker', 'Kubernetes', 'K8s', 'Istio', 'Service Mesh', 'Prometheus', 'Grafana',
  'ELK', 'Jenkins', 'GitLab CI', 'CICD', 'CI/CD', 'ArgoCD', 'Terraform', 'Ansible',
  '微服务', '分布式', '高并发', '高可用', '容器化', '服务治理', '熔断', '限流', '降级',
  '负载均衡', '服务网格', '可观测性',
  // AI / 算法（覆盖 AI 类岗位）
  '机器学习', '深度学习', '神经网络', 'CNN', 'RNN', 'LSTM', 'Transformer', 'BERT',
  'GPT', '大模型', 'LLM', 'AIGC', '多模态', '扩散模型', 'Stable Diffusion',
  'PyTorch', 'TensorFlow', 'PaddlePaddle', 'MindSpore', 'MXNet', 'Keras', 'OpenCV',
  'YOLO', 'ResNet', 'VGG', 'UNet', '目标检测', '图像分类', '图像分割', '语义分割',
  '实例分割', '人脸识别', 'OCR', '自然语言处理', 'NLP', '文本分类', '命名实体识别',
  'NER', '情感分析', '知识图谱', '推荐系统', '召回', '排序', '强化学习', '迁移学习',
  '联邦学习', '模型部署', '模型压缩', '量化', '剪枝', '蒸馏', 'TensorRT', 'ONNX',
  'Triton', '推理优化', '预训练', '微调', 'Fine-tuning', 'LoRA', 'RAG', '向量检索',
  'Milvus', 'Faiss', '视觉语言模型', 'VLM', 'CLIP', 'Segment Anything', 'SAM',
  '3D重建', '点云', 'SLAM', '目标跟踪', '视频理解', '语音识别', 'ASR', 'TTS',
  '声纹', '数据标注', '模型训练', '特征工程', '多模态融合', '文生图', '图生图',
];

// 陈旧技术栈：出现这类词且无现代技术 → 学习敏锐度降级
const LEGACY_TERMS = ['jQuery', 'ASP.NET WebForms', 'WebForms', 'Struts', 'JSP', 'ASP', 'Delphi', 'VB6', 'Flash', 'Silverlight', 'ExtJS', 'Backbone'];

// 行业/业务领域
const INDUSTRY_TERMS = [
  '金融', '银行', '证券', '保险', '支付', '风控', '信贷', '电商', '零售', 'O2O',
  '社交', '教育', '医疗', '游戏', '视频', '直播', '广告', '营销', '物流', '供应链',
  '制造', '工业', '车联网', '自动驾驶', '智能驾驶', '智能座舱', '新能源', '企服',
  'SaaS', 'PaaS', '云计算', '安全', '政企', '通信', '运营商', '军工', '传媒',
  '文娱', '人工智能', 'AI', 'AIGC', '机器人', '具身智能', '半导体', '芯片', 'IOT', '物联网',
];

// 职责/工作重心
const DUTY_TERMS = [
  '架构设计', '系统设计', '技术方案', '模块开发', '需求分析', '性能优化', '技术攻关',
  '代码评审', '技术选型', '重构', '技术文档', '线上运维', '故障排查', '数据处理',
  '模型训练', '模型部署', '算法优化', '论文复现', '数据标注', '需求评审', '接口设计',
  '数据库设计', '服务拆分', '技术攻坚', '代码编写', '联调', '压测', '全栈', '端到端',
];

// 技术深度信号（有源码级/原理级理解）
const DEPTH_TERMS = ['精通', '源码', '源码级', '二次开发', '造轮子', '自研', '底层原理', '深入', '手写', '阅读过.*源码', 'pr', 'contributor'];

// 项目规模信号
const SCALE_TERMS = ['QPS', 'TPS', '千万级', '亿级', '百万级', '万级', '并发', '分布式事务', '日活', 'DAU', 'MAU', 'PV', 'UV', '海量数据', '大数据量', '高吞吐', '集群'];

// 候选人角色信号
const LEAD_TERMS = ['主导', '负责核心', '牵头', '从0到1', '从零到一', '架构', '技术负责人', 'owner', '主程', '全权负责', '独立负责', '核心开发'];
const PARTICIPATE_TERMS = ['参与', '协助', '配合', '辅助', '跟进'];

// 成果量化信号
const QUANT_TERMS = ['提升', '降低', '减少', '优化至', '下降', '增长', '转化率', 'GMV', 'DAU', '节省', '提升.*%', '降低.*%', 'ms', '秒', '倍', '百分点', '准确率', '召回率', 'F1', 'mAP', 'PSNR', 'SSIM'];

// 攻坚信号
const SOLVE_TERMS = ['攻克', '紧急救场', '救火', '性能优化', '线上故障', '排查', '重构', '调优', '瓶颈', '难点', '突破'];

// 学习信号
const LEARN_OSS_TERMS = ['github', '开源', '博客', '掘金', 'csdn', '知乎', '技术分享', '专栏', '作品', '个人项目', '技术社区', 'stackoverflow', 'gitee'];
const LEARN_FRONTIER_TERMS = ['大模型', 'llm', 'aigc', '云原生', '多模态', 'rag', '人工智能', 'gpt', 'diffusion', 'transformer', '前沿'];
const LEARN_PAPER_TERMS = ['论文', '专利', 'sci', 'ei', '顶会', 'cvpr', 'iccv', 'eccv', 'nips', 'neurips', 'iclr', 'acl', 'emnlp', '发表'];
const LEARN_TRANSFER_TERMS = ['自学', '转岗', '转型', '跨领域', '转行', '自学转', '半路出家', '跨专业'];

// 协作信号
const COLLAB_TERMS = ['产品', '运营', '测试', '前端', '后端', '设计', '算法', '协作', '跨部门', '跨团队', '对接', '联调'];
const PUSH_TERMS = ['推动', '协调', '牵头', '组织', '主导', '发起', '推进', '拉通'];
const LEADERSHIP_TERMS = ['带团队', '带教', '带新人', 'code review', 'codereview', '技术评审', '主持', 'mentor', '组长', '团队管理', '培养'];

// 抗压信号
const FIRE_TERMS = ['on-call', 'oncall', '救火', '线上故障', '紧急', '灾备', '降级方案', '降级', '值班', '应急响应', '突发', '攻坚'];
const PARALLEL_TERMS = ['并行', '同时', '多项目', '兼顾', '多线程', '多任务', '同步推进'];
const REVIEW_TERMS = ['复盘', '总结', '反思', '改进', '迭代', '经验沉淀', '沉淀'];
const BLAME_TERMS = ['因为公司', '由于公司', '是公司', '老板pua', '老板', '996太累', '由于产品', '需求变更导致', '领导问题', '被迫', '无奈'];

// ---------------------------------------------------------------- 岗位类型词表

const JOB_TYPES = ['tech', 'sales', 'marketing', 'general'];
const JOB_TYPE_LABEL = {
  tech: '技术 / 研发',
  sales: '销售 / 商务',
  marketing: '市场 / 运营',
  general: '通用 / 职能',
};
const DEFAULT_JOB_TYPE = 'tech';

/**
 * 同一套七维框架，但「能力项」与「证据信号」必须随岗位类型切换。
 * 用技术词表去评销售简历，技能/学习/抗压三项会恒定塌到 C，七维失去区分度。
 * tech 看技术栈与源码深度；sales 看大客户运作与业绩规模；marketing 看增长与转化。
 */
const DOMAIN_LEX = {
  tech: {
    skills: TECH_TERMS,
    depth: DEPTH_TERMS,
    senior: ['高级', '资深', '专家', '架构师', 'tech lead', '技术专家', '技术负责人', 'principal'],
    lead: LEAD_TERMS,
    scale: SCALE_TERMS,
    quant: QUANT_TERMS,
    solve: SOLVE_TERMS,
    learn: {
      oss: LEARN_OSS_TERMS,
      frontier: LEARN_FRONTIER_TERMS,
      paper: LEARN_PAPER_TERMS,
      transfer: LEARN_TRANSFER_TERMS,
    },
    collab: COLLAB_TERMS,
    push: PUSH_TERMS,
    leadership: LEADERSHIP_TERMS,
    fire: FIRE_TERMS,
    parallel: PARALLEL_TERMS,
    review: REVIEW_TERMS,
    duties: DUTY_TERMS,
    core: TECH_TERMS,
  },

  sales: {
    skills: [
      'b端销售', 'to b销售', 'tob销售', 'b2b销售', '大客户销售', '顾问式销售',
      '解决方案销售', '方案销售', '软件销售', '平台型销售', '项目型销售', 'saas',
      '商务谈判', '招投标', '投标', '渠道销售', '渠道拓展', '经销商', '代理商',
      '团队管理', '销售管理', '销售漏斗', '大客户', '客户关系', 'crm', 'bd', '商务拓展',
      '商务公关', '客户成功', '续费', '回款', '商机', '线索挖掘', '市场开拓', '客户开发',
      '签约', '销售预测', '定价', '生态合作', '客户维护', '政企销售', '价值销售',
    ],
    depth: [
      '高层对话', '高层沟通', '高层客户', '客户高层', 'cxo', 'ceo', 'cto', 'coo', 'vp',
      '决策链', '关键决策人', 'roi', '投入产出', '战略合作', '集团级', '总部', '局长', '校长',
      '总监级', '顾问式',
    ],
    senior: [
      '销售总监', '高级总监', '大区经理', '区域总监', '销售负责人', '销售vp', 'vp销售',
      '销售副总', '销售总经理', '事业部负责人',
    ],
    lead: ['主导', '负责', '牵头', '从0到1', '从零到一', '独立负责', '全权负责', 'owner', '带领团队', '操盘', '总负责'],
    scale: ['千万级', '百万级', '亿级', '大单', '标杆客户', '标杆案例', '重大项目', '合同金额', '年营收', '销售额', '头部客户', '集团客户'],
    quant: ['完成率', '达成', '销售额', '营收', '回款', '市占率', '增长', '提升', '新签', '合同额', '签约额', '客户数', '倍', '\\d+%', '\\d+万', '\\d+亿'],
    solve: ['攻坚', '突破', '拿下', '攻克', '扭转', '翻盘', '卡点', '破局', '破冰', '首单', '开荒', '拓荒'],
    learn: {
      oss: ['方法论', '销售方法论', '打法', 'sop', '标准化', '销售流程', '体系搭建', '培训课程', '内部分享', '最佳实践', '知识库'],
      frontier: ['ai', '大模型', 'agent', 'ai产品', '数字化', '智能化', '新技术', '行业趋势', '市场洞察', 'ai应用'],
      paper: ['行业分享', '演讲', '公开课', '行业报告', '白皮书', '嘉宾', '受邀', '发表'],
      transfer: ['跨行业', '转行', '自学', '转型', '新行业', '跨界', '换行业'],
    },
    collab: ['协同', '跨部门', '售前', '交付', '客户成功', '解决方案', '产研', '联动', '配合', '售后'],
    push: PUSH_TERMS,
    leadership: ['带团队', '团队管理', '培养', '带教', '招募', '考核', '激励', '下属', '团队搭建', '搭建团队', '管理团队', '团队规模'],
    fire: ['抗压', '承压', '高压', '压力下', '冲刺', '扭转', '紧急', '救场', '逆势', '难关', '攻坚'],
    parallel: ['并行', '同时', '多项目', '兼顾', '多线程', '多任务', '多线', '同步推进', '多个客户', '多家客户', '多区域'],
    review: ['复盘', '总结', '反思', '改进', '迭代', '沉淀', '优化'],
    duties: [
      '销售战略', '业绩达成', '客户开拓', '商机', '商务谈判', '合同签署', '回款', '团队管理',
      '渠道', '招投标', '客户维护', '销售预测', '市场洞察', '竞品分析', '定价', '客户成功',
      '生态', '合作伙伴', '大客户', '签约',
    ],
    core: ['销售', '商务', '客户', '商机', '签约', '回款', '投标', 'bd', '渠道'],
  },

  marketing: {
    skills: [
      '用户增长', '增长', '拉新', '激活', '转化', '留存', '付费', '续费', '品牌',
      '内容运营', '内容营销', '活动策划', '活动运营', '投放', '广告投放', '信息流',
      'sem', 'seo', '私域', '社群', '新媒体', '小红书', '抖音', '公众号', '短视频', '直播',
      '用户运营', '产品运营', '数据运营', '数据分析', '用户画像', 'ab测试', 'abtest', '裂变',
      '营销', '市场推广', '渠道推广', 'kol', 'koc', '达人', '媒介', '公关', '口碑',
      '会员', '生命周期', 'ltv', 'arpu', 'roi', '转化率', '漏斗',
    ],
    depth: ['roi', '投入产出', '转化率', 'ltv', 'arpu', '留存率', '数据驱动', 'ab测试', '增长模型', '归因', '用户画像', '精细化', '分层运营', '增长策略'],
    senior: ['市场总监', '运营总监', '增长负责人', '市场负责人', '运营负责人', 'cmo', '高级运营', '资深运营', '用户增长负责人'],
    lead: ['主导', '负责', '牵头', '从0到1', '从零到一', '独立负责', '全权负责', 'owner', '操盘', '总负责'],
    scale: ['千万级', '百万级', '亿级', '日活', 'dau', 'mau', '用户量', '用户规模', '百万用户', '千万用户', '曝光', 'pv', 'uv', 'gmv', '声量', '覆盖'],
    quant: ['增长', '提升', '转化率', '留存', 'dau', 'mau', 'gmv', '倍', '拉新', 'cac', 'roi', '提升至', '降低', '下降', '\\d+%', '\\d+万', '\\d+亿'],
    solve: ['攻坚', '突破', '破局', '扭转', '瓶颈', '降本', '提效', '冷启动', '提升效率', '从0到1'],
    learn: {
      oss: ['方法论', 'sop', '内容体系', '最佳实践', '分享', '课程', '案例库'],
      frontier: ['ai', 'aigc', '大模型', 'ai工具', '新渠道', '新玩法', '热点', '趋势', 'ai驱动', '智能化'],
      paper: ['行业分享', '演讲', '白皮书', '报告', '嘉宾', '受邀', '发表'],
      transfer: ['跨行业', '转行', '自学', '转型', '跨界', '新领域'],
    },
    collab: ['协同', '跨部门', '产研', '产品', '设计', '研发', '销售', '市场', '联动', '配合'],
    push: PUSH_TERMS,
    leadership: ['带团队', '团队管理', '培养', '招募', '考核', '下属', '团队搭建', '搭建团队', '管理团队'],
    fire: ['抗压', '承压', '高压', '冲刺', '紧急', '危机', '公关', '突发', '快速迭代', '大促', '压力'],
    parallel: ['并行', '同时', '多项目', '兼顾', '多线程', '多任务', '多线', '多渠道', '多平台'],
    review: ['复盘', '总结', '反思', '改进', '迭代', '数据复盘', '效果分析', '优化', 'ab测试'],
    duties: [
      '市场策略', '运营策略', '用户增长', '拉新', '激活', '留存', '转化', '品牌', '内容',
      '活动策划', '投放', '数据分析', '用户运营', '社群', '私域', '渠道', '市场洞察', '竞品',
      '营销', 'gmv', '用户',
    ],
    core: ['运营', '增长', '拉新', '转化', '留存', '用户', '品牌', '内容', '投放', '营销', '活动'],
  },
};
DOMAIN_LEX.general = DOMAIN_LEX.tech;

function lexOf(type) { return DOMAIN_LEX[type] || DOMAIN_LEX[DEFAULT_JOB_TYPE]; }

/** 评级说明的措辞也随岗位类型切换，避免给销售岗的报告里冒出「技术栈」「源码级」 */
function wordOf(type) {
  if (type === 'sales') {
    return {
      item: '能力项', depth: '客户运作深度', depthShort: '高层对话/大客户运作',
      depthNeg: '缺少客户运作深度证据，偏执行层面',
      scale: '业绩规模', solve: '攻坚突破', senior: '总监级/负责人级资历',
      leadership: '团队管理', fire: '承压/攻坚', stale: '', architect: '主导/操盘',
    };
  }
  if (type === 'marketing') {
    return {
      item: '能力项', depth: '增长专业深度', depthShort: '增长模型/数据归因',
      depthNeg: '缺少增长深度证据，偏执行层面',
      scale: '用户与投放规模', solve: '增长破局', senior: '总监级/负责人级资历',
      leadership: '团队管理', fire: '承压/攻坚', stale: '', architect: '主导/操盘',
    };
  }
  return {
    item: '技术栈', depth: '技术深度', depthShort: '源码级/二次开发',
    depthNeg: '缺少技术深度证据，多为「熟悉/了解」层面',
    scale: '项目规模', solve: '技术攻坚', senior: '高级/资深/架构资历',
    leadership: '技术评审/带教', fire: '救火/应急', stale: '技术栈偏陈旧', architect: '主导/架构角色',
  };
}

const DEGREE_RANK = { phd: 4, master: 3, bachelor: 2, college: 1, below: 0, unknown: -1 };
const DEGREE_LABEL = { phd: '博士', master: '硕士', bachelor: '本科', college: '大专/专科', below: '专科以下', unknown: '未标明' };

// ---------------------------------------------------------------- 文本工具

/** 纯 ASCII 词按单词边界匹配，中文直接包含匹配 */
function hasTerm(text, term) {
  if (!text || !term) return false;
  if (/^[\x00-\x7F]+$/.test(term)) {
    // 全大写缩写（AI / IOT / AIGC）要求大小写完全一致：否则文本里的 ai 子串
    // （available、Shanghai、maintain）也会被算成命中，钢材外贸简历能匹配上「AI 行业」。
    const isAcronym = /^[A-Z0-9]{2,5}$/.test(term);
    const re = new RegExp(
      `(^|[^A-Za-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9]|$)`,
      isAcronym ? '' : 'i',
    );
    return re.test(text);
  }
  return text.includes(term);
}

/** 词表里确实写了正则元字符的项（如「阅读过.*源码」）才需要当正则处理 */
const REGEX_META = /[.*+?^${}()|[\]\\]/;

function hitsOf(text, terms) {
  if (!text) return [];
  const out = [];
  for (const t of terms) {
    // 之前对普通词也跑 `new RegExp(t,'i')`，等于退化成「忽略大小写的子串包含」，
    // 于是 /AI/i 命中任意 ai 子串，行业匹配彻底失真。现在只有真正则才走正则分支。
    if (REGEX_META.test(t)) {
      try {
        if (new RegExp(t, 'i').test(text)) { out.push(t); continue; }
      } catch { /* 非法正则，退化为普通匹配 */ }
    }
    if (hasTerm(text, t)) out.push(t);
  }
  return [...new Set(out)];
}

function countHits(text, terms) { return hitsOf(text, terms).length; }

// ---------------------------------------------------------------- 关键词契合度

/**
 * 岗位关键词（用户在岗位抽屉里维护的那组 chip）与简历正文的契合度。
 * 这一层刻意不复用岗位类型词表：关键词是用户自己定的，怎么定就怎么算。
 */
const KW_DEFAULTS = { gate: 40, maxBonus: 15, maxJdPool: 12, maxPenalty: 25, floor: 25 };

/** 关键词支持「或」写法：A|B、A、B 任一命中即算命中 */
function splitKw(kw) {
  return String(kw || '').split(/[|｜、]/).map((s) => s.trim()).filter(Boolean);
}

/**
 * 单个关键词匹配：大小写不敏感。
 * 纯英文短词仍走单词边界（Go 不能命中 google）；
 * 中文/中英混合词先做全角转半角 + 去空格归一化，避免「B端软件」和「B 端 软件」被判成两个词。
 */
function normKwText(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000]+/g, '')
    .toLowerCase();
}

function matchKeyword(text, kw) {
  const t = String(kw || '').trim();
  if (!text || !t) return false;
  if (/^[\x00-\x7F]+$/.test(t)) return hasTerm(text, t);
  return normKwText(text).includes(normKwText(t));
}

/**
 * 命中率 = 命中关键词数 / 岗位关键词数。
 * 岗位没填关键词时，退回 JD 自动提取的能力项（分母封顶 12），裸 JD 岗位也能用这个功能。
 */
function keywordFitOf(resume, keywords, jd) {
  const list = (keywords || []).map((k) => String(k || '').trim()).filter(Boolean);
  const fromJd = list.length === 0;
  const pool = fromJd ? (jd.techs || []).slice(0, KW_DEFAULTS.maxJdPool) : list;
  const matched = [];
  const missed = [];
  for (const kw of pool) {
    const hit = splitKw(kw).some((a) => matchKeyword(resume.raw, a));
    if (hit) matched.push(kw);
    else missed.push(kw);
  }
  const rate = pool.length ? Math.round((matched.length / pool.length) * 100) : 0;
  return { rate, matched, missed, total: pool.length, fromJd };
}

/** 进度条传来的值做一次兜底收敛，避免非法值把分数算飞 */
function keywordParams(src) {
  const gateNum = Number(src?.kwGate);
  const bonusNum = Number(src?.kwBonus);
  const penNum = Number(src?.kwPenalty);
  const floorNum = Number(src?.kwFloor);
  const gate = Number.isFinite(gateNum) ? Math.max(0, Math.min(100, gateNum)) : KW_DEFAULTS.gate;
  const maxBonus = Number.isFinite(bonusNum) ? Math.max(0, Math.min(40, bonusNum)) : KW_DEFAULTS.maxBonus;
  const maxPenalty = Number.isFinite(penNum) ? Math.max(0, Math.min(40, penNum)) : KW_DEFAULTS.maxPenalty;
  const floor = Number.isFinite(floorNum) ? Math.max(0, Math.min(100, floorNum)) : KW_DEFAULTS.floor;
  return { gate, maxBonus, maxPenalty, floor };
}

/**
 * 扣分曲线：契合度越低扣得越多，与加分共用同一条门槛。
 * 门槛 40% + 扣分上限 25 分 → 0% 扣 25，20% 扣 12.5，40% 扣 0。
 * 上限设为 0 等于关闭扣分（只保留「不加分」的旧行为）。
 *
 * 为什么必须有扣分：只有「不达门槛就不加分」时，一个 0% 契合的人
 * （比如钢材外贸背景投 SaaS 销售总监）照样能靠资历/量化业绩拿到 94 分 A 级。
 */
function keywordPenalty(rate, gate, maxPenalty) {
  if (!(maxPenalty > 0) || !(gate > 0)) return 0;
  if (rate >= gate) return 0;
  return Math.round((maxPenalty * (gate - rate)) / gate);
}

/**
 * 加分曲线：达到门槛后才加分，且按契合度线性放大到上限。
 * 门槛 40% + 上限 15 分 → 40% 得 +6，60% 得 +9，100% 得 +15。
 * 上限设为 0 等于关闭整个功能（不加分、也不放行硬门槛）。
 */
function keywordBonus(rate, gate, maxBonus) {
  if (!(maxBonus > 0)) return 0;
  if (rate < gate) return 0;
  return Math.round((maxBonus * rate) / 100);
}

/** JD 的硬性要求里，候选人明确没满足的项（用于判断「关键词达标能不能抵」） */
function unmetOf(resume, jd) {
  const out = [];
  if (jd.minDegree !== 'unknown' && resume.degree !== 'unknown'
    && DEGREE_RANK[resume.degree] < DEGREE_RANK[jd.minDegree]) out.push('学历');
  if (jd.requireFullTime && resume.nonFullTime) out.push('全日制');
  if (jd.minYears && resume.years != null && resume.years < jd.minYears) out.push('年限');
  if (jd.minMgmtYears && !resume.leadership) out.push('管理年限');
  return out;
}

// ---------------------------------------------------------------- 自定义一票否决

/**
 * 抽屉里那一段文本 → 规则数组。约定（写在 placeholder 里，用户看得到）：
 *   必须有：ToB 销售          → 简历里一个都没有 → 否决
 *   排除：外包|驻场|实习       → 出现任意一个 → 否决
 *   - 电商                    → 短横线开头等价于「排除」
 *   # 开头                     → 注释，不生效
 * 多个词用 | 、 ｜ , 分隔，任一命中即算该条命中。
 */
function parseVetoRules(text) {
  const rules = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\s*#.*$/, '').trim();
    if (!line) continue;
    let mode = 'require';
    let body = line;
    if (/^[-—!！]\s*/.test(body)) { mode = 'exclude'; body = body.replace(/^[-—!！]\s*/, ''); }
    const excludePrefix = body.match(/^(排除|不要|不接受|出现即否决|出现即否|否决|黑名单)\s*[:：]?\s*/);
    const requirePrefix = body.match(/^(必须包含|必须有|必须具备|必须|要求|白名单)\s*[:：]?\s*/);
    if (excludePrefix) { mode = 'exclude'; body = body.slice(excludePrefix[0].length); }
    else if (requirePrefix) { mode = 'require'; body = body.slice(requirePrefix[0].length); }
    const terms = body.split(/[|｜、,，/]/).map((s) => s.trim()).filter(Boolean);
    if (terms.length) rules.push({ mode, terms, raw: line });
  }
  return rules;
}

/** 自定义否决：用户显式写的规则，优先级最高，关键词契合度也抵不掉 */
function checkCustomVeto(resume, rules) {
  for (const r of rules || []) {
    const hit = r.terms.filter((t) => matchKeyword(resume.raw, t));
    if (r.mode === 'require' && hit.length === 0) {
      return { vetoed: true, reason: `自定义否决「${r.raw}」：简历未出现 ${r.terms.join('/')}` };
    }
    if (r.mode === 'exclude' && hit.length) {
      return { vetoed: true, reason: `自定义否决「${r.raw}」：简历出现 ${hit.join('/')}` };
    }
  }
  return { vetoed: false, reason: '' };
}

// ---------------------------------------------------------------- 解析：JD

function parseJd(text, type) {
  const raw = String(text || '');
  const L = lexOf(type);
  const jd = {
    raw,
    type,
    minYears: null,
    maxYears: null,
    minMgmtYears: null,
    minDegree: 'unknown',
    requireFullTime: false,
    techs: [],
    industries: [],
    duties: [],
    empty: raw.trim().length === 0,
  };
  if (jd.empty) return jd;

  // 工作年限：3-5年 / 5年以上 / 经验：3年 / 3年及以上
  let m = raw.match(/(\d{1,2})\s*[-~到至—]\s*(\d{1,2})\s*年/) || raw.match(/(\d{1,2})\s*年\s*(?:以上|及以上)/) || raw.match(/(?:经验|年限)\s*[:：]?\s*(\d{1,2})\s*年/);
  if (m) {
    jd.minYears = +m[1];
    if (m[2]) jd.maxYears = +m[2];
  }

  // 团队管理年限：「3 年以上团队管理经验」「管理经验 5 年」——单独一条，方便关键词达标时定向放行
  const mg = raw.match(/(\d{1,2})\s*年\s*(?:以上|及以上)?\s*(?:的)?\s*(?:团队|人员|销售团队|团队人员)?管理经验/)
    || raw.match(/管理经验\s*[:：]?\s*(\d{1,2})\s*年/);
  if (mg) jd.minMgmtYears = +mg[1];

  // 学历要求：只在「硬性要求」语境下计入，排除「硕士优先/本科及以上加分」这类软性表述
  const sentences = raw.split(/[\n。；;]/).filter((s) => /博士|硕士|研究生|本科|大专|专科/.test(s)
    && !/优先|加分|更佳|优先录取|优先考虑/i.test(s));
  const pool = sentences.join(' ');
  if (/博士|phd/i.test(pool)) jd.minDegree = 'phd';
  else if (/硕士|研究生/.test(pool)) jd.minDegree = 'master';
  else if (/统招本科|本科及以上|本科以上|全日制本科|本科/.test(pool)) jd.minDegree = 'bachelor';
  else if (/大专|专科/.test(pool)) jd.minDegree = 'college';

  jd.requireFullTime = /统招|全日制/.test(pool);

  // 「能力项」随岗位类型切换：技术岗取技术栈，销售岗取销售能力项
  jd.techs = hitsOf(raw, L.skills);
  jd.industries = hitsOf(raw, INDUSTRY_TERMS);
  jd.duties = hitsOf(raw, L.duties);
  return jd;
}

// ---------------------------------------------------------------- 解析：简历

function parseDegree(text) {
  if (/博士|phd/i.test(text)) return 'phd';
  if (/硕士|研究生/.test(text)) return 'master';
  if (/本科|学士/.test(text)) return 'bachelor';
  if (/大专|专科/.test(text)) return 'college';
  return 'unknown';
}

/**
 * 从工作经历时间区间推算年限与全职重叠。
 * 支持：2019.03-2022.06 / 2019/03-2022/06 / 2019年3月-2022年6月 / 2019-2022 / 2019.03-至今
 */
function parseSpans(text) {
  const spans = [];
  const re = /(20\d{2})\s*[.\-\/年]\s*(\d{1,2})?\s*月?\s*(?:[-–—~至到]+)\s*(?:(20\d{2})\s*[.\-\/年]?\s*(\d{1,2})?\s*月?|至今|今|现在|present)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const y1 = +m[1];
    const mo1 = m[2] ? +m[2] : 1;
    let y2, mo2;
    if (m[3]) {
      y2 = +m[3];
      mo2 = m[4] ? +m[4] : 12;
    } else {
      const now = new Date();
      y2 = now.getFullYear();
      mo2 = now.getMonth() + 1;
    }
    if (y1 > y2 || (y1 === y2 && mo1 > mo2)) continue;
    spans.push({ y1, mo1, y2, mo2, s: y1 + (mo1 - 1) / 12, e: y2 + (mo2 - 1) / 12 });
  }
  return spans;
}

/**
 * 截取「工作经历」段落。
 * 必须单独切段：项目经历里的时间（如 2021.03-2021.12）必然落在某段全职工作区间内，
 * 混在一起做重叠检测会把正常简历误判成「时间线造假」。
 */
function sliceWorkSection(raw) {
  const lines = String(raw || '').split('\n');
  const starts = ['工作经历', '工作经验', '任职经历', '职业经历', 'Employment', 'employment', 'Work Experience'];
  const ends = ['项目经历', '项目经验', '教育背景', '教育经历', '专业技能', '技能清单', '自我评价', '开源', '技能'];
  // 去掉【】/括号/冒号/空白后判断是否就是标题本身
  const clean = (s) => String(s || '').replace(/[【】\[\]（）()：:\s]/g, '');
  const isTitle = (line, keys) => {
    const c = clean(line);
    return keys.some((k) => c === k || (c.startsWith(k) && c.length <= k.length + 2));
  };

  let sIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (isTitle(lines[i], starts)) { sIdx = i; break; }
  }
  // 找不到独立标题行（简历未按章节排版）→ 返回空，重叠检测即跳过（否决从严）
  if (sIdx < 0) return '';

  let eIdx = lines.length;
  for (let i = sIdx + 1; i < lines.length; i++) {
    if (isTitle(lines[i], ends)) { eIdx = i; break; }
  }
  return lines.slice(sIdx + 1, eIdx).join('\n');
}

/** 两段全职经历重叠超过 6 个月 → 疑似时间线造假 */
function findOverlap(spans) {
  const sorted = [...spans].sort((a, b) => a.s - b.s);
  for (let i = 0; i < sorted.length - 1; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const ov = Math.min(sorted[i].e, sorted[j].e) - Math.max(sorted[i].s, sorted[j].s);
      if (ov > 0.5) return { months: Math.round(ov * 12) };
    }
  }
  return null;
}

function parseResume(text, type) {
  const raw = String(text || '');
  const L = lexOf(type);
  const r = {
    raw,
    length: raw.length,
    degree: parseDegree(raw),
    nonFullTime: /非全日制|成人教育|自考|函授|网络教育|电大|在职学历/.test(raw),
    years: null,
    yearsExplicit: false,
    workSection: '',
    spans: [],
    allSpans: [],
    overlap: null,
    techs: [],
    legacyTechs: [],
    depth: 0,
    industries: [],
    duties: [],
    senior: false,
    scale: 0,
    lead: false,
    participateOnly: false,
    quant: 0,
    solve: 0,
    learnOss: 0,
    learnFrontier: 0,
    learnPaper: 0,
    learnTransfer: false,
    collab: 0,
    push: false,
    leadership: false,
    fire: 0,
    parallel: false,
    review: false,
    blame: false,
    projectBlocks: 0,
    structured: false,
  };

  r.workSection = sliceWorkSection(raw);
  r.spans = parseSpans(r.workSection); // 只保留全职工作经历区间
  r.allSpans = parseSpans(raw);
  r.overlap = findOverlap(r.spans);

  // 工作年限：显式声明 > 工作经历跨度 > 全文跨度
  const spanYearsOf = (spans) => {
    if (!spans.length) return null;
    const s = Math.min(...spans.map((x) => x.s));
    const e = Math.max(...spans.map((x) => x.e));
    const span = e - s;
    return span > 0 && span < 45 ? Math.round(span * 10) / 10 : null;
  };
  let m = raw.match(/(?:工作年限|工作经验|经验)\s*[:：]?\s*(\d{1,2})\s*年/) || raw.match(/(\d{1,2})\s*年\s*(?:以上)?\s*(?:工作)?\s*经验/);
  if (m) {
    r.years = +m[1];
    r.yearsExplicit = true;
  } else {
    r.years = spanYearsOf(r.spans) ?? spanYearsOf(r.allSpans);
  }

  // 「求职意向：销售总监」不代表他已经是总监 → 检测职级/资历时必须剔除意向行
  const bodyText = raw
    .split('\n')
    .filter((l) => !/求职意向|期望职位|期望岗位|目标岗位|应聘岗位|意向岗位|期望薪资/.test(l))
    .join('\n');
  // 「教育经历」「教育背景」是章节标题，不是行业（否则人人都命中「教育」行业）
  const industryText = bodyText.replace(/教育经历|教育背景|教育情况/g, '');

  // 能力项与全部证据信号都按岗位类型取词
  r.techs = hitsOf(raw, L.skills);
  r.legacyTechs = type === 'tech' ? hitsOf(raw, LEGACY_TERMS) : [];
  r.depth = countHits(bodyText, L.depth);
  r.industries = hitsOf(industryText, INDUSTRY_TERMS);
  r.duties = hitsOf(bodyText, L.duties);
  r.senior = countHits(bodyText, L.senior) > 0;

  r.scale = countHits(raw, L.scale);
  r.lead = countHits(raw, L.lead) > 0;
  r.participateOnly = r.lead === false && countHits(raw, PARTICIPATE_TERMS) > 0;
  r.quant = countHits(raw, L.quant);
  r.solve = countHits(raw, L.solve);

  r.learnOss = countHits(raw, L.learn.oss);
  r.learnFrontier = countHits(raw, L.learn.frontier);
  r.learnPaper = countHits(raw, L.learn.paper);
  r.learnTransfer = countHits(raw, L.learn.transfer) > 0;

  r.collab = countHits(raw, L.collab);
  r.push = countHits(raw, L.push) > 0;
  r.leadership = countHits(raw, L.leadership) > 0;

  r.fire = countHits(raw, L.fire);
  r.parallel = countHits(raw, L.parallel) > 0;
  r.review = countHits(raw, L.review) > 0;
  r.blame = countHits(raw, BLAME_TERMS) > 0;

  // 项目段落数（有「项目经历」或编号段落）
  r.projectBlocks = (raw.match(/项目(经历|经验|描述)/g) || []).length
    + (raw.match(/^\s*[（(]?\d{1,2}[)）]?[、.．]\s*\S/gm) || []).length;
  r.structured = /工作经历|项目经历|教育背景|技能|自我评价/.test(raw);
  return r;
}

// ---------------------------------------------------------------- Step 0：一票否决

/**
 * 否决从严：只在「JD 明确要求 + 候选人明确不满足」时才否决。
 * 技能原标准（统招专科及以下 / 非全日制）在无 JD 上下文时会误杀，故加 JD 前置条件。
 *
 * 两级否决：
 *   硬否决（造假、方向完全不对）—— 任何情况都不放行；
 *   软否决（学历、全日制、年限）—— 关键词契合度达标且用户开启了加分时放行，降级为扣分说明。
 */
function checkVeto(resume, jd, { waiveYears = false } = {}) {
  const type = jd.type || DEFAULT_JOB_TYPE;
  const soft = [];
  const hard = [];
  const waived = [];

  // 1) 学历：JD 明确要求且候选人明确低于 —— 学历不参与关键词放行
  if (jd.minDegree !== 'unknown' && resume.degree !== 'unknown') {
    if (DEGREE_RANK[resume.degree] < DEGREE_RANK[jd.minDegree]) {
      soft.push(`学历不达 JD 要求（要求${DEGREE_LABEL[jd.minDegree]}，简历为${DEGREE_LABEL[resume.degree]}）`);
    }
    if (jd.requireFullTime && resume.nonFullTime) {
      soft.push('JD 要求全日制/统招，简历显示非全日制学历');
    }
  }

  // 2) 工作年限：低于 JD 下限的 50%。
  //    关键词达标且年限已达到要求 60% 时放行（业务口径：宁可放进人工看，也不漏掉高度对口的人）
  if (jd.minYears && resume.years != null && resume.years < jd.minYears * 0.5) {
    const reason = `工作年限严重不足（JD 要求 ${jd.minYears} 年，简历约 ${resume.years} 年）`;
    if (waiveYears) waived.push(reason);
    else soft.push(reason);
  }

  // 3) 专业方向完全不匹配
  if (type === 'tech') {
    // 技术岗：JD 写了技术词，且简历与 JD 无任何交集
    if (jd.techs.length >= 2 && resume.techs.length > 0) {
      const inter = jd.techs.filter((t) => resume.techs.includes(t));
      if (inter.length === 0) {
        hard.push(`核心技术栈与 JD 完全不匹配（JD：${jd.techs.slice(0, 5).join('/')}；简历：${resume.techs.slice(0, 5).join('/')}）`);
      }
    }
  } else {
    // 非技术岗：JD 要本领域能力，而简历里连本领域核心词都凑不满 2 个 → 方向完全不对
    const core = lexOf(type).core || [];
    if (jd.techs.length >= 2 && core.length) {
      const hit = countHits(resume.raw, core);
      if (hit < 2) {
        hard.push(`专业方向与岗位完全不匹配（本岗为${JOB_TYPE_LABEL[type] || type}方向，简历无相关经历）`);
      }
    }
  }

  // 4) 明显简历造假
  if (resume.overlap) {
    hard.push(`工作经历时间线重叠约 ${resume.overlap.months} 个月，疑似时间造假`);
  }
  const topTitle = /(首席架构师|cto|技术总监|研发副总裁|首席科学家)/i.test(resume.raw);
  if (topTitle && resume.years != null && resume.years < 5) {
    hard.push(`职级与年限严重不符（约 ${resume.years} 年经历却标注首席级头衔）`);
  }
  // 学制异常：仅在简历同时明确写出「入学/毕业」年份时才判定，
  // 否则工作经历里的 2020-2022 这类区间会被误当成学制，造成误杀。
  const enroll = resume.raw.match(/入学(?:时间|年月)?[^\d]{0,6}(20\d{2})/);
  const grad = resume.raw.match(/毕业(?:时间|年月)?[^\d]{0,6}(20\d{2})/);
  if (enroll && grad && /本科|学士/.test(resume.raw)) {
    const gap = +grad[1] - +enroll[1];
    if (gap > 0 && gap < 3) {
      hard.push(`学制异常（本科仅 ${gap} 年），疑似学历信息不实`);
    }
  }

  if (hard.length) return { vetoed: true, reason: hard[0], soft: false, waived: [] };
  if (soft.length) return { vetoed: true, reason: soft[0], soft: true, waived };
  return { vetoed: false, reason: '', soft: false, waived };
}

// ---------------------------------------------------------------- 各维度评级

function gradeBasic(resume, jd, opts = {}) {
  const notes = [];
  let pts = 0;

  if (resume.degree === 'unknown') {
    notes.push('简历未标明学历');
  } else if (jd.minDegree === 'unknown') {
    // JD 无要求：达标是应该的，不给加分；只有大专及以下才算短板。
    // 之前「本科 +1」叠加「年限超出 +1」直接凑够 A，把基本合格包装成了优势。
    if (DEGREE_RANK[resume.degree] < DEGREE_RANK.bachelor) pts -= 1;
    notes.push(`学历${DEGREE_LABEL[resume.degree]}（JD 未提要求，达标不计优势）`);
  } else if (DEGREE_RANK[resume.degree] > DEGREE_RANK[jd.minDegree]) {
    pts += 1;
    notes.push(`学历${DEGREE_LABEL[resume.degree]}，高于 JD 要求`);
  } else {
    notes.push(`学历${DEGREE_LABEL[resume.degree]}，满足 JD 要求`);
  }

  if (resume.years == null) {
    notes.push('工作年限无法识别');
  } else if (jd.minYears) {
    if (resume.years > jd.minYears) { pts += 1; notes.push(`约 ${resume.years} 年经验，超出 JD 要求`); }
    else if (resume.years >= jd.minYears - 2) { notes.push(`约 ${resume.years} 年经验，略低于 JD 要求`); }
    else { pts -= 1; notes.push(`约 ${resume.years} 年经验，低于 JD 要求 ${jd.minYears} 年`); }
  } else {
    if (resume.years >= 5) { pts += 1; notes.push(`约 ${resume.years} 年经验（JD 未提年限）`); }
    else if (resume.years >= 2) { notes.push(`约 ${resume.years} 年经验`); }
    else { pts -= 1; notes.push(`约 ${resume.years} 年经验，偏浅`); }
  }

  // 弹性规则：其他维度极突出时年限略低可放宽一级（这里用资历信号近似）
  if (resume.senior && pts < 0) pts += 1;

  let grade;
  if (pts >= 2) grade = 'A';
  else if (pts === 1) grade = 'B';
  else if (pts === 0) grade = 'C';
  else grade = 'D';

  // 门槛补偿：关键词契合度达标时，年限/学历上的缺口不再「一票压死」，本维提升一级
  if (opts.compensate) {
    const idx = 'ABCD'.indexOf(grade);
    if (idx > 0) {
      grade = 'ABCD'[idx - 1];
      notes.push(`关键词契合 ${opts.kwRate}% 已达门槛（${opts.gate}%），${opts.unmet.join('/')}缺口不作硬性淘汰，本维升一级`);
    }
  }

  return { grade, note: notes.join('；') + (notes.length ? '' : '基础信息不足，按保守等级'), rationale: notes.join('；') || '简历未提取到学历/年限信息，保守取 C' };
}

function gradeSkill(resume, jd, type) {
  const W = wordOf(type);
  const isTech = !type || type === 'tech' || type === 'general';
  const notes = [];
  let cov = 0;
  if (jd.techs.length) {
    const inter = jd.techs.filter((t) => resume.techs.includes(t));
    // JD 动辄列 20+ 项能力，用它当分母会让所有人都命中不足一半 → 分母封顶 12
    const denom = Math.min(jd.techs.length, 12);
    cov = Math.min(1, inter.length / denom);
    notes.push(`JD ${W.item}命中 ${inter.length}/${jd.techs.length}：${inter.slice(0, 6).join('/') || '无'}`);
  } else {
    // JD 未列能力项：按简历自身广度与深度判断
    cov = Math.min(1, resume.techs.length / 6);
    notes.push(`JD 未列${W.item}，简历命中 ${resume.techs.length} 项：${resume.techs.slice(0, 6).join('/') || '无'}`);
  }

  if (resume.depth > 0) notes.push(`${W.depth}信号 ${resume.depth} 处`);
  else notes.push(`无${W.depthShort}等深度信号`);

  let grade;
  if (cov >= 0.75 && resume.depth >= 1) grade = 'A';
  else if (cov >= 0.5) grade = 'B';
  else if (cov >= 0.25) grade = 'C';
  else if (cov > 0) grade = 'D';
  else grade = 'C'; // 双方都没提取到技术词 → 保守

  // 陷阱：罗列 10+ 项技术但没有深度信号 → 降级（仅技术岗适用）。
  // 销售/市场岗的能力项本就多且少写「源码级」这类深度词，套用会系统性误杀。
  if (isTech && resume.techs.length >= 10 && resume.depth === 0 && ['A', 'B', 'C'].includes(grade)) {
    const idx = 'ABCDE'.indexOf(grade);
    grade = 'ABCDE'[Math.min(4, idx + 1)];
    notes.push(`罗列 ${resume.techs.length} 项${W.item}但无深度信号，已降级`);
  }

  const advantage = [];
  const disadvantage = [];
  if (cov >= 0.5) advantage.push(`核心${W.item}与 JD 匹配度 ${Math.round(cov * 100)}%`);
  if (resume.depth > 0) advantage.push(`具备${W.depthShort}等深度信号`);
  if (cov < 0.5) disadvantage.push(`与 JD ${W.item}匹配有限（${Math.round(cov * 100)}%）`);
  if (resume.depth === 0) disadvantage.push(W.depthNeg);

  return {
    grade,
    note: notes.join('；'),
    rationale: notes.join('；'),
    advantage: advantage.join('；') || '无明显技术优势证据',
    disadvantage: disadvantage.join('；') || '技术面无明显短板',
  };
}

function gradeExperience(resume, jd, type, opts = {}) {
  const W = wordOf(type);
  const notes = [];
  let pts = 0;

  let industryMissed = false;
  if (jd.industries.length) {
    const inter = jd.industries.filter((t) => resume.industries.includes(t));
    if (inter.length) { pts += 1; notes.push(`行业匹配：${inter.slice(0, 3).join('/')}`); }
    // 行业零交集要真正扣分：之前只是「不加分」，钢材/外贸背景的人照样靠
    // 「总监级 + 带团队」拿到 A，跟行业完全吻合的候选人只差一档。
    else if (resume.industries.length) {
      industryMissed = true;
      pts -= 1;
      notes.push(`行业不匹配（JD：${jd.industries.slice(0, 3).join('/')}；简历：${resume.industries.slice(0, 3).join('/')}）`);
    } else notes.push(`未命中 JD 行业（JD：${jd.industries.slice(0, 3).join('/')}）`);
  } else if (resume.industries.length) {
    notes.push(`行业经历：${resume.industries.slice(0, 3).join('/')}（JD 未指定行业）`);
  } else {
    notes.push('未提取到行业信息');
  }

  if (jd.duties.length) {
    const inter = jd.duties.filter((t) => resume.duties.includes(t));
    if (inter.length) { pts += 1; notes.push(`工作重心与 JD 职责重叠：${inter.slice(0, 3).join('/')}`); }
    else notes.push('工作重心与 JD 职责无明显重叠');
  } else if (resume.duties.length) {
    notes.push(`工作重心：${resume.duties.slice(0, 3).join('/')}`);
  }

  if (resume.senior) { pts += 1; notes.push(`具备${W.senior}信号`); }
  if (resume.lead) { pts += 1; notes.push(`有${W.architect}的经历描述`); }

  // 管理年限是 JD 里常见的硬条件，但「没写带团队」不等于没有 → 只扣一档，不否决
  if (jd.minMgmtYears) {
    if (resume.leadership) notes.push(`有${W.leadership}信号（JD 要求 ${jd.minMgmtYears} 年管理经验）`);
    else if (opts.compensateMgmt) {
      notes.push(`JD 要求 ${jd.minMgmtYears} 年团队管理经验，简历未见管理信号；关键词契合 ${opts.kwRate}% 达标，不因此降档`);
    } else {
      pts -= 1;
      notes.push(`JD 要求 ${jd.minMgmtYears} 年团队管理经验，简历未见管理信号`);
    }
  }

  // 弹性：JD/简历信息都缺时按资历保守给分
  if (!jd.industries.length && !jd.duties.length && pts === 0 && resume.spans.length >= 2) {
    notes.push('JD 信息有限，按经历连续性保守评定');
  }

  let grade;
  if (pts >= 3) grade = 'A';
  else if (pts === 2) grade = 'B';
  else if (pts === 1) grade = 'C';
  else grade = 'C';

  // 行业完全不搭的人，靠资历/管理信号堆到 A 是失真的 → 本维封顶 C
  if (industryMissed && (grade === 'A' || grade === 'B')) {
    grade = 'C';
    notes.push('行业不匹配，本维最高只能给到 C');
  }

  const advantage = [];
  const disadvantage = [];
  if (resume.industries.length && !industryMissed) advantage.push(`行业经历：${resume.industries.slice(0, 3).join('/')}`);
  if (resume.senior) advantage.push(`有${W.senior}层面的信号`);
  if (resume.lead) advantage.push(`描述以「${W.architect}」为主`);
  if (resume.participateOnly) disadvantage.push('角色描述以「参与/协助」为主，主导性弱');
  if (!resume.industries.length) disadvantage.push('行业/业务背景不清晰');
  if (industryMissed) disadvantage.push(`行业经历与 JD 无交集（简历：${resume.industries.slice(0, 3).join('/')}）`);
  if (!resume.senior) disadvantage.push(`未见${W.senior}信号`);

  return {
    grade,
    note: notes.join('；'),
    rationale: notes.join('；') || '经历信息不足，保守取 C',
    advantage: advantage.join('；') || '经历描述无突出优势',
    disadvantage: disadvantage.join('；') || '经历无明显短板',
  };
}

function gradeProject(resume, type) {
  const W = wordOf(type);
  const notes = [];
  let pts = 0;
  if (resume.scale) { pts += 1; notes.push(`${W.scale}信号：${resume.scale} 处`); }
  if (resume.lead) { pts += 1; notes.push(`有${W.architect}`); }
  if (resume.quant) { pts += 1; notes.push(`成果量化 ${resume.quant} 处`); }
  if (resume.solve) { pts += 1; notes.push(`${W.solve}信号 ${resume.solve} 处`); }
  if (!resume.projectBlocks && !resume.scale) notes.push('未识别出独立项目段落');

  let grade;
  // 销售简历几乎必然出现「带领团队 + 业绩数字」，只靠这些通用信号就能拿 A 太松；
  // A 级要求同时具备规模与量化实证。
  if (pts >= 3 && resume.scale > 0 && resume.quant > 0) grade = 'A';
  else if (pts >= 2) grade = 'B';
  else grade = 'C'; // 信息不足 → 保守 C（技能要求：简略简历选保守等级）

  const advantage = [];
  const disadvantage = [];
  if (resume.scale) advantage.push(`有${W.scale}层面的实证`);
  if (resume.lead) advantage.push(`担任${W.architect}`);
  if (resume.quant) advantage.push('成果有量化指标');
  if (resume.solve) advantage.push(`有${W.solve}记录`);
  if (!resume.scale) disadvantage.push(`缺少${W.scale}指标`);
  if (!resume.quant) disadvantage.push('成果描述缺少量化数据');
  if (resume.participateOnly) disadvantage.push('项目角色偏参与，边缘化风险');

  return {
    grade,
    note: notes.join('；') || '无项目证据，保守取 C',
    rationale: notes.join('；') || '项目信息不足，保守取 C',
    advantage: advantage.join('；') || '项目描述无突出亮点',
    disadvantage: disadvantage.join('；') || '项目无明显短板',
  };
}

function gradeLearning(resume, type) {
  const isTech = !type || type === 'tech' || type === 'general';
  const ossLabel = isTech ? '开源/博客等' : (type === 'sales' ? '方法论/销售 SOP 等' : '方法论/内容体系等');
  const paperLabel = isTech ? '论文/专利' : '行业分享/白皮书';
  const frontierLabel = isTech ? '前沿技术' : '行业趋势与前沿';

  const notes = [];
  let pts = 0;
  if (resume.learnOss) { pts += 1; notes.push(`自主产出 ${resume.learnOss} 处（${ossLabel}）`); }
  if (resume.learnFrontier) { pts += 1; notes.push(`关注${frontierLabel} ${resume.learnFrontier} 处`); }
  if (resume.learnPaper) { pts += 1; notes.push(`${paperLabel} ${resume.learnPaper} 处`); }
  if (resume.learnTransfer) { pts += 1; notes.push('有跨领域/自学转型经历'); }

  let grade;
  if (pts >= 3) grade = 'A';
  else if (pts === 2) grade = 'B';
  // 原来 pts===1 就给 B：一处「方法论/SOP」字眼不足以说明学习敏锐度，降为 C
  else if (resume.legacyTechs.length && resume.techs.length <= 3) { grade = 'D'; notes.push(`技术栈偏陈旧（${resume.legacyTechs.slice(0, 3).join('/')}）`); }
  else grade = 'C';

  return {
    grade,
    note: notes.join('；') || '无明显学习信号，专业面稳定',
    rationale: notes.join('；') || '未提取到学习/产出信号，保守取 C',
    advantage: notes.slice(0, 2).join('；') || '专业面稳定无落后迹象',
    disadvantage: notes.length ? '' : `缺少${isTech ? '开源、博客、论文' : '方法论沉淀、行业输出'}等自主学习证据`,
  };
}

function gradeCommunication(resume, type) {
  const W = wordOf(type);
  const notes = [];
  let pts = 0;
  if (resume.collab) { pts += 1; notes.push(`协作信号 ${resume.collab} 处`); }
  if (resume.push) { pts += 1; notes.push('描述以「推动/协调」为主，主动性较强'); }
  if (resume.leadership) { pts += 1; notes.push(`有${W.leadership}等领导力信号`); }
  // 「结构清晰」只作记录、不计分：OCR 出来的简历几乎都分段规范，计了就等于白送一分
  if (resume.structured) notes.push('简历结构清晰、分段规范');

  let grade;
  if (pts >= 3) grade = 'A';
  else if (pts === 2) grade = 'B';
  else if (pts === 1) grade = 'C';
  else grade = 'C';

  return {
    grade,
    note: notes.join('；') || '协作信息不足，保守取 C',
    rationale: notes.join('；') || '未提取到协作信号，保守取 C',
    advantage: notes.slice(0, 2).join('；') || '无明显协作亮点',
    disadvantage: resume.collab ? '' : '缺少跨角色协作与推动经历的描述',
  };
}

function gradeResilience(resume, type) {
  const W = wordOf(type);
  const notes = [];
  let pts = 0;
  if (resume.fire) { pts += 1; notes.push(`${W.fire}信号 ${resume.fire} 处`); }
  if (resume.parallel) { pts += 1; notes.push('有并行推进多线任务的时间管理痕迹'); }
  if (resume.review) { pts += 1; notes.push('有复盘/改进的归因习惯'); }
  if (resume.blame) { pts -= 2; notes.push('困难描述归因外部化'); }

  // 原来 pts>=2 即 A：一处「承压」+ 一处「复盘」就满分，门槛过低
  let grade;
  if (pts >= 3) grade = 'A';
  else if (pts === 2) grade = 'B';
  else if (pts < 0) grade = 'D'; // 归因外部化才算短板
  else grade = 'C'; // 0 或 1 处信号：无证据保守取 C，不是负面

  return {
    grade,
    note: notes.join('；') || '无明显抗压信号也无短板',
    rationale: notes.join('；') || '未提取到抗压证据，保守取 C',
    advantage: notes.filter((n) => !/归因外部/.test(n)).slice(0, 2).join('；') || '无明显抗压亮点',
    disadvantage: resume.blame ? '困难与延期归因外部，缺少主动解决痕迹' : `缺少${W.fire}/并行/复盘等抗压证据`,
  };
}

// ---------------------------------------------------------------- 置信度

/** 1~5，反映简历信息充分程度（不是能力评价） */
function calcConfidence(resume) {
  let c = 3;
  if (resume.degree !== 'unknown') c += 1;
  if (resume.years != null) c += 1;
  if (resume.techs.length) c += 1;
  if (resume.quant >= 2 || resume.scale >= 2) c += 1;
  if (resume.length < 300) c -= 2;
  else if (resume.length < 600) c -= 1;
  if (resume.structured) c += 1;
  if (resume.projectBlocks === 0 && resume.scale === 0) c -= 1;
  return Math.max(1, Math.min(5, Math.round(c)));
}

/** 总分 → 等级。阈值默认取技能标准（A≥90 / B≥70 / C≥50），可被配置覆盖 */
function gradeOf(score, thresholds) {
  const t = { A: 90, B: 70, C: 50, ...(thresholds || {}) };
  if (score >= t.A) return 'A';
  if (score >= t.B) return 'B';
  if (score >= t.C) return 'C';
  return 'D';
}

// ---------------------------------------------------------------- 主入口

/**
 * 单岗位评分：与 resume-analyzer 的加权公式一致，额外叠加「关键词契合度」加分。
 * 返回结构与原 LlmClient.scoreSingle 保持兼容，替换时无需改动调用方。
 *
 * 关键词相关的入参既可以直接平铺（keywords/kwGate/kwBonus/vetoRules），
 * 也可以整块传 position，调用方不用拆包。
 */
function scoreResume({ resumeText, jdText, jobName, thresholds, jobType, keywords, kwGate, kwBonus, kwPenalty, kwFloor, vetoRules, industryVeto, position, hardFilter, scoringConfig }) {
  const src = position || {};
  const rawType = jobType ?? src.jobType;
  const jdSource = jdText ?? src.jdText ?? '';
  const type = JOB_TYPES.includes(rawType) ? rawType : DEFAULT_JOB_TYPE;
  const resume = parseResume(resumeText, type);
  const jd = parseJd(jdSource, type);

  // 有效维度集来自 config.scoringConfig（两层权重 + 停用 + 自定义维度）。
  // 提前解析，让被否决的分支也能记录配置版本；缺配置时回退到技能默认的七维扁平权重。
  const scoring = resolveScoring(scoringConfig);
  const params = keywordParams({
    kwGate: kwGate ?? src.kwGate,
    kwBonus: kwBonus ?? src.kwBonus,
    kwPenalty: kwPenalty ?? src.kwPenalty,
    kwFloor: kwFloor ?? src.kwFloor,
  });
  const kw = keywordFitOf(resume, keywords ?? src.keywords ?? [], jd);
  const bonus = keywordBonus(kw.rate, params.gate, params.maxBonus);
  const penalty = keywordPenalty(kw.rate, params.gate, params.maxPenalty);
  const unmet = unmetOf(resume, jd);
  const mgmtGap = unmet.includes('管理年限');
  const yearsGap = unmet.includes('年限');
  // 年限放行要有下限：达到 JD 要求的 60% 才值得交给人工看
  const yearsRatio = (jd.minYears && resume.years != null) ? resume.years / jd.minYears : 1;
  const waiveYears = bonus > 0 && yearsGap && yearsRatio >= 0.6;
  const compensateMgmt = bonus > 0 && mgmtGap;

  // 行业一票否决（逐岗位开关）：岗位关键词「一个都没命中」→ 直接淘汰。
  // 判据从「命中率低于领域下限」改成「命中数为 0」：关键词是招聘者填的加分画像，
  // 措辞和简历不可能完全一致（画像写「教育行业」，简历写「教育」「高校」「K12」），
  // 按比例卡会把明明有对口行业经验的人误杀。只有一条都不沾才算真正跨行。
  // 岗位没配关键词（kw.total=0）时不否决，避免裸 JD 岗位被误伤。
  const industryVetoOn = !!(industryVeto ?? src.industryVeto);
  let industryVetoHit = null;
  if (industryVetoOn && kw.total > 0 && kw.matched.length === 0) {
    const pool = (keywords ?? src.keywords ?? []).map((k) => String(k || '').split(/[|｜]/)[0].trim()).filter(Boolean);
    industryVetoHit = `无对口行业经验：岗位关键词（${pool.slice(0, 6).join('/') || '未配置'}）一个都未命中，本岗位已开启行业一票否决`;
  }

  // 硬门槛筛选：最高优先级，绝对淘汰、不受关键词放行影响。
  // 配置已由调用方处理「全局覆盖岗位」，这里只认最终生效的那一份。
  // genderBadge 由 resume.js 挂在 hardFilter 上（浏览器只读抓取的角标），必须透传给判定，
  // 否则性别门槛在全文评分时会因「读不到」一律放行而形同虚设。
  const effHardFilter = hardFilter ?? src.hardFilter;
  const hard = checkHardFilter(resumeText, effHardFilter, {
    genderBadge: (effHardFilter && effHardFilter.genderBadge) || '',
  });
  const custom = checkCustomVeto(resume, parseVetoRules(vetoRules ?? src.vetoRules ?? ''));
  const veto = hard.filtered
    ? { vetoed: true, reason: hard.reason, soft: false, waived: [], hardFilter: true }
    : custom.vetoed
      ? { vetoed: true, reason: custom.reason, soft: false, waived: [] }
      : industryVetoHit
        ? { vetoed: true, reason: industryVetoHit, soft: false, waived: [], industry: true }
        : checkVeto(resume, jd, { waiveYears });

  const keyword = {
    rate: kw.rate,
    matched: kw.matched,
    missed: kw.missed,
    total: kw.total,
    fromJd: kw.fromJd,
    gate: params.gate,
    maxBonus: params.maxBonus,
    bonus,
    penalty,
    maxPenalty: params.maxPenalty,
    floor: params.floor,
    // 契合度低于地板：领域完全不搭，进不了 A/B（封顶 C）
    belowFloor: kw.total > 0 && kw.rate < params.floor,
    reliefApplied: (waiveYears || compensateMgmt) && !veto.vetoed,
    waivedYears: waiveYears && !veto.vetoed,
    compensatedMgmt: compensateMgmt && !veto.vetoed,
  };

  if (veto.vetoed) {
    return {
      jobName: jobName || '',
      jobType: type,
      vetoed: true,
      veto_reason: veto.reason,
      total_score: 0,
      weighted_score: 0,
      grade: 'D',
      dimensions: null,
      highlights: [],
      gaps: [veto.reason],
      confidence: 5,
      reason: veto.reason,
      keyword,
      hardFilter: veto.hardFilter ? hard : null,
      scoringVersion: scoring.version,
    };
  }

  const dims = {
    basic_fit: gradeBasic(resume, jd, { compensate: waiveYears, kwRate: kw.rate, gate: params.gate, unmet }),
    skill_match: gradeSkill(resume, jd, type),
    experience_match: gradeExperience(resume, jd, type, { compensateMgmt, kwRate: kw.rate }),
    project_evidence: gradeProject(resume, type),
    learning_agility: gradeLearning(resume, type),
    communication: gradeCommunication(resume, type),
    resilience: gradeResilience(resume, type),
  };

  // 自定义维度按行为证据/关键词规则打分，不替换内置七维的判定逻辑。
  for (const k of Object.keys(scoring.customDefs)) {
    dims[k] = gradeCustomDimension(resume.raw, scoring.customDefs[k]);
  }

  let weighted = 0;
  for (const k of scoring.keys) weighted += GRADE_SCORE[dims[k].grade] * scoring.weights[k];

  // 加分/扣分叠加后封顶 100、下限 0，避免关键词把分数算飞
  let total = Math.max(0, Math.min(100, Math.round(weighted) + bonus - penalty));

  // 领域地板：契合度低于下限的人最高只能到 B，不给进 A。
  // 关键词是招聘者填的加分画像，措辞常和简历不一致（画像写「教育行业」，简历写
  // 「教育」「高校」「K12」），所以低命中只压一档（A→B），不再直接压到 C：
  // 真正的跨行由上面「一个都没命中」的行业否决兜底。
  const t = { A: 90, B: 70, C: 50, ...(thresholds || {}) };
  let floored = false;
  if (keyword.belowFloor && total >= t.A) {
    total = t.A - 1;
    floored = true;
  }
  const grade = gradeOf(total, thresholds);

  const highlights = [];
  const gaps = [];
  for (const k of scoring.keys) {
    const d = dims[k];
    const label = scoring.labels[k] + (scoring.softKeys.has(k) ? '（软信号）' : '');
    if (['A', 'B'].includes(d.grade) && d.advantage) highlights.push(`${label}（${d.grade}）：${d.advantage}`);
    if (['D', 'E'].includes(d.grade) && d.disadvantage) gaps.push(`${label}（${d.grade}）：${d.disadvantage}`);
  }
  // 亮点不足时用 C 级的优势补足，保证报告有内容
  if (highlights.length < 2) {
    for (const k of scoring.keys) {
      const d = dims[k];
      if (d.grade === 'C' && d.advantage && highlights.length < 3) highlights.push(`${scoring.labels[k]}：${d.advantage}`);
    }
  }
  if (gaps.length < 2) {
    for (const k of scoring.keys) {
      const d = dims[k];
      if (d.grade === 'C' && d.disadvantage && gaps.length < 3) gaps.push(`${scoring.labels[k]}：${d.disadvantage}`);
    }
  }
  // 共性风险信号
  if (resume.blame) gaps.push('抗压：困难描述存在归因外部化倾向');
  if (resume.techs.length >= 10 && resume.depth === 0) gaps.push(`专业技能：${wordOf(type).item}罗列过多但无深度信号`);

  // 关键词契合度既是加分项也要说清「加了什么、放了什么」
  if (bonus > 0) {
    highlights.unshift(`关键词契合度 ${kw.rate}%（命中 ${kw.matched.length}/${kw.total}：${kw.matched.slice(0, 5).join('/') || '无'}），总分 +${bonus}`);
  }
  if (veto.waived.length) {
    gaps.push(`年限门槛放行：${veto.waived.join('；')}（关键词契合 ${kw.rate}% ≥ ${params.gate}% 且已达要求 60%，交人工判断）`);
  }
  if (keyword.compensatedMgmt) {
    gaps.push(`管理经验缺口未按硬门槛处理（JD 要求 ${jd.minMgmtYears} 年管理经验，简历未见），关键词契合 ${kw.rate}% 达标`);
  }
  if (kw.rate < params.gate && kw.total) {
    const tail = `（缺：${kw.missed.slice(0, 5).join('/')}）`;
    gaps.unshift(penalty > 0
      ? `关键词契合度 ${kw.rate}% 未达门槛 ${params.gate}%，总分 -${penalty}${tail}`
      : `关键词契合度 ${kw.rate}% 未达门槛 ${params.gate}%，未加分${tail}`);
  }
  if (floored) {
    gaps.unshift(`关键词契合度 ${kw.rate}% 低于下限 ${params.floor}%，领域不相关，等级封顶 C（原始 ${Math.round(weighted) + bonus} 分）`);
  }

  const dimensions = {};
  for (const k of scoring.keys) {
    dimensions[k] = {
      grade: dims[k].grade,
      score: GRADE_SCORE[dims[k].grade],
      note: dims[k].note,
      rationale: dims[k].rationale,
      weight: scoring.weights[k],
      ...(dims[k].lowConfidence ? { lowConfidence: true } : {}),
    };
  }

  const reason = scoring.keys.map((k) => `${scoring.labels[k]}=${dims[k].grade}`).join(' ')
    + ` 关键词=${kw.rate}%${bonus ? `(+${bonus})` : ''}${penalty ? `(-${penalty})` : ''}${floored ? '(封顶C)' : ''}`;

  return {
    jobName: jobName || '',
    jobType: type,
    vetoed: false,
    veto_reason: '',
    total_score: total,
    weighted_score: Math.round(weighted),
    grade,
    dimensions,
    highlights: highlights.slice(0, 5),
    gaps: gaps.slice(0, 5),
    confidence: calcConfidence(resume),
    reason,
    keyword,
    // 配置版本随报告落库：改过权重或维度后，历史分数不可直接与新结果横向比较。
    scoringVersion: scoring.version,
  };
}

/** 多岗位横向对比：复用同一套口径，保证同一简历跨岗位标准一致 */
function scoreMultiple({ resumeText, positions, thresholds, scoringConfig }) {
  const results = (positions || []).map((p) => {
    const r = scoreResume({
      resumeText,
      jdText: p.jdText || '',
      jobName: p.jobName,
      thresholds,
      jobType: p.jobType,
      keywords: p.keywords,
      kwGate: p.kwGate,
      kwBonus: p.kwBonus,
      kwPenalty: p.kwPenalty,
      kwFloor: p.kwFloor,
      vetoRules: p.vetoRules,
      industryVeto: p.industryVeto,
      // 横向对比沿用同一套评分配置，保证同一简历跨岗位标准一致。
      scoringConfig,
    });
    return {
      jobId: p.jobId || '',
      jobName: p.jobName || '',
      jobType: r.jobType,
      vetoed: r.vetoed,
      veto_reason: r.veto_reason,
      total_score: r.total_score,
      grade: r.grade,
      reason: r.reason,
      kw_rate: r.keyword?.rate ?? 0,
      kw_bonus: r.keyword?.bonus ?? 0,
    };
  });
  const t = { A: 90, B: 70, C: 50, ...(thresholds || {}) };
  const eligible = results.filter((r) => !r.vetoed && r.total_score >= t.B);
  const best = eligible.length ? [...eligible].sort((a, b) => b.total_score - a.total_score)[0] : null;
  return {
    position_results: results,
    recommended_position: best ? best.jobName : null,
    reason: best ? `最高分 ${best.jobName}（${best.total_score} 分）` : '无可推荐岗位',
  };
}

/**
 * 对话阶段判断（原为 LLM 调用点 1）。
 * 规则优先：附件简历 > 我方已做过评估动作 > 候选人首句寒暄 > 其余判 unclear。
 */
function classifyStage({ transcript, hasAttachmentResume, lastSpeaker }) {
  const text = String(transcript || '');

  // 已出现附件简历卡片 → 进入「已收到简历」阶段
  if (hasAttachmentResume) {
    return { stage: 'received', confidence: 0.95, reason: '检测到附件简历卡片' };
  }

  // 我方已发出过评估动作（求简历/不合适等）→ 说明不是首次接触
  const selfLines = text.split('\n').filter((l) => l.startsWith('我方'));
  const actedBefore = selfLines.some((l) => /求简历|不合适|简历|面试|方便发/.test(l));
  if (actedBefore) {
    return { stage: 'chat', confidence: 0.8, reason: '我方此前已做过评估动作，视为已进入沟通阶段' };
  }

  // 候选人最后发言且内容属于打招呼/投递类短句
  const candLines = text.split('\n').filter((l) => l.startsWith('候选人')).map((l) => l.replace(/^候选人：/, ''));
  const lastCand = candLines[candLines.length - 1] || '';
  const isGreeting = /^(你好|您好|hi|hello|在吗|打扰|我是|求职|应聘|boss你好|感兴趣|想应聘|投递)/i.test(lastCand.trim())
    && lastCand.trim().length <= 60;
  if (lastSpeaker === '候选人' && isGreeting) {
    return { stage: 'first', confidence: 0.85, reason: '候选人首条招呼/投递信息，且我方未做过动作' };
  }

  // 明显是寒暄答疑
  if (/谢谢|好的|收到|明白|可以的|没问题|稍等|方便的话|什么时候/i.test(lastCand) && lastCand.length <= 40) {
    return { stage: 'chat', confidence: 0.75, reason: '短回复，判定为日常沟通' };
  }

  // 有多轮往来但无法归类
  if (candLines.length >= 2) {
    return { stage: 'chat', confidence: 0.6, reason: '存在多轮往来，非首次接触' };
  }

  return { stage: 'unclear', confidence: 0.3, reason: '信息不足，无法可靠判断阶段' };
}

module.exports = {
  GRADE_SCORE,
  WEIGHTS,
  DIMS,
  DIM_LABEL,
  SKILL_THRESHOLDS,
  HARD_DEGREES,
  HARD_DEGREE_LABEL,
  HARD_YEAR_RANGES,
  HARD_YEAR_LABEL,
  HARD_SCHOOLS,
  HARD_SCHOOL_LABEL,
  HARD_GENDERS,
  HARD_GENDER_LABEL,
  HARD_JOB_HOPS,
  HARD_JOB_HOP_LABEL,
  DEFAULT_EVIDENCE_WORDS,
  DEFAULT_EXCLUDE_WORDS,
  checkHardFilter,
  resolveHardFilter,
  resolveScoring,
  gradeCustomDimension,
  extractSchoolTags,
  checkSchools,
  checkJobHop,
  parseEduSegment,
  educationSegments,
  yearInRanges,
  JOB_TYPES,
  JOB_TYPE_LABEL,
  DEFAULT_JOB_TYPE,
  KW_DEFAULTS,
  parseJd,
  parseResume,
  checkVeto,
  parseVetoRules,
  checkCustomVeto,
  keywordFitOf,
  keywordParams,
  keywordBonus,
  keywordPenalty,
  matchKeyword,
  hasTerm,
  hitsOf,
  calcConfidence,
  scoreResume,
  scoreSingle: scoreResume,
  scoreMultiple,
  classifyStage,
  gradeOf,
};
