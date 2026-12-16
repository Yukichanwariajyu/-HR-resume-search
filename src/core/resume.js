'use strict';
// 简历读取与两轮评分。
// 修掉原提示词的顺序倒置：第一轮用「投递岗位自身 JD」判定（而不是共享 JD），
// 第二轮才做跨岗位横向对比；只有第一轮落在 C 档时才触发第二轮。

// 简历评估改由本地规则引擎执行（resume-analyzer 技能的确定性实现），
// 不再依赖外部 LLM：离线可跑、结果可解释、同一份简历跨岗位口径一致。
const rubric = require('./resume-rubric');

class ResumeService {
  // 注意：不再接收 llm —— 评分与决策全部本地化
  constructor({ browser, store, guard, emit }) {
    this.browser = browser;
    this.store = store;
    this.guard = guard;
    this.emit = emit || (() => {});
  }

  /**
   * 第一轮：简历 vs 投递岗位 JD。
   * jobId/jobName 来自会话条目上的岗位标签（不是从消息文本里猜）。
   */
  async roundOne({ resumeText, position, thresholds, genderBadge = '' }) {
    const jdText = position.jdText
      || this.store.readJdCache(`${position.group}|${position.jobId}`)?.jdText
      || this.store.getConfig().sharedJd?.[position.group]
      || '';
    this.emit('log', { level: 'info', msg: `第一轮评分：${position.jobName || position.jobId}` });
    // 硬门槛：全局开关打开则覆盖岗位，否则用岗位自己的配置。
    // 性别角标由 pipeline 在简历面板打开期间只读抓取，随 filter 一起传给判定层。
    const cfg = this.store.getConfig();
    const hardFilter = rubric.resolveHardFilter(cfg.hardFilter, position.hardFilter);
    hardFilter.genderBadge = genderBadge;
    const r = rubric.scoreSingle({
      resumeText,
      jdText,
      jobName: position.jobName,
      thresholds,
      jobType: position.jobType,
      keywords: position.keywords,
      kwGate: position.kwGate,
      kwBonus: position.kwBonus,
      kwPenalty: position.kwPenalty,
      kwFloor: position.kwFloor,
      vetoRules: position.vetoRules,
      industryVeto: position.industryVeto,
      hardFilter,
      scoringConfig: cfg.scoringConfig,
    });
    r.hardFilterSource = hardFilter.source;
    r.matchedBy = position.jdText ? 'position_jd' : 'shared_jd';
    if (r.keyword) {
      const k = r.keyword;
      this.emit('log', {
        level: k.rate >= k.gate ? 'info' : 'warn',
        msg: `关键词契合度 ${k.rate}%（命中 ${k.matched.length}/${k.total}${k.fromJd ? '，取自 JD 能力项' : ''}）`
          + `｜门槛 ${k.gate}%｜加分 +${k.bonus}${k.reliefApplied ? '｜管理/年限缺口已按降级处理（未一票否决）' : ''}`,
      });
    }
    return r;
  }

  /**
   * 第二轮：跨岗位横向对比。
   * 修掉原提示词的「排除投递岗位自身缺唯一标识」问题——这里用 jobId 精确排除。
   */
  async roundTwo({ resumeText, appliedPosition, thresholds }) {
    const cfg = this.store.getConfig();
    const candidates = (cfg.positions || []).filter(
      (p) => p.inComparison && p.jobId !== appliedPosition.jobId
    );
    if (!candidates.length) {
      this.emit('log', { level: 'warn', msg: '没有可参与对比的其他岗位，跳过第二轮' });
      return { position_results: [], recommended_position: null, reason: '无可对比岗位' };
    }
    this.emit('log', { level: 'info', msg: `第二轮横向对比：${candidates.length} 个岗位` });
    const r = rubric.scoreMultiple({
      resumeText, positions: candidates, thresholds, scoringConfig: cfg.scoringConfig,
    });

    const recommended = r.recommended_position
      ? r.position_results.find(
          (x) => !x.vetoed && (x.jobName === r.recommended_position || x.jobId === r.recommended_position)
        )
      : null;
    return { ...r, recommended: recommended || null };
  }

  /**
   * 决策（纯代码，不让模型决定要不要淘汰）：
   *  一票否决       → 点「不合适」（否决优先于一切等级）
   *  A/B            → 点「求简历」
   *  C + 有更匹配岗  → 记录到跨岗位推荐列表，不做动作
   *  C + 无更匹配岗  → 记录到 C 级待人工筛选列表
   *  D              → 点「不合适」
   */
  decide({ gradePrimary, roundTwoResult, thresholds, vetoed = false, vetoReason = '' }) {
    if (vetoed) return { action: 'reject', toList: null, vetoed: true, vetoReason };
    if (gradePrimary === 'A' || gradePrimary === 'B') return { action: 'request_resume', toList: null };
    if (gradePrimary === 'D') return { action: 'reject', toList: null };
    const rec = roundTwoResult?.recommended;
    const recGrade = rec ? rubric.gradeOf(rec.total_score, thresholds) : null;
    if (rec && (recGrade === 'A' || recGrade === 'B')) {
      return { action: 'none', toList: 'cross_position', recommended: { ...rec, grade: recGrade } };
    }
    return { action: 'none', toList: 'manual_c', recommended: null };
  }
}

module.exports = { ResumeService };
