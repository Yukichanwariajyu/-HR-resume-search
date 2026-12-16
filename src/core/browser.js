'use strict';
// 浏览器操作层：启动/连接专用 Chrome profile，封装页面读写与拟真交互。
//
// 两条关键设计：
//  1) 读数据优先用 CDP 读 DOM（Runtime.evaluate），OCR 只做兜底——把 OCR 当唯一
//     输入源会丢表情/附件/时间戳，且长页面拼接错误率高。
//  2) 写操作（点击/输入/滚动）全部走真实输入事件（Input.dispatchMouseEvent /
//     Input.dispatchKeyEvent / mouseWheel），不用 element.click() 或给 innerText
//     赋值。后者产生的事件 isTrusted=false，且缺少按下时长、轨迹、逐键序列等特征。
//     轨迹与时序由 humanize.js 的真人运动学模型生成。

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { CdpClient, probePort, findPageTarget, getJson } = require('./cdp');
const { Humanizer } = require('./humanize');

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : '',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

function resolveChrome(explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  for (const p of CHROME_CANDIDATES) if (fs.existsSync(p)) return p;
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 修饰键位掩码：1=Alt 2=Ctrl 4=Meta 8=Shift */
const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

function VK(ch) {
  if (/[a-zA-Z]/.test(ch)) return ch.toUpperCase().charCodeAt(0);
  if (/[0-9]/.test(ch)) return ch.charCodeAt(0);
  const map = { ' ': 32, '.': 190, ',': 188, ';': 186, ':': 186, "'": 222, '"': 222, '-': 189, '_': 189, '/': 191, '?': 191, '!': 49, '@': 50, '#': 51, '$': 52, '%': 53, '^': 54, '&': 55, '*': 56, '(': 57, ')': 48, '+': 187, '=': 187, '[': 219, ']': 221, '\\': 220, '|': 220, '<': 188, '>': 190, '~': 192 };
  return map[ch] || 0;
}

function CODE(ch) {
  if (/[a-zA-Z]/.test(ch)) return 'Key' + ch.toUpperCase();
  if (/[0-9]/.test(ch)) return 'Digit' + ch;
  const map = { ' ': 'Space', '.': 'Period', ',': 'Comma', ';': 'Semicolon', ':': 'Semicolon', "'": 'Quote', '"': 'Quote', '/': 'Slash', '?': 'Slash', '-': 'Minus', '_': 'Minus', '=': 'Equal', '+': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', '|': 'Backslash', '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7', '*': 'Digit8', '(': 'Digit9', ')': 'Digit0' };
  return map[ch] || '';
}

class Browser {
  constructor({ store, emit }) {
    this.store = store;
    this.emit = emit || (() => {});
    this.sel = null;
    this.client = null;
    this.pageTarget = null;
    this._viewport = null;

    const cfg = store.getConfig().humanize || {};
    this.hz = new Humanizer(cfg, cfg.seed);
    this.humanizeEnabled = this.hz.enabled;
  }

  get connected() { return !!this.client?.connected; }

  setSelectors(sel) { this.sel = sel; }

  /** 重新读取拟真配置（配置页改完参数后可即时生效，无需重启） */
  reloadHumanize() {
    const cfg = this.store.getConfig().humanize || {};
    this.hz = new Humanizer(cfg, cfg.seed);
    return this.hz.describe();
  }

  // ---------------- 启动与连接 ----------------

  /** 用专用 profile 启动 Chrome（与用户主 Chrome 完全隔离） */
  async launchChrome() {
    const cfg = this.store.getConfig().profile;
    const bin = resolveChrome(cfg.chromePath);
    if (!bin) throw new Error('未找到 Chrome/Edge 可执行文件，请在「配置」页手动指定路径');

    const userDataDir = cfg.userDataDir && cfg.userDataDir.trim()
      ? cfg.userDataDir
      : path.join(this.store.root, 'data', 'chrome-profile');
    fs.mkdirSync(userDataDir, { recursive: true });

    if (await probePort(cfg.cdpPort)) {
      this.emit('log', { level: 'info', msg: `CDP 端口 ${cfg.cdpPort} 已就绪，跳过启动` });
      return { launched: false, port: cfg.cdpPort, binary: bin, userDataDir };
    }

    const size = cfg.windowSize || '1440,960';
    const args = [
      `--remote-debugging-port=${cfg.cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      `--window-size=${size}`,
      '--window-position=' + (cfg.windowPosition || '80,40'),
      cfg.chatUrl || 'https://www.zhipin.com/web/chat/',
    ];
    this.emit('log', { level: 'info', msg: `启动专用 Chrome：${bin}` });
    const child = spawn(bin, args, { detached: true, stdio: 'ignore' });
    child.unref();

    const deadline = Date.now() + (cfg.launchTimeoutMs || 30000);
    while (Date.now() < deadline) {
      if (await probePort(cfg.cdpPort)) return { launched: true, port: cfg.cdpPort, binary: bin, userDataDir };
      await sleep(600);
    }
    throw new Error(`Chrome 启动超时（${cfg.launchTimeoutMs || 30000}ms），请检查路径与端口占用`);
  }

  /** 连接到消息页的 page target */
  async attach() {
    const cfg = this.store.getConfig().profile;
    // 必须优先精确匹配列表页。若用 /web/chat 前缀匹配，/web/chat/search 这类子页也会被认成
    // 目标：attach 不报错，但 listConversations 读不到任何会话，运行表现为「处理 0 条」。
    let target = await findPageTarget(cfg.cdpPort, 'zhipin.com/web/chat/index');
    if (!target) target = await findPageTarget(cfg.cdpPort, 'zhipin.com/web/chat');
    if (!target) {
      const all = await getJson(`http://127.0.0.1:${cfg.cdpPort}/json/list`).catch(() => []);
      const pages = (all || []).filter((t) => t.type === 'page').map((t) => t.url);
      // Boss 登录态失效时会把任何页面重定向到 /web/user/?ka=bticket，
      // 这时明确的指引比一句「未找到标签」有用得多。
      const onLogin = pages.some((u) => /login\.zhipin|web\/user/.test(String(u)));
      throw new Error(
        onLogin
          ? '页面停在 Boss 登录页，登录态已失效。请在专用 Chrome 窗口里重新扫码登录，回到沟通列表页后再试。'
          : `未找到 Boss直聘 消息页标签。当前打开的页面：${pages.join(' | ') || '(无)'}`
      );
    }
    this.pageTarget = target;
    this.client = new CdpClient(target.webSocketDebuggerUrl, { defaultTimeoutMs: 30000 });
    this.client.onClose = () => this.emit('log', { level: 'warn', msg: 'CDP 连接已断开' });
    await this.client.connect();
    await this.client.send('Page.enable');
    // 【重要】此处绝不能 send Runtime.enable。
    // Boss 聊天页有反调试：一旦 Runtime 域被启用（调试器附加的典型特征），页面会立即
    // console.clear 并自我终止，整个 Chrome 进程随之退出（2026-10-21 实测：673ms 内归零）。
    // Runtime.evaluate 本身不需要预先 enable，所以省掉它是安全且必须的。
    // 同理禁止启用 Debugger / Profiler / HeapProfiler / Log / Inspector 等高危域（未逐个验证）。
    await this._syncViewport();

    // 反调试自检：若页面在连接后立刻无法执行脚本，说明 target 已被 Boss 风控终止。
    // 这比让失败以「unknown 阶段 + CDP 连接已断开」的形式冒泡出去好定位得多。
    const probe = await this.client.evaluate('1+1').catch(() => null);
    if (probe !== 2) {
      this.emit('log', { level: 'error', msg: '页面在连接后立即失去响应，疑似被 Boss 反调试终止（请确认未启用 Runtime/Debugger 等高危 CDP 域）' });
      throw new Error(
        '刚连上页面就失去响应，疑似被 Boss 反调试风控终止。' +
        '常见原因：误启用了 Runtime/Debugger/Profiler 等 CDP 域。请重新打开专用 Chrome 后再试。'
      );
    }
    return { title: target.title, url: target.url };
  }

  async ensureAttached() {
    if (this.connected) return;
    this.emit('log', { level: 'warn', msg: 'CDP 未连接，尝试重连…' });
    await this.attach();
  }

  async detach() {
    if (this.client) this.client.close();
    this.client = null;
  }

  /**
   * 渲染进程存活探测。
   * 2026-10-22 实测：Boss 聊天页的渲染进程会偶发卡死 —— 此时 WS 连接正常、浏览器进程健在，
   * 但 Runtime.evaluate / Page.* 全部超时（连 Page.captureScreenshot 都不回），
   * 表现就是「程序卡住不动」。先验明再动手，不要盲目重连。
   */
  async probeRenderer(timeoutMs = 5000) {
    try {
      const v = await this.client.evaluate('1+1', { timeoutMs });
      return v === 2;
    } catch {
      return false;
    }
  }

  /**
   * 渲染进程卡死后的恢复：先导航到 about:blank 打断当前任务，再回到目标页。
   * 实测这一招能立刻解卡（Page.navigate 走浏览器进程，不受卡死的渲染进程阻塞）。
   * 注意：恢复会丢掉页面上的岗位筛选与未读过滤，调用方必须提示用户重新选择。
   */
  async recoverRenderer(chatUrl) {
    this.emit('log', { level: 'warn', msg: '渲染进程无响应，尝试导航解卡…' });
    // 直接导航回目标页：实测先跳 about:blank 再回来会被 Boss 的 bticket 校验踢到登录页，
    // 等于把登录态也一起弄丢。about:blank 只作为最后手段。
    await this.client.send('Page.navigate', { url: chatUrl }, 15000).catch(() => {});
    await this.waitForDocumentReady(20000).catch(() => false);
    await sleep(3000);
    let alive = await this.probeRenderer(8000);
    if (!alive) {
      await this.client.send('Page.navigate', { url: 'about:blank' }, 10000).catch(() => {});
      await sleep(1500);
      await this.client.send('Page.navigate', { url: chatUrl }, 15000).catch(() => {});
      await this.waitForDocumentReady(20000).catch(() => false);
      await sleep(3000);
      alive = await this.probeRenderer(8000);
    }
    if (alive) {
      await this._syncViewport().catch(() => {});
      const onLogin = await this.client.evaluate('location.href').catch(() => '');
      if (/login|web\/user/.test(String(onLogin))) {
        this.emit('log', { level: 'error', msg: '解卡后页面被弹到登录页，登录态已失效，需要重新扫码登录' });
      } else {
        this.emit('log', { level: 'info', msg: '渲染进程已恢复（页面上的岗位筛选/未读过滤会被重置，请重新选择）' });
      }
    }
    return alive;
  }

  // ---------------- 基础读写 ----------------

  async goto(url) {
    await this.ensureAttached();
    await this.client.send('Page.navigate', { url });
    await this.waitForDocumentReady();
    await this._syncViewport();
  }

  async waitForDocumentReady(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.client.evaluate('document.readyState').catch(() => null);
      if (state === 'complete') return true;
      await sleep(300);
    }
    return false;
  }

  async eval(expr) { await this.ensureAttached(); return this.client.evaluate(expr); }

  async currentUrl() {
    return this.client.evaluate('location.href').catch(() => '');
  }

  /** 是否已经在消息列表页（index），而不是 search / 推荐牛人 等子页 */
  isChatIndex(url) {
    const u = String(url || '');
    return /zhipin\.com\/web\/chat\/index/i.test(u)
      || (/zhipin\.com\/web\/chat\/?(\?|#|$)/i.test(u) && !/\/web\/chat\/[a-z-]+/i.test(u));
  }

  /**
   * 归位到消息列表页。
   * 只在「当前不在列表页」时导航——已经在列表页就原样保留，
   * 以免冲掉用户手动选好的岗位筛选与「未读」过滤。
   * @param {{force?: boolean}} opts force=true 会忽略现状强制回到列表页（会重置筛选，谨慎使用）
   */
  async ensureChatPage({ force = false } = {}) {
    await this.ensureAttached();
    const cfg = this.store.getConfig().profile || {};
    const target = (cfg.chatUrl || 'https://www.zhipin.com/web/chat/index').trim();
    const before = await this.currentUrl();

    if (!force && this.isChatIndex(before)) {
      return { navigated: false, url: before, conversations: null };
    }

    const enabled = cfg.autoGotoChat !== false;
    if (!enabled && !force) {
      this.emit('log', { level: 'warn', msg: `当前页面不是消息列表页（${before || '(未知)'}），但已关闭自动导航` });
      return { navigated: false, url: before, conversations: null, skippedByConfig: true };
    }

    this.emit('log', { level: 'info', msg: `当前页面是 ${before || '(未知)'}，导航回消息列表页 ${target}` });
    await this.goto(target);
    // 列表页是 SPA，document.readyState 会比会话列表渲染早，这里额外等列表项出现
    const conversations = await this.waitForConversationList();
    const after = await this.currentUrl();
    return { navigated: true, url: after, conversations };
  }

  /** 等会话列表渲染出来（返回条目数；超时返回已渲染的数量，可能是 0） */
  async waitForConversationList(timeoutMs = 20000) {
    const spec = this.sel?.chat;
    const sel = spec?.conversationItem || '[class*="conversation"]';
    const deadline = Date.now() + timeoutMs;
    let n = 0;
    while (Date.now() < deadline) {
      n = await this.client
        .evaluate(`(() => { try { return document.querySelectorAll(${JSON.stringify(sel)}).length; } catch(e) { return -1; } })()`)
        .catch(() => -1);
      if (n > 0) return n;
      await sleep(500);
    }
    return n;
  }

  async pageText() {
    return this.client.evaluate('document.body ? document.body.innerText : ""');
  }

  async screenshot() { await this.ensureAttached(); return this.client.screenshot(); }

  saveDebugShot(tag) {
    return this.screenshot().then((buf) => {
      const dir = path.join(this.store.dataDir, 'debug');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${Date.now()}_${tag}.png`);
      fs.writeFileSync(file, buf);
      return file;
    }).catch(() => null);
  }

  async _syncViewport() {
    if (!this.connected) return null;
    const vp = await this.client.evaluate('({ w: window.innerWidth, h: window.innerHeight })').catch(() => null);
    if (vp && vp.w) { this._viewport = vp; this.hz.setViewport(vp.w, vp.h); }
    return this._viewport;
  }

  // ---------------- 元素定位 ----------------

  _q(sel) {
    if (!this.sel) throw new Error('选择器未加载，请先调用 setSelectors()');
    const parts = sel.split('.');
    let cur = this.sel;
    for (const p of parts) {
      if (cur == null) throw new Error(`选择器路径不存在：${sel}`);
      cur = cur[p];
    }
    if (typeof cur !== 'string') throw new Error(`选择器 ${sel} 不是字符串`);
    return cur;
  }

  async countMatches(selPath) {
    const s = this._q(selPath);
    return this.client.evaluate(`(() => { try { return document.querySelectorAll(${JSON.stringify(s)}).length; } catch(e) { return -1; } })()`);
  }

  async exists(selPath) { return (await this.countMatches(selPath)) > 0; }

  async readText(selPath) {
    const s = this._q(selPath);
    return this.client.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(s)}); return el ? el.innerText.trim() : null; })()`
    );
  }

  /**
   * 读按钮状态：是否存在、是否禁用、当前文案。
   * 「求简历」在候选人还没回复时是 disabled（tooltip 写「双方回复后可用」），
   * 这种情况下点下去不会有任何效果，必须先判断再决定点不点。
   */
  async buttonState(selPath) {
    const s = this._q(selPath);
    return this.client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(s)});
      if (!el) return { exists: false, disabled: true, text: '' };
      const cls = (el.className || '').toString();
      const disabled = el.hasAttribute('disabled')
        || el.getAttribute('aria-disabled') === 'true'
        || /(^|\\s)disabled(\\s|$)/.test(cls);
      return { exists: true, disabled, text: (el.innerText || '').trim().slice(0, 20), cls: cls.slice(0, 60) };
    })()`).catch(() => null);
  }

  /** 「求简历」确认浮层当前状态（是否可见 + 文案 + 位置） */
  async requestResumeTipState() {
    const s = this._q('chat.requestResumeTip');
    return this.client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(s)});
      if (!el) return { exists: false, visible: false, text: '', rect: null };
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const visible = cs.display !== 'none' && cs.visibility !== 'hidden'
        && Number(cs.opacity || 1) > 0 && r.width > 2 && r.height > 2;
      return {
        exists: true,
        visible,
        text: (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      };
    })()`).catch(() => ({ exists: false, visible: false, text: '', rect: null }));
  }

  async _waitRequestResumeTip(timeoutMs = 3000, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await this.requestResumeTipState();
      if (last && last.visible) return last;
      await sleep(intervalMs);
    }
    return last || { exists: false, visible: false, text: '', rect: null };
  }

  /**
   * 点「求简历」并处理确认浮层。
   *
   * 为什么不再先查 disabled：Boss 工具栏按钮始终是 <span class="operate-btn">，
   * 没有 disabled 属性、没有 disabled class、opacity 也是 1（实测：已点过「不合适」
   * 的会话仍然如此），所以按 HTML 属性判断「可点/不可点」永远得到「可点」，
   * 那道保护等于不存在。唯一可靠的信号是点击后弹不弹确认浮层：
   * 弹了说明按钮真的响应了，再点「确定」才算把请求发出去。
   */
  async clickRequestResume({ attempts = 2, confirmTimeoutMs = 3000, retryDelayMs = 1500 } = {}) {
    for (let i = 1; i <= attempts; i++) {
      await this.humanClickSelector('chat.btnRequestResume', { required: true, label: '求简历', hoverFirst: true });
      const tip = await this._waitRequestResumeTip(confirmTimeoutMs);
      if (tip && tip.visible) {
        try {
          await this.humanClickSelector('chat.requestResumeConfirmOk', { required: true, label: '求简历-确定' });
        } catch (e) {
          return { confirmed: false, attempts: i, tipText: tip.text, reason: `确认浮层已出现但点「确定」失败：${e.message}` };
        }
        await sleep(this.hz.isOff ? 200 : 600);
        return { confirmed: true, attempts: i, tipText: tip.text };
      }
      if (i < attempts) {
        await sleep(this.hz.isOff ? 400 : retryDelayMs);
      }
    }
    return {
      confirmed: false,
      attempts,
      reason: `点了 ${attempts} 次都没出现「确定向牛人索取简历吗」浮层（按钮多半还是灰的，需要先有对话往来）`,
    };
  }

  async readAllTexts(selPath, { limit = 100 } = {}) {
    const s = this._q(selPath);
    return this.client.evaluate(
      `(() => { try { return Array.from(document.querySelectorAll(${JSON.stringify(s)})).slice(0, ${limit}).map(e => e.innerText.trim()); } catch(e) { return []; } })()`
    );
  }

  /** 列出会话列表（一次性取出结构性数据，减少 CDP 往返） */
  async listConversations() {
    const spec = this.sel.chat;
    const expr = `(() => {
      const items = Array.from(document.querySelectorAll(${JSON.stringify(spec.conversationItem)}));
      const pick = (el, s) => { try { const n = el.querySelector(s); return n ? n.innerText.trim() : ''; } catch(e) { return ''; } };
      const vh = window.innerHeight;
      return items.slice(0, 60).map((el, i) => {
        const r = el.getBoundingClientRect();
        return {
          index: i,
          name: pick(el, ${JSON.stringify(spec.conversationName)}) || (el.innerText || '').split('\\n')[0] || '',
          job: pick(el, ${JSON.stringify(spec.conversationJob)}),
          preview: pick(el, ${JSON.stringify(spec.conversationPreview)}),
          unread: !!el.querySelector(${JSON.stringify(spec.conversationUnreadBadge)}),
          inViewport: r.top >= 0 && r.bottom <= vh && r.height > 0,
          rect: { x: r.left, y: r.top, w: r.width, h: r.height }
        };
      });
    })()`;
    return this.client.evaluate(expr);
  }

  /** 读取当前会话的消息列表 */
  async readMessages() {
    const spec = this.sel.chat;
    const selfKey = spec.messageFromSelfClassKey;
    const expr = `(() => {
      const nodes = Array.from(document.querySelectorAll(${JSON.stringify(spec.messageItem)}));
      const out = nodes.map((el) => {
        const t = el.querySelector(${JSON.stringify(spec.messageText)});
        const hasResume = !!el.querySelector(${JSON.stringify(spec.attachmentResumeCard)});
        const cls = el.className || '';
        return {
          fromSelf: typeof cls === 'string' ? cls.indexOf(${JSON.stringify(selfKey)}) >= 0 : false,
          text: t ? t.innerText.trim() : (el.innerText || '').trim(),
          hasResumeCard: hasResume
        };
      });
      const seen = new Set();
      return out.filter((m) => { const k = (m.fromSelf?'S':'C') + m.text; if (seen.has(k)) return false; seen.add(k); return true; });
    })()`;
    return this.client.evaluate(expr);
  }

  /**
   * 把聊天记录从上到下滚一遍（先滚到顶补历史，再滚回底部）。
   * 用途：点「在线简历」之前确认这条会话是不是「全新未读」——Boss 默认只渲染最近若干条，
   * 不往上滚就看不到早期消息，容易把沟通过的会话误判成新的。
   * 返回 { scrolledTimes, atTop, container }；container 是最后一次读到的几何（找不到容器时为 null）。
   */
  async scrollChatThroughHistory({ maxTimes = 10 } = {}) {
    const sel = this.sel.chat.messageContainer;
    const read = () => this.eval(`(() => {
      const d = document.querySelector(${JSON.stringify(sel)});
      if (!d) return null;
      return { scrollTop: Math.round(d.scrollTop), scrollH: d.scrollHeight, clientH: d.clientHeight };
    })()`).catch(() => null);
    const setTop = (v) => this.eval(`(() => {
      const d = document.querySelector(${JSON.stringify(sel)});
      if (d) d.scrollTop = ${v};
    })()`).catch(() => null);

    let cur = await read();
    if (!cur) return { scrolledTimes: 0, atTop: false, container: null };

    // 往上滚到顶（每滚一屏等页面补历史）
    let times = 0;
    let last = -1;
    while (times < maxTimes && cur.scrollTop > 0) {
      if (cur.scrollTop === last) break;      // 滚不动了：已到顶或不再加载更多
      last = cur.scrollTop;
      await setTop(Math.max(0, cur.scrollTop - cur.clientHeight));
      times += 1;
      await sleep(this.hz.isOff ? 200 : this.hz.rng.int(500, 900));
      const next = await read();
      if (!next) break;
      cur = next;
    }
    const atTop = cur.scrollTop <= 0;

    // 滚回底部：后面还要点「求简历」/「不合适」按钮，停在底部才符合真人操作习惯
    await setTop(999999);
    await sleep(this.hz.isOff ? 200 : this.hz.rng.int(400, 800));

    return { scrolledTimes: times, atTop, container: cur };
  }

  // ================================================================
  // 拟真交互层：真实输入事件 + 真人运动学
  // ================================================================

  /** 让目标元素进入视口，并返回其矩形（视口坐标系） */
  async _rectOf(selPath, { required = true, label = '' } = {}) {
    const s = this._q(selPath);
    const r = await this.client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(s)});
      if (!el) return { found: false };
      let rect = el.getBoundingClientRect();
      const vh = window.innerHeight, vw = window.innerWidth;
      const outside = rect.top < 4 || rect.bottom > vh - 4;
      if (outside) {
        el.scrollIntoView({ block: 'center' });
        rect = el.getBoundingClientRect();
      }
      return {
        found: true,
        x: rect.left, y: rect.top, w: rect.width, h: rect.height,
        scrolled: outside,
        cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2
      };
    })()`);
    if (!r || !r.found || r.w === 0 || r.h === 0) {
      if (required) throw new Error(`元素定位失败：${label || selPath}（选择器 ${s}）`);
      return null;
    }
    if (r.scrolled) {
      // 滚动到目标后，真人会停顿一拍再点
      await sleep(this.hz.isOff ? 0 : Math.round(260 * this._scaleSafe()));
    }
    return r;
  }

  _scaleSafe() { return this.hz.profile?.scale?.mouseDur || 1; }

  /**
   * 若某坐标被浮层 iframe 盖住，就把这个 iframe 的指针事件关掉。
   * 2026-10-22 实测：Boss 会弹 VIP 特权 / 新人引导浮层（iframe 覆盖右侧详情区），
   * 它的 iframe 会吃掉落在「在线简历」按钮上的点击 —— 表现是点了完全没反应、面板打不开。
   * 只改 style，不动页面结构与业务逻辑，页面刷新即恢复。
   */
  async _unblockIframeAt(x, y) {
    try {
      return await this.client.evaluate(`(() => {
        const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
        if (!el || el.tagName !== 'IFRAME') return '';
        el.style.pointerEvents = 'none';
        return String(el.src || '(inline)').slice(0, 60);
      })()`);
    } catch { return ''; }
  }

  /** 沿预设轨迹把鼠标移过去（真实 mouseMoved 事件序列） */
  async _moveAlong(path) {
    const t0 = Date.now();
    for (const pt of path) {
      const wait = pt.t - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
      await this.client.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, pointerType: 'mouse',
      });
    }
  }

  /**
   * 把鼠标挪到页面左侧边缘的空白处。
   * 用在点完「不合适」之后：Boss 会弹出一个「选择原因」浮层，不需要选原因，
   * 鼠标一移开浮层就自己收起，不会挡住下一位候选人的点击。
   */
  async parkMouse() {
    let h = 800;
    try {
      const raw = await this.client.evaluate('JSON.stringify({ h: window.innerHeight })');
      const o = JSON.parse(raw);
      if (o && o.h > 200) h = o.h;
    } catch { /* 读不到就用默认视口高度 */ }
    const x = 8;
    const y = Math.round(h * 0.72);
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x, y, button: 'none', buttons: 0, pointerType: 'mouse',
    });
    await sleep(this.hz.isOff ? 60 : 140);
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: x + 7, y: y + 5, button: 'none', buttons: 0, pointerType: 'mouse',
    });
    this.hz.commitCursor(x + 7, y + 5);
    return { x: x + 7, y: y + 5 };
  }

  /** 移动到目标中心附近（含过冲修正与落点散布） */
  async _approach(target) {
    const { path, landed } = this.hz.planMoveTo(target);
    await this._moveAlong(path);
    // 落点微颤 + 稳定
    if (!this.hz.isOff) {
      await sleep(this.hz.settle());
      for (const pt of this.hz.tremorPath(landed)) {
        await sleep(pt.t);
        await this.client.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none', buttons: 0, pointerType: 'mouse',
        });
        this.hz.commitCursor(pt.x, pt.y);
      }
    }
    return this.hz.cursor || landed;
  }

  /** 在指定坐标完成一次真实点击（含按下时长） */
  async _clickAtCursor(pos) {
    const hold = this.hz.isOff ? 30 : this.hz.pressDuration();
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse',
    });
    await sleep(hold);
    await this.client.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse',
    });
    this.hz.stats.clicks += 1;
    // 点击后鼠标不会瞬移离开
    await sleep(this.hz.isOff ? 0 : this.hz.rng.int(90, 320));
    return { pos, holdMs: hold };
  }

  /** 拟人点击：定位 → 真实轨迹移动 → 微颤 → 真实按下/抬起 */
  async humanClickSelector(selPath, { required = true, label = '', hoverFirst = false } = {}) {
    await this.ensureAttached();
    const rect = await this._rectOf(selPath, { required, label });
    if (!rect) return false;

    if (hoverFirst && !this.hz.isOff) {
      // 真人常先在目标上方掠过再落下
      const pre = { x: rect.cx + (rect.w * 0.9), y: rect.cy - rect.h * 0.8, w: rect.w, h: rect.h };
      await this._approach(pre);
      await sleep(this.hz.rng.int(60, 200));
    }

    const target = { x: rect.cx, y: rect.cy, w: rect.w, h: rect.h };
    const landed = await this._approach(target);
    await this._clickAtCursor(landed);
    return true;
  }

  /** 兼容旧调用名 */
  async humanClick(selPath, opts = {}) { return this.humanClickSelector(selPath, opts); }

  /**
   * 点击第 index 个会话。
   * 用真实鼠标点击而非 el.click()——列表点击后会重排，所以按索引取实时矩形。
   */
  async clickConversation(index) {
    const spec = this.sel.chat;
    const r = await this.client.evaluate(`(() => {
      const items = Array.from(document.querySelectorAll(${JSON.stringify(spec.conversationItem)}));
      const el = items[${index}];
      if (!el) return { found: false };
      const vh = window.innerHeight;
      let rect = el.getBoundingClientRect();
      if (rect.top < 4 || rect.bottom > vh - 4) {
        el.scrollIntoView({ block: 'center' });
        rect = el.getBoundingClientRect();
      }
      return { found: true, x: rect.left, y: rect.top, w: rect.width, h: rect.height, cx: rect.left + rect.width/2, cy: rect.top + rect.height/2 };
    })()`);
    if (!r || !r.found) return false;
    if (r.scrolled) await sleep(this.hz.isOff ? 0 : Math.round(240 * this._scaleSafe()));

    // 落点偏向条目中部偏左（人名区域），而不是几何正中
    const target = { x: r.x + Math.min(r.w * 0.38, r.w / 2), y: r.cy, w: Math.min(r.w, 320), h: r.h };
    const landed = await this._approach(target);
    await this._clickAtCursor(landed);

    // 打开会话后等界面渲染（真人也要等列表和消息区刷新）
    await sleep(this.hz.isOff ? 300 : this.hz.rng.int(700, 1600));
    return true;
  }

  /** 真实按键（keyDown + keyUp） */
  async _pressKey(key, { code, vk, modifiers = 0, text } = {}) {
    const c = code || key;
    const v = vk ?? 0;
    const base = { key, code: c, windowsVirtualKeyCode: v, nativeVirtualKeyCode: v, modifiers };
    await this.client.send('Input.dispatchKeyEvent', { ...base, type: text ? 'keyDown' : 'rawKeyDown', ...(text ? { text, unmodifiedText: text } : {}) });
    if (text) await this.client.send('Input.dispatchKeyEvent', { ...base, type: 'char', text, unmodifiedText: text });
    await sleep(this.hz.isOff ? 0 : this.hz.rng.int(28, 90));
    await this.client.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  /** 逐字符输入（ASCII 走真实键事件；CJK 走 IME 提交语义的 insertText） */
  async _typeChar(ch) {
    const cp = ch.codePointAt(0);
    if (cp > 0x7f) {
      // 中文/全角：真实用户是输入法一次性提交一个候选词，不是逐击键
      await this.client.send('Input.insertText', { text: ch });
      return;
    }
    if (ch === '\n') { await this._pressKey('Enter', { code: 'Enter', vk: 13, text: '\r' }); return; }
    const code = CODE(ch);
    const vk = VK(ch);
    const shifted = /[A-Z!@#$%^&*()_+{}|:"<>?~]/.test(ch);
    await this.client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: ch, code, text: ch, unmodifiedText: shifted ? ch.toLowerCase() : ch,
      windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: shifted ? MOD.shift : 0,
    });
    await sleep(this.hz.isOff ? 0 : this.hz.rng.int(18, 62));
    await this.client.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: ch, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk,
      modifiers: shifted ? MOD.shift : 0,
    });
  }

  /** 全选并删除（真实 Ctrl+A → Delete），保证输入框干净 */
  async _clearInput() {
    const s = this._q('chat.inputBox');
    const info = await this.client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(s)});
      if (!el) return { ok: false, reason: 'not_found' };
      const focused = el === document.activeElement || el.contains(document.activeElement);
      const val = el.isContentEditable ? (el.innerText || '') : (el.value || '');
      return { ok: true, focused, empty: !String(val).trim() };
    })()`);
    if (!info || !info.ok) throw new Error('找不到聊天输入框，无法输入');
    // 安全阀：焦点不在输入框时绝不能按 Ctrl+A——那会选中整页，Delete 会清掉页面内容
    if (!info.focused) throw new Error('输入框未获得焦点，已跳过清空（避免 Ctrl+A 误选整页）');
    if (info.empty) return;
    await this._pressKey('a', { code: 'KeyA', vk: 65, modifiers: MOD.ctrl });
    await sleep(this.hz.isOff ? 0 : this.hz.rng.int(80, 220));
    await this._pressKey('Delete', { code: 'Delete', vk: 46 });
  }

  /** 输入框当前内容 */
  async _inputValue() {
    const s = this._q('chat.inputBox');
    return this.client.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(s)});
      if (!el) return null;
      return el.isContentEditable ? (el.innerText || '') : (el.value || '');
    })()`);
  }

  /**
   * 拟人输入：真实点击输入框取得焦点 → 逐字符输入 → 停顿确认。
   * 不再使用 el.value = text 或 el.innerText = text（那样没有逐键序列）。
   */
  async humanType(text, { clickInput = true } = {}) {
    if (clickInput) {
      await this.humanClickSelector('chat.inputBox', { required: true, label: '聊天输入框' });
      await sleep(this.hz.isOff ? 0 : this.hz.think('short'));
    }
    await this._clearInput();

    const plan = this.hz.typingPlan(text);
    for (const step of plan) {
      if (step.delayMs > 0) await sleep(step.delayMs);
      await this._typeChar(step.ch);
    }
    // 输入完成后真人会核对一眼再发
    await sleep(this.hz.isOff ? 0 : this.hz.think('short'));

    const actual = await this._inputValue();
    return { typed: text, actual: actual == null ? null : actual.trim(), match: (actual || '').trim() === text.trim() };
  }

  /**
   * 发送消息：优先真实点击发送按钮，退化为真实 Enter 键。
   * 之前用 el.click() / 合成 KeyboardEvent 下发，isTrusted=false。
   */
  async sendMessage() {
    const hasBtn = await this.exists('chat.sendButton').catch(() => false);
    if (hasBtn) {
      try {
        await this.humanClickSelector('chat.sendButton', { required: true, label: '发送按钮' });
        return 'button';
      } catch { /* 落回 Enter */ }
    }
    await this._pressKey('Enter', { code: 'Enter', vk: 13, text: '\r' });
    return 'enter';
  }

  /** 输入 + 发送的完整动作 */
  async typeAndSend(text) {
    return this.humanTypeAndSend(text);
  }

  async humanTypeAndSend(text) {
    const typed = await this.humanType(text);
    if (!typed.match) {
      // 输入内容与预期不符：宁可报错也不要发出错内容
      throw new Error(`输入框内容与预期不一致，已中止发送。预期「${text.slice(0, 30)}」实际「${(typed.actual || '').slice(0, 30)}」`);
    }
    const how = await this.sendMessage();
    return { ...typed, sentVia: how };
  }

  /**
   * 发送后校验：确认最后一条我方消息就是刚发出的内容。
   * 这是修掉「以为发出去了、其实没发出去」静默丢单的关键一步。
   */
  async verifySent(text, { timeoutMs = 8000, intervalMs = 700 } = {}) {
    const deadline = Date.now() + timeoutMs;
    const want = (text || '').trim();
    while (Date.now() < deadline) {
      const msgs = await this.readMessages().catch(() => null);
      if (msgs && msgs.length) {
        for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 4); i--) {
          if (msgs[i].fromSelf && (msgs[i].text || '').trim().includes(want.slice(0, 20))) {
            return { ok: true, text: msgs[i].text };
          }
        }
      }
      await sleep(intervalMs);
    }
    return { ok: false };
  }

  // ---------------- 滚动（真实滚轮事件） ----------------

  /**
   * 在指定坐标处滚动（真实 mouseWheel 序列，带动量与回看）。
   */
  async humanScroll(deltaY, { at } = {}) {
    await this.ensureAttached();
    const anchor = at || (this._viewport
      ? { x: Math.round(this._viewport.w * 0.55), y: Math.round(this._viewport.h * 0.45) }
      : { x: 720, y: 420 });
    await this._approach({ x: anchor.x, y: anchor.y, w: 24, h: 24 });
    const seq = this.hz.scrollPlan(deltaY);
    for (const s of seq) {
      if (s.delayMs > 0) await sleep(s.delayMs);
      await this.client.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x: anchor.x, y: anchor.y, deltaX: 0, deltaY: s.deltaY, pointerType: 'mouse',
      });
    }
    await sleep(this.hz.isOff ? 0 : this.hz.rng.int(180, 520));
    return seq.reduce((a, s) => a + s.deltaY, 0);
  }

  // ---------------- 在线简历（Canvas + 截图 OCR） ----------------

  /**
   * 打开右上角「在线简历」弹层并等待 canvas 就绪。
   * 2026-10 实测：简历正文是 WASM 解密后画进 <canvas> 的（接口返回 encryptGeekDetailInfo
   * 密文，DOM 没有文本节点），所以这里只负责把面板打开，正文由截图 OCR 采集。
   * 返回面板几何 { x,y,w,h,scrollH,clientH,canvasReady }。
   */
  async openOnlineResume({ timeoutMs = 15000 } = {}) {
    await this.ensureAttached();
    // 先看按钮中心是否被浮层 iframe 盖住（Boss 的 VIP/引导浮层会吃掉点击）。
    // 定位失败不阻断流程，交给下面的 humanClickSelector 报它自己的错。
    try {
      const pre = await this._rectOf('chat.btnViewOnlineResume', { required: false, label: '在线简历按钮' });
      if (pre && pre.cx > 0 && pre.cy > 0) await this._unblockIframeAt(pre.cx, pre.cy);
    } catch { /* ignore */ }
    const clicked = await this.humanClickSelector('chat.btnViewOnlineResume', { required: false, label: '在线简历按钮' });
    if (!clicked) {
      const e = new Error('找不到「在线简历」按钮（会话可能未点开，或页面改版）');
      e.stage = 'open_resume';
      throw e;
    }
    const deadline = Date.now() + timeoutMs;
    let lastScrollH = -1;
    let stable = 0;
    let firstReadyAt = 0;
    while (Date.now() < deadline) {
      const g = await this.resumePanelGeometry();
      if (g && g.w > 200 && g.h > 200 && g.canvasReady) {
        if (!firstReadyAt) firstReadyAt = Date.now();
        if (g.scrollH === lastScrollH) stable += 1;
        else { stable = 0; lastScrollH = g.scrollH; }
        // 判据 1（正常路径）：iframe height 已写入 → 简历真实总高可信，且 scrollH 稳定 → 放行。
        // 判据 2（兜底）：canvas 早就绪但 iframe 迟迟不撑开，等满 6 秒也放行，
        // 否则「真的是单屏简历」的人会一直卡在这里。
        if (g.ifrReady && stable >= 2) return g;
        if (Date.now() - firstReadyAt >= 6000 && stable >= 3) return g;
      }
      await sleep(300);
    }
    const e = new Error('在线简历面板未就绪（canvas 未渲染，可能该候选人没有在线简历）');
    e.stage = 'open_resume';
    throw e;
  }

  /** 简历面板几何与 canvas 就绪状态（精确滚动容器优先，包裹层兜底） */
  async resumePanelGeometry() {
    const spec = this.sel.chat;
    return this.client.evaluate(`(() => {
      const precise = ${JSON.stringify(spec.resumePanelScroll)};
      const fallback = ${JSON.stringify(spec.resumePanelScrollFallback || '')};
      let d = precise ? document.querySelector(precise) : null;
      if (!d && fallback) d = document.querySelector(fallback);
      if (!d) return null;
      const r = d.getBoundingClientRect();
      if (r.width < 100) return null;
      let canvasReady = false;
      let ifrH = 0;
      let ifrReady = false;
      // 面板里可能不止一个 iframe，逐个看：只要有一个画出够宽的 canvas 就算就绪，
      // 高度取最大的那个（简历正文 iframe 一定是最高、并且被 JS 写回 height 的那个）。
      const iframes = Array.from(d.querySelectorAll('iframe'));
      if (!iframes.length) {
        const f = document.querySelector(${JSON.stringify(spec.resumeIframe || '.resume-detail.iframe-resume-detail iframe')});
        if (f) iframes.push(f);
      }
      let tallest = null;
      for (const f of iframes) {
        try {
          const fh = Math.round(f.getBoundingClientRect().height);
          if (fh > ifrH) { ifrH = fh; tallest = f; }
          const c = f.contentDocument ? f.contentDocument.querySelector('canvas') : null;
          if (c && c.getBoundingClientRect().width > 200) canvasReady = true;
        } catch (e) { /* 跨域 iframe 读不到 contentDocument，跳过这个 */ }
      }
      // 简历真实总高是 JS 在 iframe 加载完成后写进 height 属性/样式的。
      // 写入前 iframe 还是默认高度，外层 scrollHeight 会等于 clientHeight，
      // 滚动循环就会把多页简历误判成「只有一页」——ifrReady 用来挡住这个窗口。
      // 只认最高的那个 iframe（正文那一个），避免旁边的小 iframe 提前把标志置起来。
      if (tallest && (tallest.getAttribute('height') || (tallest.style && tallest.style.height))) ifrReady = true;
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), scrollH: d.scrollHeight, clientH: d.clientHeight, scrollTop: d.scrollTop, canvasReady, ifrH, ifrReady };
    })()`).catch(() => null);
  }

  /** 滚动简历面板（滚动的是外层容器，canvas 会同步 translateY 重绘），返回实际 scrollTop */
  async scrollResumePanel(top) {
    await this.client.evaluate(`(() => { const d = document.querySelector('.resume-detail.iframe-resume-detail') || document.querySelector('.resume-detail'); if (d) d.scrollTop = ${Math.round(top)}; })()`);
    await sleep(this.hz.isOff ? 250 : this.hz.rng.int(700, 1100));
    const g = await this.resumePanelGeometry();
    return g ? g.scrollTop : top;
  }

  /** 截取简历面板区域（scale=2 保证 OCR 字形质量），返回 PNG Buffer */
  async shotResumeClip(rect, scale = 2) {
    const r = await this.client.send('Page.captureScreenshot', {
      format: 'png',
      clip: { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale },
      captureBeyondViewport: false,
    });
    return Buffer.from(r.data, 'base64');
  }

  /**
   * 只读抓取当前在线简历面板里头像角标的性别值（'male' | 'female' | ''）。
   * 角标是图形符号（♂/♀），OCR 文本读不到，只能查 DOM。
   * 绝不点击、不改动页面状态；找不到返回 ''，判定层一律放行。
   * customSelector 来自 config.hardFilter.genderSelector，留作现场校准真实 class。
   */
  async readGenderBadge(customSelector = '') {
    const expr = `(() => {
      const norm = (v) => {
        const s = String(v || '').toLowerCase();
        if (/female|女|♀/.test(s)) return 'female';
        if (/\\bmale\\b|男|♂/.test(s)) return 'male';
        return '';
      };
      const inspect = (el) => {
        let bits = '';
        try {
          bits = [el.className, el.getAttribute('title'), el.getAttribute('alt'),
            el.getAttribute('aria-label'), el.getAttribute('data-gender'),
            el.getAttribute('data-sex'), el.getAttribute('src'),
            (el.textContent || '').slice(0, 40)].map((x) => String(x || '')).join(' ');
        } catch (e) { return ''; }
        return norm(bits);
      };
      const custom = ${JSON.stringify(String(customSelector || ''))};
      if (custom) {
        try {
          for (const el of document.querySelectorAll(custom)) {
            const v = inspect(el); if (v) return v;
          }
        } catch (e) {}
      }
      let roots = [];
      try {
        roots = Array.from(document.querySelectorAll('.resume-detail, [class*="resume-detail"], [class*="dialog-resume"], [class*="resume-box"]'))
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 300 && r.height > 300; });
      } catch (e) {}
      const scopes = roots.length ? roots : [document.body];
      const sels = ['[class*="gender" i]', '[class*="sex" i]', '[data-gender]', '[data-sex]',
        '[class*="male" i]', '[class*="female" i]', '[title*="男"]', '[title*="女"]',
        '[alt*="男"]', '[alt*="女"]', '[aria-label*="男"]', '[aria-label*="女"]'];
      for (const root of scopes) {
        for (const s of sels) {
          let nodes = [];
          try { nodes = root.querySelectorAll(s); } catch (e) { continue; }
          for (const el of nodes) { const v = inspect(el); if (v) return v; }
        }
      }
      return '';
    })()`;
    try {
      await this.ensureAttached();
      const r = await this.client.evaluate(expr);
      return (r === 'male' || r === 'female') ? r : '';
    } catch {
      return '';
    }
  }

  /** 在页面坐标做一次真实鼠标点击（用于展开 canvas 里的「查看全部」） */
  async clickPagePoint(x, y) {
    const landed = await this._approach({ x, y, w: 90, h: 26 });
    await this._clickAtCursor(landed);
  }

  /**
   * 关闭简历面板：点右上角关闭按钮（带遮挡 hit-test，避免点到被盖住的旧节点），
   * 失败按一次 ESC 兜底；返回是否确认关闭。
   */
  async closeOnlineResume({ timeoutMs = 12000 } = {}) {
    const spec = this.sel.chat;
    const deadline = Date.now() + timeoutMs;
    let escTried = false;
    while (Date.now() < deadline) {
      const st = await this.client.evaluate(`(() => ({
        active: !!document.querySelector('.dialog-wrap.active') || !!document.querySelector('.resume-detail-wrap'),
        btn: (() => {
          for (const el of document.querySelectorAll(${JSON.stringify(spec.resumePanelClose)})) {
            const r = el.getBoundingClientRect();
            if (r.width < 8 || r.height < 8) continue;
            if (r.top > 120) continue; // 关闭键只在右上角
            const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (hit && (el === hit || el.contains(hit))) return { x: Math.round(cx), y: Math.round(cy) };
          }
          return null;
        })(),
      }))()`).catch(() => null);
      if (!st || !st.active) return true;
      if (st.btn) {
        const landed = await this._approach({ x: st.btn.x, y: st.btn.y, w: 30, h: 30 });
        await this._clickAtCursor(landed);
      } else if (!escTried) {
        escTried = true;
        await this._pressKey('Escape', { code: 'Escape', vk: 27 });
      }
      // 面板淡出动画约 300ms，等它走完再判定
      await sleep(this.hz.isOff ? 400 : this.hz.rng.int(900, 1500));
    }
    return false;
  }

  /**
   * 读取在线简历弹层：滚轮逐段下滚直到内容不再增长（DOM 优先）。
   * 【已废弃 2026-10】Boss 简历正文在 canvas 里，innerText 恒为空，此方法永远读不到内容。
   * 保留签名以防外部引用，实际会抛出带指引的错误。
   */
  async readResumePanel({ maxRounds = 12 } = {}) {
    void maxRounds;
    const e = new Error('readResumePanel 已废弃：简历正文在 WASM canvas 里（DOM 无文本），请改用 openOnlineResume + shotResumeClip + OCR 流程');
    e.stage = 'read_resume';
    throw e;
  }

  /** 阅读停留：按内容长度给出一段自然阅读时间 */
  dwellOnContent(text, opts) {
    return this.hz.isOff ? 0 : this.hz.readDwell(String(text || '').length, opts);
  }

  /** 拟真思考停顿（供编排层使用） */
  think(kind = 'normal') { return this.hz.think(kind); }

  /** 小概率的长停顿（走神） */
  distraction() { return this.hz.distraction(); }

  // ---------------- 状态检测 ----------------

  async checkLogin() {
    const flag = this._q('login.loggedInFlag');
    const panel = this._q('login.loginPanel');
    const convItem = this._q('chat.conversationItem');
    const r = await this.client.evaluate(`(() => ({
      loggedFlag: !!document.querySelector(${JSON.stringify(flag)}),
      loginPanel: !!document.querySelector(${JSON.stringify(panel)}),
      // 未登录页通常出现"扫码登录/微信登录"等引导文案
      loginText: /扫码登录|微信登录|登录后查看|请先登录/.test((document.body ? document.body.innerText : '').slice(0, 4000)),
      // 会话列表有条目 = 一定是登录态（未登录看不到任何会话）
      hasConversation: !!document.querySelector(${JSON.stringify(convItem)}),
      url: location.href
    }))()`);
    const loggedIn = (r.loggedFlag || r.hasConversation) && !r.loginPanel && !r.loginText;
    return { loggedIn, ...r };
  }

  /** 页面是否出现风控提示词 */
  async detectRisk() {
    const words = this.sel.risk?.keywords || [];
    const txt = (await this.pageText()) || '';
    const hit = words.find((w) => txt.includes(w));
    return { risk: !!hit, keyword: hit || '' };
  }

  /**
   * 旁听页面自身发出的 JSON 响应（只读，不注入任何请求）。
   *
   * ⚠️ 安全警告：本方法会 send Network.enable，未经 Boss 反调试验证，且当前全仓库
   * **没有任何调用点**。启用前务必先做隔离实验确认不会触发风控 —— 参考 Runtime.enable 的教训。
   */
  async watchJsonResponses(urlIncludes, { onHit } = {}) {
    const pending = new Map();
    await this.client.send('Network.enable');
    const off1 = this.client.on('Network.responseReceived', (p) => {
      if (p.type !== 'XHR' && p.type !== 'Fetch') return;
      if (urlIncludes && !String(p.response.url || '').includes(urlIncludes)) return;
      pending.set(p.requestId, p);
      if (pending.size > 30) pending.delete(pending.keys().next().value);
    });
    const off2 = this.client.on('Network.loadingFinished', async (p) => {
      const meta = pending.get(p.requestId);
      if (!meta) return;
      pending.delete(p.requestId);
      try {
        const body = await this.client.send('Network.getResponseBody', { requestId: p.requestId });
        const text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 忽略 */ }
        if (onHit) onHit({ url: meta.response.url, json, text });
      } catch { /* body 可能已被丢弃，忽略 */ }
    });
    return () => { off1(); off2(); };
  }

  /** 检测接口响应里的风控 code（可配置 + 递归扫描，不写死） */
  inspectRiskCode(json, codes) {
    if (!json || typeof json !== 'object') return null;
    const list = codes && codes.length ? codes : [31, 37];
    const stack = [json];
    while (stack.length) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      for (const [k, v] of Object.entries(cur)) {
        if ((k === 'code' || k === 'statusCode') && list.includes(Number(v))) {
          return { code: Number(v), message: cur.message || cur.msg || '' };
        }
        if (v && typeof v === 'object') stack.push(v);
      }
    }
    return null;
  }
}

// 统计当前正在运行的 chrome.exe 数量（用于健康检查）
function countChrome() {
  try {
    const { execSync } = require('node:child_process');
    // timeout 兜底：cmd 异常挂起时不能拖死事件循环（health 端点同步调用它）
    const out = execSync('tasklist /FI "IMAGENAME eq chrome.exe" /NH 2>nul | find /C "chrome.exe"', { shell: 'cmd.exe', encoding: 'utf8', timeout: 5000, windowsHide: true });
    const n = parseInt(out.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  } catch { return 0; }
}

module.exports = { Browser, resolveChrome, CHROME_CANDIDATES, countChrome };
