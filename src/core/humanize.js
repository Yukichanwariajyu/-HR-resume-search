'use strict';
/**
 * 拟真交互引擎（Human Interaction Engine）
 * ---------------------------------------------------------------
 * 目标：让程序产生的浏览器事件，在时序与运动学特征上贴近真人操作，
 *       而不是「固定区间随机 sleep + 元素瞬移点击」。
 *
 * 三个模型：
 *   1) 鼠标轨迹 —— 菲茨定律（Fitts's Law）估算移动时长，三次贝塞尔生成
 *      带弧度的路径，带惯常的「过冲 + 修正微移」，落点不是几何中心而是
 *      中心附近的高斯散布（真人不会每次都点正中心）。
 *   2) 打字节奏 —— 逐字符独立分布：中文（IME 提交）比 ASCII 慢；空格、
 *      标点触发额外停顿；句中出现「思考停顿」；整体服从对数正态长尾。
 *   3) 停顿分布 —— 所有等待都用对数正态而非均匀分布。均匀分布在统计上
 *      很容易被识别（区间内等概率 = 分布平坦），真人操作是右偏长尾的。
 *
 * 本模块是纯函数 + 纯计算，不依赖 CDP，可独立单测。
 */

// ---------------------------------------------------------------
// 可复现随机源
// ---------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rng {
  constructor(seed) {
    this.seed = seed >>> 0 || ((Date.now() ^ (Math.random() * 0xffffffff)) >>> 0);
    this._next = mulberry32(this.seed);
  }
  next() { return this._next(); }
  range(min, max) { return min + this._next() * (max - min); }
  int(min, max) { return Math.floor(this.range(min, max + 0.999999)); }
  pick(arr) { return arr[Math.floor(this._next() * arr.length)]; }
  chance(p) { return this._next() < p; }
  /** 标准正态（Box-Muller） */
  normal() {
    const u1 = Math.max(this._next(), 1e-9);
    const u2 = this._next();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  }
  /** 对数正态：median 为中位数。真人停顿就是这个形状——中位短、长尾长 */
  logNormal(median, sigma = 0.38) {
    return Math.max(1, Math.round(Math.exp(Math.log(Math.max(1, median)) + sigma * this.normal())));
  }
}

// ---------------------------------------------------------------
// 行为画像：三档预设，统一作为倍率作用于基础参数
// ---------------------------------------------------------------

const BASE = {
  mouse: {
    fittsA: 140,          // 反应时间常数（ms）
    fittsB: 115,          // 每比特信息量耗时（ms）
    frameMs: 16,          // 轨迹采样间隔 ≈ 60fps
    maxPoints: 48,        // 单次移动最多下发多少个点
    settleMs: [70, 210],  // 落点后的稳定微调时间
    pressMs: [65, 150],   // 按下到抬起的持续时长
    tremorPx: 1.3,        // 落点微颤幅度
    overshootRate: 0.5,   // 出现「过冲后修正」的概率
    overshootPct: 0.05,   // 过冲距离占全程比例
    arcPct: [0.08, 0.26], // 贝塞尔控制点偏移比例（弧度大小）
    jitterPct: 0.22,      // 落点在目标范围内的散布比例
  },
  typing: {
    asciiMs: [95, 245],     // ASCII 单字符间隔
    cjkMs: [130, 320],      // 中文单字符间隔（IME 提交更慢）
    wordGapMs: [45, 190],   // 词间（空格 / 半角标点后）额外停顿
    punctMs: [190, 620],    // 句读标点后额外停顿
    midPauseRate: 0.13,     // 句中「思考」停顿概率
    midPauseMs: [420, 1500],
    typoRate: 0,            // 错字率（默认 0：自动外发内容不能有错字风险）
  },
  think: {
    short: [380, 1050],
    normal: [850, 2400],
    long: [2400, 6200],
    subGapMs: [110, 420],   // 长停顿拆成多段时每段的间隔
  },
  scroll: {
    tickMs: [22, 58],
    tickPx: [70, 170],
    momentum: 0.86,         // 末尾动量衰减
    backRate: 0.25,         // 「回看一点」的概率
    backPct: [0.05, 0.14],
  },
  distract: {               // 走神：真人会突然离开几十秒
    rate: 0.07,
    ms: [3500, 15000],
  },
};

const PROFILES = {
  conservative: {
    label: '保守 · 最慢最像人',
    scale: { mouseDur: 1.5, typeDur: 1.45, think: 1.6, scroll: 1.35, distract: 1.7 },
    distractRate: 0.14,
    description: '操作节奏显著放慢，停顿更多。适合首次上线、账号较新或新 profile 的观察期。',
  },
  standard: {
    label: '标准 · 默认',
    scale: { mouseDur: 1.0, typeDur: 1.0, think: 1.0, scroll: 1.0, distract: 1.0 },
    distractRate: BASE.distract.rate,
    description: '接近正常求职者/招聘者手动操作的节奏。日常使用建议保持这一档。',
  },
  aggressive: {
    label: '激进 · 快但仍在真人区间',
    scale: { mouseDur: 0.72, typeDur: 0.7, think: 0.68, scroll: 0.75, distract: 0.6 },
    distractRate: 0.03,
    description: '节奏加快，仍保持真人分布形状。吞吐更高，但单位时间行为密度也更高。',
  },
};

// ---------------------------------------------------------------
// 引擎
// ---------------------------------------------------------------

class Humanizer {
  /**
   * @param {object} cfg  config.humanize
   * @param {number} [seed] 传入固定值可让整轮行为可复现（便于排查）
   */
  constructor(cfg = {}, seed) {
    const profile = PROFILES[cfg.profile] || PROFILES.standard;
    this.profileKey = PROFILES[cfg.profile] ? cfg.profile : 'standard';
    this.profile = profile;
    this.enabled = cfg.enabled !== false;
    this.rng = new Rng(seed ?? cfg.seed);
    this.seed = this.rng.seed;

    const s = profile.scale;
    // 用户显式覆盖优先于画像倍率
    const over = cfg.overrides || {};
    this.p = {
      mouse: { ...BASE.mouse, ...(over.mouse || {}) },
      typing: { ...BASE.typing, ...(over.typing || {}) },
      think: {
        short: scaleRange(BASE.think.short, s.think),
        normal: scaleRange(BASE.think.normal, s.think),
        long: scaleRange(BASE.think.long, s.think),
        subGapMs: BASE.think.subGapMs,
        ...(over.think || {}),
      },
      scroll: { ...BASE.scroll, tickMs: scaleRange(BASE.scroll.tickMs, s.scroll), ...(over.scroll || {}) },
      distract: {
        rate: cfg.distractRate ?? profile.distractRate,
        ms: scaleRange(BASE.distract.ms, s.distract),
        ...(over.distract || {}),
      },
    };
    this._scale = s;
    this._cursor = null;      // 内部维护的鼠标位置
    this._viewport = { w: 1440, h: 900 };
    this.stats = { moves: 0, clicks: 0, keys: 0, totalWaitMs: 0, scrolls: 0 };
  }

  /** 关闭拟真（用于单测 / 调试）时全部退化为极小延迟 */
  get isOff() { return !this.enabled; }

  setViewport(w, h) {
    if (w > 0 && h > 0) this._viewport = { w: Math.round(w), h: Math.round(h) };
    return this._viewport;
  }

  get cursor() { return this._cursor; }

  // ---------------- 停顿 ----------------

  /** 思考/停顿：kind ∈ short | normal | long */
  think(kind = 'normal') {
    if (this.isOff) return 0;
    const [min, max] = this.p.think[kind] || this.p.think.normal;
    const median = min + (max - min) * 0.42; // 中位数偏左，形成长尾
    return this.rng.logNormal(median, 0.42);
  }

  /** 走神停顿：多数情况返回 0，小概率返回一段较长离开时间 */
  distraction() {
    if (this.isOff) return 0;
    if (!this.rng.chance(this.p.distract.rate)) return 0;
    const [min, max] = this.p.distract.ms;
    return Math.round(this.rng.range(min, max));
  }

  /**
   * 阅读停留：与内容长度相关。真人看简历是「边滚边看」，时间正比于信息量，
   * 但有饱和——不会因为简历长 10 倍就停 10 倍久。
   */
  readDwell(charCount, { perCharMs = 14, baseMs = 900, capMs = 22000 } = {}) {
    if (this.isOff) return 0;
    const raw = baseMs + Math.min(charCount, 3000) * perCharMs;
    return this.rng.logNormal(Math.min(raw, capMs), 0.32);
  }

  // ---------------- 鼠标 ----------------

  /** 菲茨定律：移动时长 T = a + b·log2(2D/W)，再叠加个体差异 */
  fittsDuration(distPx, targetSizePx) {
    const W = Math.max(8, targetSizePx || 24);
    const D = Math.max(1, distPx);
    const base = this.p.mouse.fittsA + this.p.mouse.fittsB * Math.log2((2 * D) / W);
    const dur = base * this._scale.mouseDur * (0.86 + this.rng.next() * 0.3);
    return Math.max(60, Math.round(dur));
  }

  /**
   * 生成一段鼠标轨迹。
   * 返回 [{x, y, t}]，t 为相对起始的毫秒偏移。
   */
  mousePath(from, to) {
    const m = this.p.mouse;
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    if (dist < 2) return [{ x: to.x, y: to.y, t: 0 }];

    const dur = this.fittsDuration(dist, to.w || 24);
    const overshoot = this.rng.chance(m.overshootRate);

    // 终点：先按过冲比例落到目标之外，再修正回来
    let endX = to.x;
    let endY = to.y;
    if (overshoot) {
      const k = 1 + m.overshootPct * this.rng.range(0.6, 1.6);
      endX = from.x + (to.x - from.x) * k;
      endY = from.y + (to.y - from.y) * k;
    }

    // 控制点：垂直于主方向偏移，形成自然弧度
    const mx = (from.x + endX) / 2;
    const my = (from.y + endY) / 2;
    const nx = -(endY - from.y) / (dist || 1);
    const ny = (endX - from.x) / (dist || 1);
    const arcSign = this.rng.chance(0.5) ? 1 : -1;
    const arc = dist * this.rng.range(m.arcPct[0], m.arcPct[1]) * arcSign;
    const ctrlX = mx + nx * arc;
    const ctrlY = my + ny * arc;

    const n = Math.max(6, Math.min(m.maxPoints, Math.round(dur / m.frameMs)));
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const u = i / n;
      // 归一化进度对时间做缓入缓出（真人加速—匀速—减速）
      const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
      const x = quadBezier(from.x, ctrlX, endX, e);
      const y = quadBezier(from.y, ctrlY, endY, e);
      pts.push({ x: Math.round(x), y: Math.round(y), t: Math.round(dur * u) });
    }

    // 过冲后修正：追加 2~3 个小步回到真实落点
    if (overshoot) {
      const steps = this.rng.int(2, 3);
      const t0 = dur;
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        pts.push({
          x: Math.round(endX + (to.x - endX) * u),
          y: Math.round(endY + (to.y - endY) * u),
          t: t0 + Math.round(this.rng.range(30, 90) * i),
        });
      }
    }

    // 落点高斯散布：不点正中心
    const jx = (to.w || 24) * m.jitterPct;
    const jy = (to.h || 24) * m.jitterPct;
    const last = pts[pts.length - 1];
    last.x = Math.round(last.x + this.rng.normal() * jx * 0.5);
    last.y = Math.round(last.y + this.rng.normal() * jy * 0.5);
    last.x = clamp(last.x, Math.round(to.x - jx), Math.round(to.x + jx));
    last.y = clamp(last.y, Math.round(to.y - jy), Math.round(to.y + jy));
    return pts;
  }

  /** 点击前的落点微颤（手部生理性抖动） */
  tremorPath(at) {
    const n = this.rng.int(2, 4);
    const amp = this.p.mouse.tremorPx * (this._scale.mouseDur > 1.2 ? 1.3 : 1);
    const pts = [];
    let t = 0;
    for (let i = 0; i < n; i++) {
      t += this.rng.int(14, 34);
      pts.push({
        x: Math.round(at.x + this.rng.normal() * amp),
        y: Math.round(at.y + this.rng.normal() * amp),
        t,
      });
    }
    return pts;
  }

  /** 按下到抬起之间的持续时长 */
  pressDuration() {
    const [min, max] = this.p.mouse.pressMs;
    const d = this.rng.logNormal(min + (max - min) * 0.45, 0.34);
    return clamp(Math.round(d), min, max * 2.2);
  }

  settle() {
    const [min, max] = this.p.mouse.settleMs;
    return this.rng.logNormal(min + (max - min) * 0.4, 0.36);
  }

  /** 拟人移动：只算轨迹，不发送（发送在 browser 层） */
  planMoveTo(target) {
    const from = this._cursor || this.randomStartPoint();
    const path = this.mousePath(from, target);
    const landed = path[path.length - 1];
    this._cursor = { x: landed.x, y: landed.y };
    this.stats.moves += 1;
    return { from, path, landed };
  }

  /** 幂等更新内部光标（外部真实发送后调用） */
  commitCursor(x, y) { this._cursor = { x: Math.round(x), y: Math.round(y) }; }

  randomStartPoint() {
    const { w, h } = this._viewport;
    return { x: Math.round(this.rng.range(w * 0.25, w * 0.85)), y: Math.round(this.rng.range(h * 0.4, h * 0.9)) };
  }

  // ---------------- 键盘 ----------------

  /** 单字符输入间隔 */
  keyDelay(ch) {
    if (this.isOff) return 0;
    const t = this.p.typing;
    const isCjk = /[\u2e80-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch);
    const [min, max] = isCjk ? t.cjkMs : t.asciiMs;
    let d = this.rng.logNormal(min + (max - min) * 0.4, 0.45);
    d = Math.round(d * this._scale.typeDur);
    // 标点 / 空格后自然停顿
    if (/[，。！？；：、,.!?;:]/.test(ch)) {
      const [a, b] = t.punctMs;
      d += Math.round(this.rng.range(a, b) * this._scale.typeDur);
    } else if (/[\s]/.test(ch)) {
      const [a, b] = t.wordGapMs;
      d += Math.round(this.rng.range(a, b) * this._scale.typeDur);
    }
    // 句中思考停顿
    if (this.rng.chance(t.midPauseRate)) {
      const [a, b] = t.midPauseMs;
      d += Math.round(this.rng.range(a, b) * this._scale.think);
    }
    this.stats.keys += 1;
    return Math.max(12, d);
  }

  /** 整段文本的输入计划 */
  typingPlan(text) {
    const chars = Array.from(text || '');
    return chars.map((ch) => ({ ch, delayMs: this.keyDelay(ch) }));
  }

  // ---------------- 滚轮 ----------------

  /**
   * 生成一段滚轮序列。动量递减 + 偶发回看。
   * @param {number} distance 期望滚动总像素（正数向下）
   */
  scrollPlan(distance) {
    const s = this.p.scroll;
    const dir = distance >= 0 ? 1 : -1;
    let remain = Math.abs(distance);
    const seq = [];
    let momentum = 1;
    while (remain > 8 && seq.length < 60) {
      const [minPx, maxPx] = s.tickPx;
      const base = this.rng.range(minPx, maxPx) * momentum;
      const delta = Math.min(remain, Math.round(base));
      seq.push({
        deltaY: Math.round(delta * dir),
        delayMs: Math.round(this.rng.range(s.tickMs[0], s.tickMs[1]) * this._scale.scroll),
      });
      remain -= delta;
      momentum *= s.momentum;
      if (momentum < 0.35) momentum = this.rng.range(0.55, 0.95); // 重新挥一次
    }
    // 回看：真人滚过头会往回拉一点
    if (this.rng.chance(s.backRate) && seq.length > 3) {
      const back = Math.round(Math.abs(distance) * this.rng.range(s.backPct[0], s.backPct[1]));
      seq.push({ deltaY: -back * dir, delayMs: this.rng.int(60, 180) });
    }
    this.stats.scrolls += 1;
    return seq;
  }

  // ---------------- 展示 ----------------

  describe() {
    return {
      profile: this.profileKey,
      label: this.profile.label,
      enabled: this.enabled,
      seed: this.seed,
      scale: this._scale,
      distractRate: this.p.distract.rate,
      stats: { ...this.stats },
    };
  }
}

// ---------------------------------------------------------------
// 工具
// ---------------------------------------------------------------

function quadBezier(p0, p1, p2, t) {
  const mt = 1 - t;
  return mt * mt * p0 + 2 * mt * t * p1 + t * t * p2;
}

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

function scaleRange(range, k) {
  return [Math.round(range[0] * k), Math.round(range[1] * k)];
}

module.exports = { Humanizer, Rng, PROFILES, BASE, mulberry32 };
