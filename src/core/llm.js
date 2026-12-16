'use strict';
// LLM 客户端（OpenAI 兼容协议）—— 现在只用于「可选的连通性测试」，主流程已不依赖它。
//
// 2026-10-15 改造：简历评分与对话阶段判断全部本地化
//   - 简历评分  → src/core/resume-rubric.js（resume-analyzer 技能规则的确定性实现）
//   - 对话阶段  → rubric.classifyStage（规则 + 关键词）
// 因此不配 API Key 也能全自动跑完整流程，断网可用。
// 本文件保留，是想拿模型做二次校验或自建对照时，能直接用 ping 验证链路通不通。

const STAGES = ['first', 'received', 'chat', 'unclear'];

function extractJson(text) {
  if (!text) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.search(/[{[]/);
  if (start < 0) return null;
  const open = body[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  for (let i = start; i < body.length; i++) {
    if (body[i] === open) depth += 1;
    else if (body[i] === close) {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(body.slice(start, i + 1)); }
        catch { return null; }
      }
    }
  }
  return null;
}

class LlmClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.calls = 0;
    this.lastError = '';
  }

  get ready() {
    const c = this.getConfig().llm;
    return !!(c.enabled && c.apiKey && c.baseUrl && c.model);
  }

  async chat(messages, { json = false, temperature } = {}) {
    const cfg = this.getConfig().llm;
    if (!cfg.enabled) throw new Error('LLM 未启用（当前仅用于连通性测试，评分不受影响）');
    if (!cfg.apiKey) throw new Error('LLM API Key 未填写');

    const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs || 60000);
    this.calls += 1;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          messages,
          temperature: temperature ?? cfg.temperature ?? 0.2,
          ...(json ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: ctl.signal,
      });
      if (!res.ok) {
        const t = await res.text().catch(() => '');
        throw new Error(`LLM 返回 ${res.status}：${t.slice(0, 300)}`);
      }
      const data = await res.json();
      return { content: data?.choices?.[0]?.message?.content || '', usage: data?.usage || null };
    } finally {
      clearTimeout(timer);
    }
  }

  async ping() {
    const t0 = Date.now();
    const { content } = await this.chat([{ role: 'user', content: '只回复两个字：正常' }], { temperature: 0 });
    return { ok: true, latencyMs: Date.now() - t0, reply: content.trim().slice(0, 40) };
  }
}

module.exports = { LlmClient, extractJson, STAGES };
