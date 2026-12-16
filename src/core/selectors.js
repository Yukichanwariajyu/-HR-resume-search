'use strict';
// Boss直聘 页面选择器集中配置。
// 前端 DOM 一定会变，所以选择器不写死：优先读 data/selectors.json，缺失才回落到这里的默认值。
// 校准方式：在「配置 → 选择器」里改，或在运行日志里看定位失败的截图。

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  version: 1,
  updatedAt: '',
  chat: {
    urlIncludes: 'zhipin.com/web/chat',
    // 会话列表
    conversationList: '.chat-user-list, .user-list, [class*="conversation-list"]',
    conversationItem: '.geek-item, .chat-user-item, [class*="user-item"]',
    conversationItemUnread: '.geek-item.unread, .chat-user-item.unread, [class*="unread"]',
    conversationName: '.geek-name, .name, [class*="geek-name"]',
    conversationJob: '.source-job, .job-name, [class*="job-name"]',
    conversationPreview: '.push-text, .last-msg, [class*="push-text"]',
    conversationUnreadBadge: '.badge-count, [class*="badge"]',
    // 未读筛选
    unreadFilter: '[class*="unread-filter"], .filter-unread',
    // 聊天区
    // 2026-10-22 实测：真正可滚的是 .conversation-message（scrollH 386 / clientH 217）；
    // 旧默认值命中的是外层包裹节点（scrollHeight === clientHeight），滚不动。
    messageContainer: '.conversation-message, .chat-message-list, .message-list, [class*="message-list"]',
    messageItem: '.message-item, .item-friend, .item-myself, [class*="message-item"]',
    messageText: '.text, .message-text, [class*="text"]',
    messageFromSelfClassKey: 'item-myself',
    attachmentResumeCard: '.resume-card, .message-card-resume, [class*="resume-card"]',
    // 操作按钮
    // 2026-10-22 实测：Boss 改版后底部工具栏变成 .operate-icon-item > span.operate-btn，
    // 旧的 btn-request-resume / btn-not-suitable 在页面上已不存在（点了就报「元素定位失败」）。
    // 用按钮自身的稳定特征定位：「不合适」旁边固定带 .not-fit-wrap；「求简历」带 d-c="61025"。
    btnRequestResume: '[d-c="61025"] .operate-btn, [class*="btn-request-resume"], .btn-request-resume',
    // 点「求简历」后会弹一个确认浮层：「确定向牛人索取简历吗？取消 / 确定」。
    // 这个浮层是否出现，是判断按钮有没有真的被点动的唯一可靠信号
    // （工具栏按钮没有 disabled 属性/class，看 DOM 属性判断不出灰置状态）。
    requestResumeTip: '[d-c="61025"] .exchange-tooltip',
    requestResumeConfirmOk: '[d-c="61025"] .exchange-tooltip .boss-btn-primary',
    requestResumeConfirmCancel: '[d-c="61025"] .exchange-tooltip .boss-btn-outline',
    btnReject: '.operate-icon-item:has(.not-fit-wrap) .operate-btn, [class*="btn-not-suitable"], .btn-not-suitable',
    // 2026-10 实测：右上角「在线简历」是 a.btn.resume-btn-online（旧默认 [class*="online-resume"] 命中不了）
    btnViewOnlineResume: 'a.btn.resume-btn-online, [class*="online-resume"]',
    // 在线简历弹层：正文是 WASM 画进 canvas 的（DOM 无文本）。
    // 注意 resumePanelScroll 必须是精确的滚动容器 —— querySelector 按文档序返回，
    // 父级 .resume-detail-wrap 会先于内层出现，放同一个列表里会命中错误元素。
    resumePanel: '.resume-detail-wrap, [class*="resume-detail"]',
    resumePanelScroll: '.resume-detail.iframe-resume-detail',
    resumePanelScrollFallback: '[class*="resume-detail"]',
    resumePanelClose: '.dialog-wrap.active .close-btn, .close-btn',
    resumeIframe: '.resume-detail.iframe-resume-detail iframe[src*="c-resume"]',
    // 输入框
    inputBox: '.chat-input, [contenteditable="true"], textarea',
    sendButton: '[class*="btn-send"], .btn-send',
  },
  login: {
    // 已登录标志：顶部导航的用户头像/用户信息（2025-10 实测 .top-nav 内含头像 img 与用户名）
    loggedInFlag: '.top-nav img, [class*="top-nav"] img, [class*="user-nav"], .nav-figure, .user-info',
    loginPanel: '[class*="login-panel"], .login-dialog',
  },
  risk: {
    // 风控提示文案（命中即视为触发风控）
    keywords: ['操作过于频繁', '请稍后再试', '账号异常', '验证码', '安全验证', '系统繁忙'],
  },
};

function load(rootDir) {
  const override = path.join(rootDir, 'data', 'selectors.json');
  let merged = JSON.parse(JSON.stringify(DEFAULTS));
  if (fs.existsSync(override)) {
    try {
      const o = JSON.parse(fs.readFileSync(override, 'utf8'));
      merged = deepMerge(merged, o);
    } catch { /* 覆盖文件损坏时用默认值，不阻断运行 */ }
  }
  return merged;
}

function deepMerge(base, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      base[k] = deepMerge(base[k], v);
    } else {
      base[k] = v;
    }
  }
  return base;
}

module.exports = { load, DEFAULTS };
