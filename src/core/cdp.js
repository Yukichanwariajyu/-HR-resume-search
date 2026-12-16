'use strict';
// 零依赖 Chrome DevTools Protocol 客户端。
// 只做「连接 + 发指令 + 收响应」，不涉及任何业务语义。
// 用 Node 22 内置的全局 WebSocket，因此无需 ws 依赖。

const http = require('node:http');

function getJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch { reject(new Error(`CDP 端口响应不是合法 JSON：${body.slice(0, 160)}`)); }
      });
    });
    req.on('error', (e) => reject(new Error(`无法连接 CDP 端口 ${url}：${e.message}`)));
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`连接 ${url} 超时`)));
  });
}

async function listTargets(port) {
  const list = await getJson(`http://127.0.0.1:${port}/json/list`);
  return Array.isArray(list) ? list : [];
}

async function probePort(port) {
  try {
    const v = await getJson(`http://127.0.0.1:${port}/json/version`, 2500);
    return !!v.webSocketDebuggerUrl;
  } catch { return false; }
}

async function findPageTarget(port, urlIncludes) {
  const pages = (await listTargets(port)).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!urlIncludes) return pages[0] || null;
  return pages.find((t) => String(t.url || '').includes(urlIncludes)) || null;
}

class CdpClient {
  constructor(wsUrl, { defaultTimeoutMs = 30000 } = {}) {
    this.wsUrl = wsUrl;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this._seq = 0;
    this._pending = new Map();
    this._handlers = new Map();
    this._ws = null;
    this.onClose = null;
  }

  get connected() { return !!this._ws; }

  async connect() {
    if (this._ws) return this;
    const ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const ok = () => { ws.removeEventListener('error', bad); resolve(); };
      const bad = (e) => { ws.removeEventListener('open', ok); reject(new Error(`CDP 连接失败：${e.message || '未知错误'}`)); };
      ws.addEventListener('open', ok, { once: true });
      ws.addEventListener('error', bad, { once: true });
    });
    this._ws = ws;

    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id != null && this._pending.has(msg.id)) {
        const p = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        clearTimeout(p.timer);
        msg.error ? p.reject(new Error(`CDP ${msg.error.message}`)) : p.resolve(msg.result);
      } else if (msg.method) {
        const hs = this._handlers.get(msg.method);
        if (hs) for (const h of hs) { try { h(msg.params); } catch { /* 订阅方异常不应影响主流程 */ } }
      }
    });

    ws.addEventListener('close', () => {
      for (const [, p] of this._pending) { clearTimeout(p.timer); p.reject(new Error('CDP 连接已断开')); }
      this._pending.clear();
      this._ws = null;
      if (this.onClose) { try { this.onClose(); } catch { /* ignore */ } }
    });

    return this;
  }

  /** 订阅 CDP 事件，返回取消订阅函数 */
  on(method, handler) {
    if (!this._handlers.has(method)) this._handlers.set(method, new Set());
    this._handlers.get(method).add(handler);
    return () => this._handlers.get(method)?.delete(handler);
  }

  send(method, params = {}, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this._ws) return reject(new Error('CDP 未连接，无法发送 ' + method));
      const id = ++this._seq;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP 指令超时：${method}`));
      }, timeoutMs || this.defaultTimeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      this._ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** 在页面里执行 JS 表达式，返回 JSON 化后的值（timeoutMs 可用于渲染进程存活探测） */
  async evaluate(expression, { awaitPromise = true, timeoutMs } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise,
      userGesture: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      throw new Error('页面执行异常：' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result?.value;
  }

  async screenshot({ format = 'png', quality } = {}) {
    const r = await this.send('Page.captureScreenshot', { format, ...(quality ? { quality } : {}) }, 20000);
    return Buffer.from(r.data, 'base64');
  }

  close() {
    if (this._ws) { try { this._ws.close(); } catch { /* ignore */ } }
    this._ws = null;
  }
}

module.exports = { CdpClient, getJson, listTargets, probePort, findPageTarget };
