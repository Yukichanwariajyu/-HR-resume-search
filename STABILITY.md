# 长期稳定运行保障（Stability Guide）— 可选进阶方案

> **默认工作流**：直接双击 `启动.bat`，需要用时启动、不用就关，不需要任何守护机制。
>
> 本文档描述的是**可选的高阶方案**（看门狗 + 开机自启），仅在「希望服务常驻不挂」时才需要使用。如果你是按需启动/关闭，**不用看本文件**。

Boss 直聘招聘自动化助手（boss-recruit-agent）在 Windows 上跑成长期服务时，需要下面这套机制。本文档说明原理、命令和故障排查。

---

## 1. 整体架构

```
┌─────────────────────────────────────────────────────────┐
│  Windows 启动 / 用户登录                                  │
│       ↓                                                  │
│  任务计划程序（ONLOGON）                                   │
│       ↓                                                  │
│  启动-watchdog.bat                                        │
│       ↓                                                  │
│  node src/watchdog.js  ← 看门狗（独立进程，15s 探一次）    │
│       ↓ 失败时                                            │
│  kill 旧进程 → 清僵尸 chrome.exe → spawn 新进程            │
│       ↓                                                  │
│  node src/launch.js --browser --as-daemon  ← 主服务       │
│       ↓ 监听 127.0.0.1:39001                              │
│  http.createServer + /api/health + 前端静态                │
│       ↓                                                  │
│  Browser Pool (CDP) → Chrome.exe（真实浏览器实例）          │
└─────────────────────────────────────────────────────────┘
```

主服务和看门狗**解耦**：看门狗只通过 HTTP 健康检查和 PID 文件间接控制主服务。这样看门狗自己挂掉也不会带垮主服务；主服务挂掉看门狗能立刻拉起。

---

## 2. 三种启动方式

### 方式 A：临时调试（前台，最简单）
```bat
启动.bat
```
或 `node src\launch.js --browser` —— 关闭终端即停止。适合调代码、看日志。

### 方式 B：看门狗模式（手动起但有保护）
```bat
启动-watchdog.bat
```
看门狗在前台跑（看得到日志），主服务在后台跑。**关掉看门狗窗口 = 同时关掉主服务**。适合放在公司电脑一直开着的浏览器窗口里。

### 方式 C：开机自启（看门狗 + 后台，**推荐生产**）
```bat
安装-开机自启.bat
```
注册到 Windows 任务计划程序，`ONLOGON` 触发，以 `HIGHEST` 权限后台运行。**关机再开，服务自动拉起，无需登录**。卸载用 `卸载-开机自启.bat`。

---

## 3. 健康检查 / 监控

**`GET http://127.0.0.1:39001/api/health`**

返回 JSON：
```json
{
  "ok": true,
  "pid": 21584,
  "uptimeSec": 3600,
  "startedAt": "2026-10-15T05:38:00Z",
  "memoryMB": { "rss": 142, "heapUsed": 88 },
  "diskReportMB": 5.2,
  "chromeProcesses": 1,
  "running": false,
  "fatalErrors": 0,
  "version": "0.1.0"
}
```

| 字段 | 含义 | 阈值 |
|---|---|---|
| `ok` | 进程在响应 | 必须 true |
| `pid` | Node 进程 PID | —— |
| `uptimeSec` | 启动至今秒数 | —— |
| `memoryMB.rss` | 常驻内存 | **>700 看门狗重启** |
| `chromeProcesses` | 残留 chrome.exe 数量 | >5 时看门狗清理 |
| `fatalErrors` | uncaughtException 累计 | 短期上涨说明代码有 bug |

看门狗默认 15s 一次探测，连续 **3 次失败**触发重启；窗口 5 分钟内 **8 次**重启则停止重试（崩死循环保护）。

---

## 4. 关键文件

| 文件 | 作用 |
|---|---|
| `data/server.pid` | 当前主服务 PID（看门狗据此杀旧进程） |
| `data/logs/crash.log` | 主服务崩溃日志（uncaughtException + unhandledRejection） |
| `data/logs/watchdog.log` | 看门狗动作日志（探测失败、重启、清理僵尸等） |
| `data/WATCHDOG.STOP` | **手动让看门狗正常退出**（存在时看门狗看到就 exit 0） |
| `data/runs/YYYY-MM-DD*.json` | 运行明细（保留 90 天） |
| `data/reports/YYYY-MM-DD.{md,html}` | 每日报告（保留 30 天） |
| `data/logs/*.log` | 崩溃日志（保留 14 天） |

清理策略由 `src/cleanup.js` 提供：服务启动时跑一次，之后每 24h 跑一次。**不需要手动清理**。

---

## 5. 故障排查速查表

| 现象 | 排查 | 修复 |
|---|---|---|
| 浏览器打不开 39001 | `curl http://127.0.0.1:39001/api/health` | 没响应→看 `data/logs/crash.log` 最近一行 |
| 服务频繁重启 | `tail data/logs/watchdog.log` | 看「健康检查失败 reason=...」和「杀旧进程 PID=...」段 |
| 内存涨到 700MB+ | `curl /api/health` 看 `memoryMB.rss` | 看门狗会自动重启，重启后若还涨 → 检查 pipeline 是否漏关 CDP socket |
| chrome.exe 关不掉 | `tasklist /FI "IMAGENAME eq chrome.exe"` | 看门狗下次重启时会清；手动清：`taskkill /F /IM chrome.exe` |
| 启动报「已有实例在运行」 | `cat data/server.pid` → `tasklist /FI "PID eq <pid>"` | 旧进程还活着 → 结束它；或 `del data\server.pid` 后重试 |
| 看门狗无限重启 | `data/logs/crash.log` 一直涨 | 代码 bug。看日志最后一条 `kind=...` 和 `stack=...`。**临时让看门狗停下来**：创建 `data\WATCHDOG.STOP` 文件 |
| 报告页面打不开 JSON 文字 | `head -c 100 data\reports\YYYY-MM-DD.html` 看是不是 `{"ok":true...` | 服务端已加自动解包兜底；手动解包：`node -e "const j=require('fs').readFileSync('p','utf8');const o=JSON.parse(j);require('fs').writeFileSync('p',o.html)"` |

---

## 6. 配置项（环境变量，看门狗可调）

| 变量 | 默认 | 作用 |
|---|---|---|
| `WATCHDOG_PORT` | 39001 | 健康检查端口 |
| `WATCHDOG_INTERVAL_MS` | 15000 | 探测间隔 |
| `WATCHDOG_TIMEOUT_MS` | 5000 | 单次 HTTP 超时 |
| `WATCHDOG_FAIL_THRESHOLD` | 3 | 连续失败几次触发重启 |
| `WATCHDOG_MAX_RESTARTS` | 8 | 时间窗内最大重启次数 |
| `WATCHDOG_WINDOW_MS` | 300000 | 重启时间窗长度（默认 5 分钟） |

主服务通过 `--max-old-space-size=512` 限制堆内存。

---

## 7. 一句话总结

- **临时用**：双击 `启动.bat`
- **长期跑**：先双击 `安装-开机自启.bat` 一次，之后开机就自动起
- **遇到问题**：`curl http://127.0.0.1:39001/api/health` 看一眼，再看 `data/logs/`
