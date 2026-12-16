'use strict';

const $ = (id) => document.getElementById(id);
const api = {
  async get(p) { return (await fetch(p)).json(); },
  async post(p, body) {
    return (await fetch(p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    })).json();
  },
};

const C = {
  blue: '#2f6fed', green: '#1f9d63', amber: '#b8741a', red: '#c93a3a',
  purple: '#6b5bd2', gray: '#8b94a3',
};
const JOB_TYPE_LABEL = { tech: '技术', sales: '销售', marketing: '市场', general: '通用' };
let charts = {};
let config = null;
let lastStats = null;
let lastDash = null;
let hzProfiles = [];
let workdays = new Set([1, 2, 3, 4, 5, 6, 7]);
const DAY_LABELS = [['1', '周一'], ['2', '周二'], ['3', '周三'], ['4', '周四'], ['5', '周五'], ['6', '周六'], ['7', '周日']];

/* ---------------- theme ---------------- */
const THEME_KEY = 'bossAgentTheme';
const THEMES = ['mist', 'sage', 'mauve', 'sand'];
function applyTheme(name) {
  if (!THEMES.includes(name)) name = 'mist';
  document.body.dataset.theme = name;
  try { localStorage.setItem(THEME_KEY, name); } catch (_) {}
  document.querySelectorAll('.theme-dot').forEach((d) => {
    d.classList.toggle('on', d.dataset.theme === name);
  });
}
document.querySelectorAll('.theme-dot').forEach((d) => {
  d.addEventListener('click', () => applyTheme(d.dataset.theme));
});
try { applyTheme(localStorage.getItem(THEME_KEY) || 'mist'); } catch (_) { applyTheme('mist'); }
// 主题切换后图表也需要重绘（颜色从 CSS 变量读取）
const _origApply = applyTheme;
applyTheme = function (n) { _origApply(n); setTimeout(rerenderCharts, 30); };

/* ---------------- tabs ---------------- */
document.querySelectorAll('.tab').forEach((t) => {
  t.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((x) => x.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((x) => x.classList.remove('active'));
    t.classList.add('active');
    $('tab-' + t.dataset.tab).classList.add('active');
    if (t.dataset.tab === 'board') loadDashboard();
    if (t.dataset.tab === 'positions') loadPositionsTab();
    if (t.dataset.tab === 'dimensions') loadDimensionsTab();
    if (t.dataset.tab === 'run') syncCap();
    if (t.dataset.tab === 'report') loadReportList();
    // 配置页每次切入都重拉配置，确保岗位页刚保存的岗位/JD 能显示最新
    if (t.dataset.tab === 'config') loadConfig();
  });
});

$('btnHideRisk').addEventListener('click', () => $('riskBar').style.display = 'none');

/* ---------------- 运行控制：一个按钮三态 ---------------- */
/* 空闲「开始运行」→ 运行中「停止」（立即挂起）→ 停止后「继续运行」（解除并启动） */
let runState = false;
$('btnStart').addEventListener('click', async () => {
  if (guardStopped) { await continueRun(); return; }
  if (runState) { await stopRunNow(); return; }
  await startRun();
});

async function startRun() {
  // 选定目标岗位时走精准启动：清单里不属于该岗位的会话会被跳过（不计成功/失败）
  const targetId = $('runTargetPos').value || '';
  const r = targetId
    ? await api.post('/api/run/start-screening', { positionIds: [targetId] })
    : await api.post('/api/run/start');
  if (!r.ok) alert(r.error || '启动失败');
}

/* 停止：立即挂起（等价原来的紧急停止），正在进行的动作也停下 */
async function stopRunNow() {
  await api.post('/api/guard/stop', { reason: '界面手动停止' });
  await api.post('/api/run/stop');
  await refreshGuard();
  pushLog({ level: 'warn', msg: '已停止：所有外发动作立即挂起。点右上角「继续运行」可恢复' });
}

/* 继续运行：先解除停止，再启动新一轮 */
async function continueRun() {
  const r = await api.post('/api/guard/resume');
  if (r && r.ok === false) { alert('解除失败：' + (r.error || '未知错误')); return; }
  await refreshGuard();
  if (guardStopped) {
    alert('解除指令已下发，但停止状态仍然存在。\n多半是 data/STOP 文件删除被系统拦截，已按指纹标记为失效；若仍提示停止中，手动删除该文件后重试。');
    return;
  }
  pushLog({ level: 'info', msg: '已解除停止，外发节流恢复正常，连续失败计数已清零' });
  await startRun();
}

/* 「本次目标岗位」下拉：与 Boss 页面上手动选的岗位对应 */
function renderTargetPositions(positions) {
  const sel = $('runTargetPos');
  const prev = sel.value;
  const opts = positions.filter((p) => p.enabled !== false);
  sel.innerHTML = '<option value="">跟随清单（不额外过滤）</option>'
    + opts.map((p) => `<option value="${esc(p.jobId)}">${esc(p.jobName || p.jobId)}</option>`).join('');
  if (prev && opts.some((p) => p.jobId === prev)) sel.value = prev;
}

/* 把浏览器拉回消息列表页（已经在该页时不会重载，保留岗位筛选） */
$('btnNavChat').addEventListener('click', async () => {
  const r = await api.post('/api/nav-chat');
  if (!r.ok) { alert(r.error || '导航失败'); return; }
  pushLog({
    level: 'info',
    msg: r.navigated
      ? `已回到消息列表页（读到 ${r.conversations ?? 0} 个会话条目）`
      : `已经在消息列表页，未做导航（保留了页面上的筛选）`,
  });
});
$('btnOpenChrome').addEventListener('click', async () => {
  const r = await api.post('/api/open-chrome');
  pushLog({ level: r.ok ? 'info' : 'error', msg: r.ok ? `Chrome 已就绪，CDP 端口 ${r.port}` : `启动失败：${r.error}` });
  if (r.ok) alert('专用 Chrome 已启动。如果还没登录，请在弹出的窗口里手动登录 Boss直聘，然后回到这里点「开始运行」。');
  else alert(r.error);
});
$('btnClearLog').addEventListener('click', () => { $('console').innerHTML = ''; });

/* ---------------- 本次处理条数上限（试跑用） ---------------- */
function renderCapHint(cap) {
  const hint = $('runCapHint');
  if (!hint) return;
  hint.textContent = cap > 0
    ? `本次最多处理 ${cap} 条未读，到量自动收尾出报告；中途改动从下一条起生效`
    : '0 = 不限制；试跑填 10，处理完 10 条就自动收尾出报告，剩下的留到下次';
}
function applyCapValue(cap) {
  const v = Math.max(0, Math.floor(Number(cap) || 0));
  const input = $('runCap');
  if (input && document.activeElement !== input) input.value = v;
  renderCapHint(v);
  return v;
}
async function saveCap(cap) {
  const v = applyCapValue(cap);
  const r = await api.post('/api/config', { guard: { maxConversationsPerRun: v } });
  if (!r.ok) { alert(r.error || '保存失败'); return v; }
  config = r.config;
  const cfgInput = $('cfgMaxConv');
  if (cfgInput && document.activeElement !== cfgInput) cfgInput.value = v;
  pushLog({ level: 'info', msg: v > 0 ? `已设置本次最多处理 ${v} 条未读会话` : '已取消处理条数限制（清空全部未读）' });
  return v;
}
$('runCap').addEventListener('change', () => saveCap($('runCap').value));
async function syncCap() {
  try {
    const r = await api.get('/api/config');
    config = r.config;
    applyCapValue(config?.guard?.maxConversationsPerRun ?? 0);
  } catch { /* 服务未就绪时忽略 */ }
}

/* ---------------- 安全护栏控制 ---------------- */
async function refreshGuard() {
  const g = await api.get('/api/guard');
  if (g.ok) renderGuard(g);
  return g;
}

/* 停止状态：只做显示，解除入口收敛到顶栏那颗三态按钮（「继续运行」） */
let guardStopped = false;
$('pillStop').title = '当前处于停止状态；点右上角「继续运行」解除';
$('btnResetQuotaTop').addEventListener('click', () => $('btnResetQuota').click());
$('btnResetQuota').addEventListener('click', async () => {
  if (!confirm('把今日外发计数和连续失败计数清零？这只影响计数，不会解除紧急停止。')) return;
  await api.post('/api/guard/reset-quota');
  await refreshGuard();
});
$('btnClearCircuit').addEventListener('click', async () => {
  if (!confirm('清除风控熔断？请确认你已经手动检查过账号状态。')) return;
  await api.post('/api/guard/clear-circuit');
  await refreshGuard();
});
$('btnGuardRefresh').addEventListener('click', refreshGuard);

/* ---------------- 拟真预览 ---------------- */
$('btnHzPreview').addEventListener('click', async () => {
  const key = $('cfgHzProfile').value || 'standard';
  $('hzPreview').innerHTML = '<p class="hint">计算中…</p>';
  const r = await api.get('/api/humanize/preview?profile=' + encodeURIComponent(key));
  if (!r.ok) { $('hzPreview').innerHTML = '<p class="hint">预览失败</p>'; return; }
  const times = [];
  for (let i = 0; i < 40; i++) times.push(Math.round(r.think.p50 * (0.4 + Math.random() * 1.6)));
  const max = Math.max(...times, 1);
  $('hzPreview').innerHTML = `
    <table>
      <thead><tr><th>动作</th><th>样本</th></tr></thead>
      <tbody>
        <tr><td>鼠标移向一个按钮</td><td>${r.mouse.points} 个轨迹采样点 · ${r.mouse.durationMs} ms · 按下持续 ${r.mouse.pressMs} ms</td></tr>
        <tr><td>输入一句 24 字中文</td><td>${r.typing.chars} 次逐字符事件 · 约 ${(r.typing.totalMs / 1000).toFixed(1)} s</td></tr>
        <tr><td>滚动一屏简历</td><td>${r.scroll.ticks} 次滚轮事件 · 约 ${(r.scroll.totalMs / 1000).toFixed(1)} s</td></tr>
        <tr><td>随机停顿分布</td><td>p10 ${r.think.p10} ms · 中位 ${r.think.p50} ms · p90 ${r.think.p90} ms · 最长 ${r.think.max} ms</td></tr>
      </tbody>
    </table>
    <div class="hz-spark">${times.map((t) => `<i style="height:${Math.max(3, Math.round((t / max) * 34))}px"></i>`).join('')}</div>
    <p class="hint" style="margin:6px 0 0">右侧柱状为该画像下 40 次随机停顿的分布形状——集中在短时、偶发长尾，这是真人操作的特征。</p>`;
});

function barClass(pct) { return pct >= 100 ? 'over' : pct >= 80 ? 'warn' : ''; }

function renderGuard(g) {
  const q = g.quota || {};
  $('pillQuotaText').textContent = `今日外发 ${q.dailyUsed ?? 0}/${q.dailyCap ?? 0}`;

  const dailyPct = Math.min(100, ((q.dailyUsed || 0) / (q.dailyCap || 1)) * 100);
  const hourlyPct = Math.min(100, ((q.hourlyUsed || 0) / (q.hourlyCap || 1)) * 100);
  const failPct = Math.min(100, ((g.consecutiveFailures || 0) / 3) * 100);

  $('gDailyText').textContent = `${q.dailyUsed ?? 0} / ${q.dailyCap ?? 0}`;
  $('gDailyBar').style.width = dailyPct + '%';
  $('gDailyBar').className = barClass(dailyPct);

  $('gHourlyText').textContent = `${q.hourlyUsed ?? 0} / ${q.hourlyCap ?? 0}`;
  $('gHourlyBar').style.width = hourlyPct + '%';
  $('gHourlyBar').className = barClass(hourlyPct);

  const w = g.window || {};
  $('gWindowText').textContent = w.enabled ? `${w.start} ~ ${w.end}` : '未启用';
  $('gWindowBar').style.width = w.ok === false ? '100%' : w.enabled ? '100%' : '0%';
  $('gWindowBar').className = w.ok === false ? 'over' : w.enabled ? '' : '';
  $('gWindowNote').textContent = w.ok === false ? w.reason : (w.enabled ? '当前在允许时段内' : '未启用时段限制');

  $('gFailText').textContent = `${g.consecutiveFailures || 0} / 3`;
  $('gFailBar').style.width = failPct + '%';
  $('gFailBar').className = failPct >= 100 ? 'over' : failPct >= 66 ? 'warn' : '';

  const tags = [];
  tags.push(g.stopped
    ? `<span class="tag bad">紧急停止生效中 · ${esc(g.stopReason || '')}</span>`
    : '<span class="tag ok">未处于紧急停止</span>');
  tags.push(g.circuit
    ? `<span class="tag bad">风控熔断 · 剩余 ${(g.circuit.remainingMs / 3600000).toFixed(1)} 小时 · ${esc(g.circuit.reason)}</span>`
    : '<span class="tag ok">无风控熔断</span>');
  tags.push(q.runsToday ? `<span class="tag">今日已运行 ${q.runsToday} 轮</span>` : '<span class="tag">今日尚未运行</span>');
  if (g.humanize) {
    tags.push(`<span class="tag ${g.humanize.enabled ? 'ok' : 'warn'}">拟真交互：${esc(g.humanize.label)}${g.humanize.enabled ? '' : '（已关闭）'}</span>`);
  }
  const m = g.humanize?.stats;
  if (m && (m.moves || m.clicks || m.keys)) {
    tags.push(`<span class="tag">本轮动作：移动 ${m.moves} · 点击 ${m.clicks} · 按键 ${m.keys} · 滚动 ${m.scrolls}</span>`);
  }
  $('guardState').innerHTML = tags.join('');
  const run = g.run || {};
  $('guardHint').textContent = `本轮已外发 ${run.outbound || 0} 次 · 请求 ${run.requests || 0} 次 · 页面 ${run.pagesOpened || 0} 个`;

  // 顶栏 + 跨页签横幅状态
  guardStopped = !!g.stopped;
  $('pillStop').classList.toggle('hidden', !g.stopped);
  $('pillStopText').textContent = '已停止';

  renderRunButton();

  const banner = $('stopBanner');
  if (banner) {
    banner.classList.toggle('hidden', !g.stopped);
    if (g.stopped) {
      $('stopBannerReason').textContent = g.stopReason ? `触发原因：${g.stopReason}` : '触发原因：未记录';
    }
  }
}

/* 三态：停止后「继续运行」；运行中「停止」；否则「开始运行」 */
function renderRunButton() {
  const b = $('btnStart');
  if (!b) return;
  b.disabled = false;
  b.classList.remove('primary', 'danger', 'ok');
  if (guardStopped && runState) {
    // 已按停止、本轮还在收尾：此时点「继续运行」会撞上「已有任务在运行中」，
    // 所以先显示「停止中…」并禁用，等本轮真的退出再放行。
    b.textContent = '停止中…';
    b.classList.add('danger');
    b.disabled = true;
    b.title = '正在中止本轮，结束后按钮会变成「继续运行」';
    return;
  }
  if (guardStopped) {
    b.textContent = '继续运行';
    b.classList.add('ok');
    b.title = '解除停止并开始新一轮';
  } else if (runState) {
    b.textContent = '停止';
    b.classList.add('danger');
    b.title = '立即挂起：所有外发动作停下，正在进行的动作也中止';
  } else {
    b.textContent = '开始运行';
    b.classList.add('primary');
    b.title = '';
  }
}

function setRunning(on) {
  runState = !!on;
  renderRunButton();
  $('pillRun').classList.toggle('run', on);
  $('pillRunText').textContent = on ? '运行中' : '空闲';
  ['cfgChromePath','cfgPort','cfgUserDataDir','cfgChatUrl','cfgLlmBase','cfgLlmKey','cfgLlmModel',
   'cfgOutDaily','cfgOutHourly','cfgOutGap','cfgMaxConsecFail','cfgWhStart','cfgWhEnd',
   'cfgHzProfile','cfgHzDistract','cfgHzEnabled','cfgDryRun','cfgAutoReq','cfgAutoRej','cfgAutoCall']
    .forEach((id) => { const el = $(id); if (el) el.disabled = on; });
}

function pushLog(e) {
  const box = $('console');
  const div = document.createElement('div');
  div.className = 'l ' + (e.level || 'info');
  const t = e.ts ? new Date(e.ts).toLocaleTimeString('zh-CN', { hour12: false }) : new Date().toLocaleTimeString('zh-CN', { hour12: false });
  div.innerHTML = `<span class="ts">${t}</span><span class="msg"></span>`;
  div.querySelector('.msg').textContent = e.msg;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  while (box.children.length > 600) box.removeChild(box.firstChild);
}

/* ---------------- SSE ---------------- */
function connectEvents() {
  const es = new EventSource('/events');
  es.addEventListener('log', (ev) => pushLog(JSON.parse(ev.data)));
  es.addEventListener('phase', (ev) => {
    const { phase, label } = JSON.parse(ev.data);
    $('runPhaseLabel').textContent = label;
    document.querySelectorAll('.phase').forEach((el) => {
      const order = ['init', 'scan', 'cache', 'log', 'report'];
      const i = order.indexOf(el.dataset.phase);
      const cur = order.indexOf(phase);
      el.classList.toggle('done', i < cur);
      el.classList.toggle('active', i === cur);
    });
  });
  es.addEventListener('stats', (ev) => renderStats(JSON.parse(ev.data)));
  es.addEventListener('guard', (ev) => renderGuard(JSON.parse(ev.data)));
  es.addEventListener('report', async (ev) => {
    const d = JSON.parse(ev.data);
    renderReport(d.markdown);
    await loadDashboard();
  });
  es.addEventListener('finished', async () => {
    setRunning(false);
    await loadDashboard();
    await loadReportList();
  });
  es.onerror = () => { /* 断线由 EventSource 自动重连 */ };
}

/* ---------------- 实时统计 ---------------- */
function renderStats(s) {
  lastStats = s;
  const g = s.grade_distribution || {};
  $('miniStats').innerHTML = [
    ['已处理', s.total_processed], ['成功', s.success], ['失败', s.failed],
    ['跳过寒暄', s.skipped_chat], ['求简历', s.count_request_resume], ['已淘汰', s.count_rejected],
    ['A 级', g.A || 0], ['B 级', g.B || 0], ['C 级', g.C || 0], ['D 级', g.D || 0],
  ].map(([k, v]) => `<div class="ms"><label>${k}</label><b>${v ?? 0}</b></div>`).join('');
}

/* ---------------- 看板 ---------------- */
async function loadDashboard() {
  const d = await api.get('/api/dashboard');
  if (!d.ok) return;
  lastDash = d;
  const t = d.totals;

  const note = $('demoNote');
  note.style.display = d.demo ? '' : 'none';

  $('kpis').innerHTML = [
    ['累计运行', t.runs, '次'], ['累计处理', t.processed, '条'], ['成功', t.success, '条'],
    ['失败', t.failed, '条'], ['点击求简历', t.requestResume, '次'], ['直接淘汰', t.rejected, '人'],
  ].map(([k, v, u]) => `<div class="kpi"><label>${k}</label><b>${v}</b><span>${u}</span></div>`).join('');

  drawGrade(d.grades);
  drawDaily(d.daily);
  drawAction(t);
  drawFail(d.failStages);

  $('cntCross').textContent = d.crossPosition.length;
  $('cntManualC').textContent = d.manualC.length;
  $('cntFail').textContent = d.failures.length;

  // A / B 级优先推进名单
  const short = d.shortlist || [];
  $('cntShortlist').textContent = short.length;
  const scBody = $('tblShortlist').querySelector('tbody');
  scBody.innerHTML = short.length ? short.map((x) => {
    const color = x.grade === 'A' ? '#4F8970' : '#5574AC';
    const bg = x.grade === 'A' ? '#EAF4EE' : '#EDF2FA';
    const kw = x.kwRate != null ? `契合 ${esc(x.kwRate)}%${x.kwBonus ? ` (+${esc(x.kwBonus)})` : ''}` : '-';
    const hl = x.highlights?.length ? esc(x.highlights.slice(0, 2).join('；')) : '-';
    const act = x.action === 'request_resume'
      ? (x.autoActed ? '<span style="color:#4F8970">已点求简历</span>' : '<span class="hint">建议求简历</span>')
      : esc(x.action || '-');
    return `<tr>
      <td><span style="background:${bg};color:${color};padding:2px 8px;border-radius:999px;font-size:12px">${esc(x.grade)}</span></td>
      <td><b style="color:${color}">${esc(x.score ?? '-')}</b></td>
      <td>${esc(x.name)}</td>
      <td>${esc(x.position || '-')}</td>
      <td class="hint">${kw}</td>
      <td class="hint" style="max-width:320px">${hl}</td>
      <td>${act}</td>
    </tr>`;
  }).join('') : '<tr><td colspan="7" class="hint">还没有 A / B 级候选人</td></tr>';

  $('listCross').innerHTML = d.crossPosition.length
    ? d.crossPosition.slice().reverse().map((x) =>
        `<div class="item"><div>${esc(x.name)}<div class="t2">${esc(x.from || '-')} ${x.fromGrade}级 ${x.fromScore}分</div></div>
         <div style="text-align:right">${esc(x.to || '-')}<div class="t2">${x.toGrade}级 ${x.toScore}分</div></div></div>`).join('')
    : '<p class="empty">暂无数据</p>';

  $('listManualC').innerHTML = d.manualC.length
    ? d.manualC.slice().reverse().map((x) =>
        `<div class="item"><div>${esc(x.name)}<div class="t2">${esc(x.position || '-')}</div></div><div>${x.score} 分</div></div>`).join('')
    : '<p class="empty">暂无数据</p>';

  $('listFail').innerHTML = d.failures.length
    ? d.failures.slice().reverse().map((x) =>
        `<div class="item"><div>${esc(x.name)}<div class="t2">${esc(x.stage)}</div></div><div class="t2" style="max-width:55%">${esc(x.reason)}</div></div>`).join('')
    : '<p class="empty">暂无数据</p>';

  const tb = $('tblRuns').querySelector('tbody');
  tb.innerHTML = d.recentRuns.length ? d.recentRuns.map((r) =>
    `<tr><td class="mono">${esc(r.runId)}</td><td>${esc(r.date)}</td><td>${r.processed ?? 0}</td>
     <td>${r.success ?? 0}</td><td>${r.failed ?? 0}</td><td>${r.duration ?? 0}s</td>
     <td>${r.fatal ? '<span style="color:#c93a3a">中断</span>' : '<span style="color:#1f9d63">完成</span>'}</td></tr>`
  ).join('') : '<tr><td colspan="7" class="hint">还没有运行记录</td></tr>';
}

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ---------------- chart theme ---------------- */
// 从 CSS 变量读取主题色，主题切换时图表随主题变色
function themeColor(name) {
  return getComputedStyle(document.body).getPropertyValue('--' + name).trim();
}
const legendFont = { family: '-apple-system,"Microsoft YaHei",sans-serif', size: 12 };
function legendLabel(usePointStyle = true) {
  return { usePointStyle, pointStyle: 'circle', boxWidth: 8, boxHeight: 8, padding: 14, color: themeColor('text-2') || '#5D6678', font: legendFont };
}
const centerTextPlugin = {
  id: 'centerText',
  afterDraw(chart, args, opts) {
    if (chart.config.type !== 'doughnut') return;
    const { ctx, chartArea } = chart;
    const total = chart.data.datasets[0].data.reduce((a, b) => a + (b || 0), 0);
    if (!total) return;
    const x = (chartArea.left + chartArea.right) / 2;
    const y = (chartArea.top + chartArea.bottom) / 2;
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = themeColor('text') || '#2A3142';
    ctx.font = '500 24px -apple-system,"Microsoft YaHei",sans-serif';
    ctx.fillText(opts?.main ?? total, x, y - 4);
    ctx.fillStyle = themeColor('text-3') || '#8B95A8';
    ctx.font = '12px -apple-system,"Microsoft YaHei",sans-serif';
    ctx.fillText(opts?.sub ?? '累计', x, y + 16);
    ctx.restore();
  },
};
Chart.register(centerTextPlugin);

function baseOpts() {
  const line = themeColor('surface-3') || '#EEF2F8';
  const tick = themeColor('text-3') || '#8B95A8';
  return {
    responsive: true, maintainAspectRatio: false,
    layout: { padding: { top: 18, right: 4, bottom: 4, left: 4 } },
    plugins: { legend: { display: false } },
    scales: {
      x: {
        grid: { display: false }, ticks: { color: tick, font: { family: '-apple-system,"Microsoft YaHei",sans-serif', size: 11 } },
        border: { display: false },
      },
      y: {
        grid: { color: line, drawTicks: false },
        ticks: { color: tick, font: { family: '-apple-system,"Microsoft YaHei",sans-serif', size: 11 }, padding: 8 },
        border: { display: false }, beginAtZero: true,
      },
    },
  };
}


function drawGrade(g) {
  const data = [g.A || 0, g.B || 0, g.C || 0, g.D || 0];
  const empty = data.every((v) => v === 0);
  const colors = empty
    ? [themeColor('surface-3'), themeColor('surface-3'), themeColor('surface-3'), themeColor('surface-3')]
    : [themeColor('teal'), themeColor('indigo'), themeColor('apricot'), themeColor('rose')];
  if (charts.grade) charts.grade.destroy();
  charts.grade = new Chart($('chartGrade'), {
    type: 'doughnut',
    data: {
      labels: ['A 级 · 已发邀约', 'B 级 · 待跟进', 'C 级 · 边缘匹配', 'D 级 · 不合适'],
      datasets: [{
        data: empty ? [1, 1, 1, 1] : data,
        backgroundColor: colors,
        borderColor: themeColor('surface') || '#fff',
        borderWidth: 3, borderRadius: 6, spacing: 2,
        hoverOffset: 8,
      }],
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      cutout: '68%',
      plugins: {
        legend: { display: !empty, position: 'bottom', labels: legendLabel(true) },
        tooltip: { enabled: !empty, backgroundColor: themeColor('text') || '#2A3142', padding: 10, cornerRadius: 8, boxPadding: 6 },
        centerText: { main: data.reduce((a, b) => a + b, 0), sub: '简历总计' },
      },
    },
  });
}

function drawDaily(daily) {
  if (charts.daily) charts.daily.destroy();
  const labels = daily.map((d) => d.date.slice(5));
  const colors = [themeColor('teal'), themeColor('rose')];
  const max = Math.max(1, ...daily.map((d) => (d.success || 0) + (d.failed || 0)));
  charts.daily = new Chart($('chartDaily'), {
    type: 'bar',
    data: {
      labels,
      datasets: [
        { label: '成功', data: daily.map((d) => d.success), backgroundColor: colors[0], stack: 's', borderRadius: { topLeft: 0, topRight: 0, bottomLeft: 6, bottomRight: 6 }, borderSkipped: false, maxBarThickness: 22 },
        { label: '失败', data: daily.map((d) => d.failed), backgroundColor: colors[1], stack: 's', borderRadius: { topLeft: 6, topRight: 6 }, borderSkipped: false, maxBarThickness: 22 },
      ],
    },
    options: {
      ...baseOpts(),
      scales: {
        x: { ...baseOpts().scales.x, stacked: true },
        y: { ...baseOpts().scales.y, stacked: true, suggestedMax: Math.ceil(max * 1.2) },
      },
      plugins: {
        legend: { display: true, position: 'bottom', labels: legendLabel(true) },
        tooltip: { backgroundColor: themeColor('text'), padding: 10, cornerRadius: 8 },
      },
    },
  });
}

function drawAction(t) {
  if (charts.action) charts.action.destroy();
  const cats = ['点击求简历', '收到简历', '直接淘汰'];
  const vals = [t.requestResume, t.received, t.rejected];
  const colors = [themeColor('indigo'), themeColor('lilac'), themeColor('rose')];
  charts.action = new Chart($('chartAction'), {
    type: 'bar',
    data: {
      labels: cats,
      datasets: [{ data: vals, backgroundColor: colors, borderRadius: 8, borderSkipped: false, barThickness: 18, categoryPercentage: 0.7 }],
    },
    options: {
      ...baseOpts(), indexAxis: 'y',
      scales: {
        x: { ...baseOpts().scales.y, grid: { color: themeColor('surface-3'), drawTicks: false } },
        y: { grid: { display: false }, ticks: { color: themeColor('text-2'), font: { family: '-apple-system,"Microsoft YaHei",sans-serif', size: 12 } }, border: { display: false } },
      },
      plugins: { legend: { display: false }, tooltip: { backgroundColor: themeColor('text'), padding: 10, cornerRadius: 8 } },
    },
  });
}

function drawFail(stages) {
  if (charts.fail) charts.fail.destroy();
  const entries = Object.entries(stages || {});
  const labels = entries.length ? entries.map(([k]) => k) : ['暂无失败'];
  const data = entries.length ? entries.map(([, v]) => v) : [0];
  charts.fail = new Chart($('chartFail'), {
    type: 'bar',
    data: {
      labels,
      datasets: [{ data, backgroundColor: themeColor('apricot'), borderRadius: 8, borderSkipped: false, barThickness: entries.length ? Math.max(10, Math.min(18, 180 / entries.length)) : 18, categoryPercentage: 0.7 }],
    },
    options: {
      ...baseOpts(), indexAxis: 'y',
      scales: {
        x: { ...baseOpts().scales.y, grid: { color: themeColor('surface-3'), drawTicks: false } },
        y: { grid: { display: false }, ticks: { color: themeColor('text-2'), font: { family: '-apple-system,"Microsoft YaHei",sans-serif', size: 11 } }, border: { display: false } },
      },
      plugins: { legend: { display: false }, tooltip: { backgroundColor: themeColor('text'), padding: 10, cornerRadius: 8 } },
    },
  });
}

// 主题切换后重新绘制所有图表（颜色从 CSS 变量实时读取）
function rerenderCharts() {
  if (!lastDash) return;
  drawGrade(lastDash.grades || {});
  drawDaily(lastDash.daily || []);
  drawAction(lastDash.totals || {});
  drawFail(lastDash.failStages || {});
}


$('btnRefreshBoard').addEventListener('click', loadDashboard);

/* ---------------- 报告 ---------------- */
async function loadReportList() {
  const r = await api.get('/api/reports');
  const list = r.reports || [];
  const sel = $('reportSelect');
  sel.innerHTML = list.map((x) => {
    const tag = x.hasHtml ? ' · 可视化' : (x.hasMd ? ' · 仅文本' : '');
    return `<option value="${x.date}">${x.date}${tag}</option>`;
  }).join('') || '<option value="">暂无报告</option>';
  if (list.length) loadReport();
}
$('btnLoadReport').addEventListener('click', loadReport);
$('btnCopyReport').addEventListener('click', async () => {
  const md = $('reportBody').dataset.md || '';
  if (!md) return;
  await navigator.clipboard.writeText(md);
  $('btnCopyReport').textContent = '已复制';
  setTimeout(() => { $('btnCopyReport').textContent = '复制'; }, 1200);
});
async function loadReport() {
  const date = $('reportSelect').value;
  if (!date) return;
  // iframe（主视图）和 markdown 都同时刷
  loadHtmlReport(date);
  const r = await api.get('/api/report?name=' + encodeURIComponent(date + '.md'));
  if (r.ok) renderReport(r.markdown);
  else renderReport('# 该日期无 markdown 报告\n\n（可视化报告上方已自动加载）');
}
function renderReport(md) {
  $('reportBody').dataset.md = md;
  $('reportBody').innerHTML = window.marked ? marked.parse(md) : `<pre class="mono">${esc(md)}</pre>`;
}

async function loadHtmlReport(date, forceShow = true) {
  if (!date) return;
  $('htmlReportFrame').srcdoc = '<p style="padding:60px 20px;text-align:center;color:var(--text-3);font:13px sans-serif;">加载中…</p>';
  const fileResp = await fetch('/api/report-html?date=' + encodeURIComponent(date));
  if (fileResp.ok) {
    const html = await fileResp.text();
    $('htmlReportFrame').srcdoc = html;
  } else {
    const r = await api.get('/api/report-html-data?date=' + encodeURIComponent(date));
    if (r.ok) {
      $('htmlReportFrame').srcdoc = r.html;
    } else {
      $('htmlReportFrame').srcdoc = `<div style="padding:60px 20px;text-align:center;color:var(--rose);font:13px sans-serif;">${esc(r.error || '该日期无运行记录')}</div>`;
    }
  }
}
$('btnOpenHtmlNew').addEventListener('click', () => {
  const date = $('reportSelect').value;
  if (!date) return;
  window.open('/api/report-html?date=' + encodeURIComponent(date), '_blank');
});

/* ---------------- 配置 ---------------- */
async function loadConfig() {
  const r = await api.get('/api/config');
  config = r.config;
  const c = config;
  $('cfgChromePath').value = c.profile.chromePath || '';
  $('cfgPort').value = c.profile.cdpPort;
  $('cfgUserDataDir').value = c.profile.userDataDir || '';
  $('cfgChatUrl').value = c.profile.chatUrl || 'https://www.zhipin.com/web/chat/index';
  $('cfgAutoGoto').checked = c.profile.autoGotoChat !== false;
  renderTargetPositions(c.positions || []);
  $('cfgLlmEnabled').checked = !!c.llm.enabled;
  $('cfgLlmBase').value = c.llm.baseUrl || '';
  $('cfgLlmKey').value = c.llm.apiKey || '';
  $('cfgLlmModel').value = c.llm.model || '';
  $('cfgLlmTimeout').value = c.llm.timeoutMs;
  const g = c.guard;
  $('cfgMaxReq').value = g.maxRequestsPerRun;
  $('cfgMaxPage').value = g.maxPagesPerRun;
  $('cfgMaxConv').value = g.maxConversationsPerRun ?? 0;
  applyCapValue(g.maxConversationsPerRun ?? 0);
  $('cfgMaxMin').value = g.maxRuntimeMinutes;
  $('cfgPerMsg').value = g.perMessageTimeoutMs;
  $('cfgRetry').value = g.maxRetries;
  $('cfgCbHours').value = g.circuitBreakerHours;
  $('cfgOutDaily').value = g.maxOutboundPerDay;
  $('cfgOutHourly').value = g.maxOutboundPerHour;
  $('cfgOutGap').value = Math.round((g.minGapBetweenOutboundMs || 0) / 1000);
  $('cfgMaxConsecFail').value = g.maxConsecutiveFailures;
  $('cfgWhEnabled').checked = !!g.workingHours?.enabled;
  $('cfgWhStart').value = g.workingHours?.start || '08:30';
  $('cfgWhEnd').value = g.workingHours?.end || '22:00';
  workdays = new Set((g.workingHours?.days || [1, 2, 3, 4, 5, 6, 7]).map(String));
  renderWorkdays();

  await loadHzProfiles();
  const hz = c.humanize || {};
  $('cfgHzEnabled').checked = hz.enabled !== false;
  $('cfgHzProfile').value = hz.profile || 'standard';
  $('cfgHzDistract').value = hz.distractRate == null ? '' : hz.distractRate;
  updateHzDesc();
  const gr = c.grading;
  $('cfgThA').value = gr.thresholds.A;
  $('cfgThB').value = gr.thresholds.B;
  $('cfgThC').value = gr.thresholds.C;
  $('cfgDryRun').checked = !!gr.dryRun;
  $('cfgAutoReq').checked = !!gr.autoRequestResume;
  $('cfgAutoRej').checked = !!gr.autoReject;
  $('cfgAutoCall').checked = !!gr.autoSendThankYou;
  $('cfgReadResumeOnChat').checked = gr.readResumeOnChat !== false;
  $('cfgAutoActOnChat').checked = !!gr.autoActOnChat;
  $('cfgWebhook').value = c.notify.webhookUrl || '';
  $('cfgChannel').value = c.notify.channel || 'generic';
  $('cfgScriptReceived').value = c.scripts.received_resume || '';
  $('cfgScriptRequest').value = c.scripts.request_resume || '';
  $('cfgScriptAsk').value = c.scripts.ask_availability || '';
  $('cfgReqDelay').value = Number.isFinite(+gr.requestResumeDelayMs) ? gr.requestResumeDelayMs : 1000;
  const spr = await api.get('/api/selectors');
  $('cfgSelectors').value = JSON.stringify(spr.selectors, null, 2);
}

/* ---------------- 拟真画像与工作日 ---------------- */
async function loadHzProfiles() {
  const r = await api.get('/api/humanize');
  hzProfiles = r.profiles || [];
  $('cfgHzProfile').innerHTML = hzProfiles
    .map((p) => `<option value="${esc(p.key)}">${esc(p.label)}</option>`).join('');
}

function updateHzDesc() {
  const key = $('cfgHzProfile').value;
  const p = hzProfiles.find((x) => x.key === key);
  $('hzProfileDesc').textContent = p ? p.description : '';
}

$('cfgHzProfile').addEventListener('change', () => { updateHzDesc(); });

function renderWorkdays() {
  $('cfgWhDays').innerHTML = DAY_LABELS
    .map(([v, l]) => `<span class="day ${workdays.has(v) ? 'on' : ''}" data-day="${v}">${l}</span>`).join('');
  $('cfgWhDays').querySelectorAll('.day').forEach((el) => {
    el.addEventListener('click', () => {
      const d = el.dataset.day;
      if (workdays.has(d)) workdays.delete(d); else workdays.add(d);
      renderWorkdays();
    });
  });
}

$('btnDetectChrome').addEventListener('click', () => {
  const p = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'];
  $('cfgChromePath').value = p[0];
  $('cfgHint').textContent = '已填入常见路径。如果启动失败，请手动改成你机器上的实际路径。';
});

$('btnSaveConfig').addEventListener('click', async () => {
  const patch = {
    profile: {
      chromePath: $('cfgChromePath').value.trim(),
      cdpPort: +$('cfgPort').value || 9222,
      userDataDir: $('cfgUserDataDir').value.trim(),
      chatUrl: $('cfgChatUrl').value.trim() || 'https://www.zhipin.com/web/chat/index',
      autoGotoChat: $('cfgAutoGoto').checked,
    },
    llm: {
      enabled: $('cfgLlmEnabled').checked,
      baseUrl: $('cfgLlmBase').value.trim(),
      apiKey: $('cfgLlmKey').value.trim(),
      model: $('cfgLlmModel').value.trim(),
      timeoutMs: +$('cfgLlmTimeout').value || 60000,
    },
    guard: {
      maxRequestsPerRun: +$('cfgMaxReq').value || 500,
      maxPagesPerRun: +$('cfgMaxPage').value || 20,
      // 0 = 不限制（注意不能用 || 兜底，否则填 0 会被顶成默认值）
      maxConversationsPerRun: Math.max(0, Math.floor(+$('cfgMaxConv').value || 0)),
      maxRuntimeMinutes: +$('cfgMaxMin').value || 90,
      perMessageTimeoutMs: +$('cfgPerMsg').value || 120000,
      maxRetries: +$('cfgRetry').value || 3,
      circuitBreakerHours: +$('cfgCbHours').value || 12,
      // 行为节流
      maxOutboundPerDay: +$('cfgOutDaily').value || 60,
      maxOutboundPerHour: +$('cfgOutHourly').value || 12,
      minGapBetweenOutboundMs: (+$('cfgOutGap').value || 20) * 1000,
      maxConsecutiveFailures: +$('cfgMaxConsecFail').value || 3,
      workingHours: {
        enabled: $('cfgWhEnabled').checked,
        start: $('cfgWhStart').value.trim() || '08:30',
        end: $('cfgWhEnd').value.trim() || '22:00',
        days: [...workdays].map(Number).sort((a, b) => a - b),
      },
    },
    humanize: {
      enabled: $('cfgHzEnabled').checked,
      profile: $('cfgHzProfile').value || 'standard',
      distractRate: $('cfgHzDistract').value === '' ? null : Math.max(0, Math.min(1, +$('cfgHzDistract').value)),
    },
    grading: {
      thresholds: { A: +$('cfgThA').value || 90, B: +$('cfgThB').value || 72, C: +$('cfgThC').value || 55 },
      dryRun: $('cfgDryRun').checked,
      autoRequestResume: $('cfgAutoReq').checked,
      autoReject: $('cfgAutoRej').checked,
      autoSendThankYou: $('cfgAutoCall').checked,
      readResumeOnChat: $('cfgReadResumeOnChat').checked,
      autoActOnChat: $('cfgAutoActOnChat').checked,
      // 允许填 0（发完立即点），不能因为 0 的假值特性被顶回默认 1000
      requestResumeDelayMs: Math.max(0, Math.floor(+$('cfgReqDelay').value || 0)),
    },
    notify: { webhookUrl: $('cfgWebhook').value.trim(), channel: $('cfgChannel').value },
    scripts: {
      received_resume: $('cfgScriptReceived').value,
      request_resume: $('cfgScriptRequest').value,
      ask_availability: $('cfgScriptAsk').value,
    },
    // 注意：岗位与共享 JD 由「岗位」Tab 专职管理，这里不再提交，
    // 避免配置页用旧数据把岗位页刚保存的内容覆盖回去。
  };
  const r = await api.post('/api/config', patch);
  if (r.ok) config = r.config;
  // 配置页与运行页共用同一个「处理条数上限」，保存后同步到运行页控件
  if (r.ok) applyCapValue(r.config?.guard?.maxConversationsPerRun ?? 0);
  $('cfgHint').textContent = r.ok ? '已保存 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) : '保存失败';
});

$('btnSaveSelectors').addEventListener('click', async () => {
  try {
    const sel = JSON.parse($('cfgSelectors').value);
    await api.post('/api/selectors', { selectors: sel });
    $('selHint').textContent = '已保存，下次运行生效';
  } catch (e) { $('selHint').textContent = 'JSON 格式错误：' + e.message; }
});

$('btnTestLlm').addEventListener('click', async () => {
  const button = $('btnTestLlm');
  button.disabled = true;
  $('cfgHint').textContent = '正在测试 LLM 连通性…';
  try {
    const r = await api.post('/api/llm/ping', {
      llm: {
        enabled: $('cfgLlmEnabled').checked,
        baseUrl: $('cfgLlmBase').value.trim(),
        apiKey: $('cfgLlmKey').value.trim(),
        model: $('cfgLlmModel').value.trim(),
        timeoutMs: +$('cfgLlmTimeout').value || 60000,
      },
    });
    $('cfgHint').textContent = r.ok
      ? `LLM 连通正常：${r.latencyMs}ms，返回「${r.reply}」`
      : `LLM 测试失败：${r.error || '未知错误'}`;
  } catch (e) {
    $('cfgHint').textContent = `LLM 测试失败：${e.message || '服务暂不可用'}`;
  } finally {
    button.disabled = false;
  }
});

$('btnDiagnose').addEventListener('click', async () => {
  $('btnDiagnose').disabled = true;
  $('cfgHint').textContent = '自检中，请稍候…';
  try {
    const r = await api.post('/api/diagnose');
    $('diagCard').style.display = '';
    $('diagBody').innerHTML = r.steps.map((s) =>
      `<div class="diag-step"><span class="diag-badge ${s.ok ? '' : 'bad'}">${s.ok ? '通过' : '需处理'}</span>
       <div><b style="font-weight:500">${esc(s.name)}</b><div class="hint">${esc(s.detail)}</div></div></div>`
    ).join('');
    $('cfgHint').textContent = '自检完成';
  } catch (e) { $('cfgHint').textContent = '自检失败：' + e.message; }
  finally { $('btnDiagnose').disabled = false; }
});

/* ---------------- 初始化 ---------------- */
async function pollStatus() {
  try {
    const s = await api.get('/api/run/status');
    setRunning(!!s.running);
    if (s.envelope) renderGuard({ ...s.envelope, humanize: s.humanize });
    if (s.guard) {
      const g = s.guard;
      const maxReq = config?.guard?.maxRequestsPerRun ?? 500;
      const maxPage = config?.guard?.maxPagesPerRun ?? 20;
      $('bgReq').textContent = `${g.requests} / ${maxReq}`;
      $('bgPage').textContent = `${g.pagesOpened} / ${maxPage}`;
      $('bgDone').textContent = `${s.stats?.total_processed ?? 0}`;
      // 有处理条数上限时显示「已处理 / 上限」，进度条按上限走
      const capNow = s.stats?.conversation_cap ?? (config?.guard?.maxConversationsPerRun ?? 0);
      if (capNow > 0) $('bgDone').textContent = `${s.stats?.total_processed ?? 0} / ${capNow}`;
      const reqPct = Math.min(100, (g.requests / (maxReq || 500)) * 100);
      const pagePct = Math.min(100, (g.pagesOpened / (maxPage || 20)) * 100);
      $('bgReqBar').style.width = reqPct + '%';
      $('bgPageBar').style.width = pagePct + '%';
      $('bgReqBar').className = reqPct > 90 ? 'over' : reqPct > 70 ? 'warn' : '';
      $('bgPageBar').className = pagePct > 90 ? 'over' : pagePct > 70 ? 'warn' : '';
      const done = s.stats?.total_processed ?? 0;
      const total = done + (s.stats?.remaining ?? 0);
      const donePct = capNow > 0
        ? Math.min(100, (done / capNow) * 100)
        : (total ? Math.min(100, (done / total) * 100) : 0);
      $('bgDoneBar').style.width = donePct + '%';
      $('bgDoneBar').className = s.stats?.cap_reached ? 'warn' : '';
    }
    if (s.circuit) {
      $('pillCircuit').classList.remove('hidden');
      $('pillCircuitText').textContent = `风控熔断 · 剩余 ${(s.circuit.remainingMs / 3600000).toFixed(1)} 小时`;
    } else $('pillCircuit').classList.add('hidden');
    if (s.stats) renderStats(s.stats);
  } catch { /* 服务未就绪时忽略 */ }
}

/* ============================================================
   「岗位」Tab：可视化岗位卡片 + 抽屉编辑 + 精准启动筛选
   ============================================================ */

const posState = {
  summary: [],          // GET /api/positions/summary 返回
  filter: 'all',
  search: '',
  selected: new Set(), // 批量筛选用
  drawer: { open: false, jobId: null, original: null, keywords: [] },
};

// 与 src/core/resume-rubric.js 的 KW_DEFAULTS 保持一致（前端只用于默认值与预览文案）
const KW_DEFAULT = { gate: 40, bonus: 15, penalty: 25, floor: 25 };
const KW_BONUS_MAX = 30;

// 硬门槛筛选的选项（与 resume-rubric.js 的 HARD_* 保持一致）
const HARD_DEGREE_LABEL = { college: '大专及以上', bachelor: '本科及以上', master: '硕士及以上', phd: '博士' };
const HARD_YEAR_LABEL = { '1-3': '1-3年', '3-5': '3-5年', '5-8': '5-8年', '8-10': '8-10年', '10+': '10年以上' };
const freshHardFilter = () => ({ enabled: false, degrees: [], yearRanges: [], schools: [], gender: 'any', jobHop: 'any', genderSelector: '' });

async function loadPositionsTab() {
  if (!config) config = (await api.get('/api/config')).config;
  const [cfgR, sumR] = await Promise.all([
    api.get('/api/config'),
    api.get('/api/positions/summary'),
  ]);
  config = cfgR.config;
  posState.summary = sumR.positions || [];
  renderPosKpis();
  renderPosFilters();
  renderPosGrid();
  renderSharedJdV2();
  renderTargetPositions(config.positions || []);
}

function renderPosKpis() {
  const list = config?.positions || [];
  const enabled = list.filter((p) => p.enabled !== false).length; // 默认启用
  const compare = list.filter((p) => p.inComparison).length;
  const sharedGroups = Object.keys(config?.sharedJd || {}).length;
  const noJd = list.filter((p) => !p.jdText && !config.sharedJd?.[p.group]).length;
  $('posKpis').innerHTML = [
    ['岗位总数', list.length, '个'],
    ['已启用筛选', enabled, '个'],
    ['参与对比', compare, '个'],
    ['共享 JD 分组', sharedGroups, '组'],
  ].map(([k, v, u]) => `<div class="kpi"><label>${k}</label><b>${v}</b><span>${u}</span></div>`).join('') +
    (noJd ? `<div class="kpi" style="background:var(--red-bg);border-color:#f3c9c9"><label>缺 JD</label><b style="color:var(--red)">${noJd}</b><span>个岗位</span></div>` : '');
}

function renderPosFilters() {
  const list = config?.positions || [];
  const cnt = {
    all: list.length,
    enabled: list.filter((p) => p.enabled !== false).length,
    compare: list.filter((p) => p.inComparison).length,
    withJd: list.filter((p) => p.jdText || config.sharedJd?.[p.group]).length,
    noJd: list.filter((p) => !p.jdText && !config.sharedJd?.[p.group]).length,
  };
  $('fcntAll').textContent = cnt.all;
  $('fcntEnabled').textContent = cnt.enabled;
  $('fcntCompare').textContent = cnt.compare;
  $('fcntJd').textContent = cnt.withJd;
  $('fcntNoJd').textContent = cnt.noJd;
}

function getSummary(jobId) {
  return posState.summary.find((s) => s.jobId === jobId) || { jobId, manualC: 0, crossOut: 0, crossIn: 0, fail: 0, lastRunAt: 0, runCount: 0, filteredOut: 0 };
}

function visiblePositions() {
  const list = config?.positions || [];
  const kw = posState.search.trim().toLowerCase();
  return list.filter((p) => {
    // filter
    if (posState.filter === 'enabled' && p.enabled === false) return false;
    if (posState.filter === 'compare' && !p.inComparison) return false;
    if (posState.filter === 'withJd' && !(p.jdText || config.sharedJd?.[p.group])) return false;
    if (posState.filter === 'noJd' && (p.jdText || config.sharedJd?.[p.group])) return false;
    if (!kw) return true;
    const hay = [p.jobId, p.jobName, p.group, ...(p.keywords || [])].join(' ').toLowerCase();
    return hay.includes(kw);
  });
}

function renderPosGrid() {
  const grid = $('posGrid');
  const list = visiblePositions();
  $('posEmpty').style.display = list.length ? 'none' : 'block';
  grid.innerHTML = '';
  if (!list.length) return;

  for (const p of list) {
    const sum = getSummary(p.jobId);
    const hasJd = !!(p.jdText || config.sharedJd?.[p.group]);
    const enabled = p.enabled !== false;
    const targets = (p.compareTargets || []).filter((id) => id !== p.jobId);
    const kwGate = p.kwGate ?? KW_DEFAULT.gate;
    const kwBonus = p.kwBonus ?? KW_DEFAULT.bonus;

    const node = document.createElement('div');
    node.className = 'pos-card ' + (enabled ? '' : 'disabled') + (hasJd ? '' : ' no-jd');
    node.dataset.jid = p.jobId;
    node.innerHTML = `
      <div class="pos-card-head">
        <label class="pos-check"><input type="checkbox" class="pos-pick" data-jid="${esc(p.jobId)}" ${posState.selected.has(p.jobId) ? 'checked' : ''}></label>
        <div class="pos-card-title">
          <div class="jobname">${esc(p.jobName || '(未命名)')}</div>
          <div class="jobid">${esc(p.jobId)} · ${esc(p.group || '未分组')} · ${esc(JOB_TYPE_LABEL[p.jobType || 'tech'] || '技术')}岗</div>
        </div>
        <label class="pos-switch ${enabled ? 'on' : ''}" title="${enabled ? '已启用筛选' : '已停用'}">
          <input type="checkbox" class="pos-enabled" data-jid="${esc(p.jobId)}" ${enabled ? 'checked' : ''}>
          <span></span>
        </label>
      </div>

      <div class="pos-tags">
        ${(p.keywords || []).slice(0, 6).map((k) => `<span class="kw">${esc(k)}</span>`).join('') || '<span class="hint">无关键词</span>'}
        ${(p.keywords || []).length > 6 ? `<span class="kw more">+${p.keywords.length - 6}</span>` : ''}
        ${((config.hardFilter && config.hardFilter.enabled) || (p.hardFilter && p.hardFilter.enabled)) ? '<span class="tag" style="border-color:var(--rose-bd);color:var(--rose-d)">硬门槛</span>' : ''}
      </div>

      <div class="pos-jd">${hasJd ? esc(truncate(p.jdText || config.sharedJd[p.group], 90)) : '<span style="color:var(--red)">⚠ 缺 JD，分组也没有共享 JD</span>'}</div>

      <div class="pos-kwfit">
        <span>关键词契合</span>
        <span class="kw-meter"><i style="width:${Math.min(100, Math.max(0, kwGate))}%"></i></span>
        <span>≥ ${kwGate}% → ${kwBonus > 0 ? `+${kwBonus} 分` : '不加分'}</span>
        ${p.vetoRules ? '<span class="tag">自定义否决</span>' : ''}
      </div>

      <div class="pos-compare">
        <label class="check"><input type="checkbox" class="pos-compare-flag" data-jid="${esc(p.jobId)}" ${p.inComparison ? 'checked' : ''}> 参与横向对比</label>
        ${p.inComparison ? `<div class="compare-targets">→ ${targets.length ? targets.map((id) => { const t = (config.positions || []).find((x) => x.jobId === id); return `<span class="target">${esc(t?.jobName || id)}</span>`; }).join('') : '<span class="hint">未指定目标（只能被「源」，不能被「目标」）</span>'}</div>` : ''}
      </div>

      <div class="pos-stats">
        ${statCell('C 待人工', sum.manualC, 'amber')}
        ${statCell('跨推入', sum.crossIn, 'blue')}
        ${statCell('跨推出', sum.crossOut, 'purple')}
        ${statCell('失败', sum.fail, 'red')}
      </div>

      <div class="pos-foot">
        <span class="hint">${sum.lastRunAt ? `上次运行：${timeAgo(sum.lastRunAt)}` : '从未运行'} · 累计 ${sum.runCount} 轮${sum.filteredOut ? ` · 跳过 ${sum.filteredOut}` : ''}</span>
        <div class="row">
          <button class="btn tiny ghost pos-edit" data-jid="${esc(p.jobId)}">编辑</button>
          <button class="btn tiny primary pos-start" data-jid="${esc(p.jobId)}">立即筛选</button>
        </div>
      </div>
    `;
    grid.appendChild(node);
  }

  // 事件绑定
  grid.querySelectorAll('.pos-edit').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    openPosDrawer(b.dataset.jid);
  }));
  grid.querySelectorAll('.pos-start').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    startScreening([b.dataset.jid]);
  }));
  grid.querySelectorAll('.pos-pick').forEach((c) => c.addEventListener('change', (e) => {
    if (e.target.checked) posState.selected.add(e.target.dataset.jid);
    else posState.selected.delete(e.target.dataset.jid);
    updateBatchBtn();
  }));
  grid.querySelectorAll('.pos-enabled').forEach((c) => c.addEventListener('change', (e) => {
    const id = e.target.dataset.jid; const pos = config.positions.find((x) => x.jobId === id); if (!pos) return;
    pos.enabled = e.target.checked;
    e.target.closest('.pos-switch').classList.toggle('on', e.target.checked);
    e.target.closest('.pos-card').classList.toggle('disabled', !e.target.checked);
    renderPosFilters();
    savePositionsDebounced();
  }));
  grid.querySelectorAll('.pos-compare-flag').forEach((c) => c.addEventListener('change', (e) => {
    const id = e.target.dataset.jid; const pos = config.positions.find((x) => x.jobId === id); if (!pos) return;
    pos.inComparison = e.target.checked;
    renderPosGrid();
    renderPosFilters();
    savePositionsDebounced();
  }));
  updateBatchBtn();
}

function statCell(label, n, color) {
  return `<div class="stat-cell"><label>${label}</label><b style="color:var(--${color})">${n}</b></div>`;
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function timeAgo(ts) {
  const d = Date.now() - ts;
  if (d < 60000) return '刚刚';
  if (d < 3600000) return `${Math.round(d / 60000)} 分钟前`;
  if (d < 86400000) return `${Math.round(d / 3600000)} 小时前`;
  return `${Math.round(d / 86400000)} 天前`;
}

function updateBatchBtn() {
  const btn = $('btnPosBatchStart');
  btn.disabled = posState.selected.size === 0;
  btn.textContent = posState.selected.size ? `批量筛选选中 (${posState.selected.size})` : '批量筛选选中';
}

/* 批量 / 单卡片筛选触发 */
async function startScreening(jobIds) {
  if (!jobIds.length) return;
  if (!confirm(`将只针对 ${jobIds.length} 个岗位启动筛选（其它岗位的未读会话会被自动跳过）。继续？`)) return;
  const r = await api.post('/api/run/start-screening', { positionIds: jobIds });
  if (r.ok) {
    pushLog({ level: 'info', msg: `精准筛选已启动：${jobIds.join('、')}（跳过 ${r.skipped} 个不在配置里的 ID）` });
    // 切到「运行」页看进度
    document.querySelector('.tab[data-tab="run"]').click();
  } else {
    alert(r.error || '启动失败');
  }
}

/* 过滤 pills */
document.querySelectorAll('.pos-filter .filter-pill').forEach((el) => {
  el.addEventListener('click', () => {
    document.querySelectorAll('.pos-filter .filter-pill').forEach((x) => x.classList.remove('on'));
    el.classList.add('on');
    posState.filter = el.dataset.filter;
    renderPosGrid();
  });
});
$('posSearch').addEventListener('input', (e) => { posState.search = e.target.value; renderPosGrid(); });

/* 新增岗位 */
$('btnPosAdd').addEventListener('click', () => {
  const fresh = {
    jobId: 'job-' + Date.now().toString(36),
    jobName: '',
    jobType: 'tech',
    group: '',
    keywords: [],
    kwGate: KW_DEFAULT.gate,
    kwBonus: KW_DEFAULT.bonus,
    kwPenalty: KW_DEFAULT.penalty,
    kwFloor: KW_DEFAULT.floor,
    industryVeto: false,
    vetoRules: '',
    hardFilter: freshHardFilter(),
    inComparison: false,
    compareTargets: [],
    enabled: true,
    jdText: '',
  };
  config.positions.push(fresh);
  renderPosKpis(); renderPosFilters(); renderPosGrid();
  openPosDrawer(fresh.jobId, /*isNew*/ true);
});

/* 全选 */
$('btnPosBatchToggle').addEventListener('click', () => {
  const list = visiblePositions();
  const allOn = list.every((p) => posState.selected.has(p.jobId));
  if (allOn) list.forEach((p) => posState.selected.delete(p.jobId));
  else list.forEach((p) => posState.selected.add(p.jobId));
  renderPosGrid();
});

/* 批量筛选 */
$('btnPosBatchStart').addEventListener('click', () => {
  if (!posState.selected.size) return;
  startScreening([...posState.selected]);
});

/* 共享 JD（v2：岗位 Tab 用） */
function renderSharedJdV2() {
  const groups = [...new Set((config.positions || []).map((p) => p.group).filter(Boolean))];
  const box = $('sharedJdList2');
  if (!groups.length) { box.innerHTML = '<p class="empty">先添加岗位，分组会自动出现在这里</p>'; return; }
  box.innerHTML = groups.map((g) => `
    <div class="form" style="margin-bottom:12px">
      <label>${esc(g)}<textarea rows="3" data-g="${esc(g)}">${esc(config.sharedJd?.[g] || '')}</textarea></label>
    </div>
  `).join('');
  box.querySelectorAll('textarea').forEach((t) => {
    t.addEventListener('change', (e) => {
      config.sharedJd = config.sharedJd || {};
      config.sharedJd[e.target.dataset.g] = e.target.value;
      savePositionsDebounced();
    });
  });
}
$('btnAddShared2').addEventListener('click', () => {
  const g = prompt('共享 JD 的分组名（需与岗位的「分组」一致）：');
  if (!g) return;
  config.sharedJd = config.sharedJd || {};
  if (!(g in config.sharedJd)) config.sharedJd[g] = '';
  renderSharedJdV2();
  renderPosFilters();
});

/* 防抖保存：多次改动合并成一次写盘 */
let _saveTimer = null;
function savePositionsDebounced() {
  clearTimeout(_saveTimer);
  _saveTimer = setTimeout(async () => {
    await api.post('/api/config', { positions: config.positions, sharedJd: config.sharedJd });
  }, 400);
}

/* ============================================================
   简历评分配置页（三层权重 + 自定义维度 + 全局硬门槛）
   ============================================================ */
// 内置七维的说明文字与简短判据；def 用作「恢复技能默认」的说明。
const DIM_META = [
  { key: 'basic_fit', label: '基础情况', note: '教育背景 / 专业 / 年龄 / 工作年限',
    def: '综合评估教育背景、专业背景、年龄与工作年限。教育看学历层次（博士>硕士>统招本科>统招专科）；年限以 JD 要求为基准，超出为优、略低（≤2年）合格、差距较大为不足。其他维度为 A 时，年限略低可放宽一级。' },
  { key: 'skill_match', label: '专业技能', note: '技术栈与 JD 匹配、深度信号',
    def: '评估技术栈与 JD 的匹配度与生态兼容性，不靠关键词机械匹配。看核心语言/框架是否一致、是否有「精通/源码级/二次开发」等深度信号、生态工具是否重叠。罗列 10+ 技术栈却无深度信号要降级。' },
  { key: 'experience_match', label: '工作经历', note: '行业匹配、职级年限、工作重心',
    def: '看行业/业务是否匹配、职级与年限是否合理、工作重心是否与 JD 职责重叠、公司规模是否对标。2 年从 P5 到 P7 需警惕降级，5 年未晋升需关注潜力。' },
  { key: 'project_evidence', label: '项目经验', note: '规模、角色、成果量化、攻坚',
    def: '看项目规模（QPS/数据量/分布式复杂度）、候选人角色（主导/负责 vs 参与）、成果是否量化（响应时间、转化率、GMV）、是否有攻坚与救场记录。规模+量化同时具备才给 A。' },
  { key: 'learning_agility', label: '学习敏锐度', note: '技术迁移、自主学习、行业认知',
    def: '看跨技术领域迁移是否成功且有产出、是否有博客/GitHub/开源等技术社区信号、是否体现行业认知。GitHub 只有 Fork 或博客全是入门笔记加分有限。' },
  { key: 'communication', label: '沟通协作', note: '协作范围/角色、领导力、表达',
    def: '看协作范围（跨产品/运营/测试等多角色）、协作角色（推动 vs 配合）、领导力信号（带团队/主持评审）、简历文字表达是否清晰。均为独立开发、无协作信号为 D。' },
  { key: 'resilience', label: '抗压能力', note: '看动词/数据/归因，不看形容词',
    def: '不看形容词，看动词、数据、归因方式。看并行项目与时间管理痕迹、困难叙事是否「我+拆解步骤」、是否承认失误并复盘、有无救火/On-Call/灾备关键词、离职归因是否客观。归因外部化或抱怨为低分。' },
];
const DIM_NOTE = Object.fromEntries(DIM_META.map((m) => [m.key, m]));
// 与 store.js DEFAULT_CONFIG.scoringConfig 一致的技能标准默认（两层公式）。
const SCORING_DEFAULT = () => ({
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
});
const HARD_SCHOOL_LABEL_UI = {
  doubleFirstClass: '双一流院校', c211: '211院校', c985: '985院校',
  overseas: '留学生', qs100: 'QS 100', qs500: 'QS 500',
};
const HARD_JOB_HOP_LABEL_UI = { lt3in5y: '5年少于3份', tenure1y: '每份任职≥1年' };
let customDraft = [];

const radioVal = (name, fallback = 'any') =>
  (document.querySelector(`input[name="${name}"]:checked`) || {}).value || fallback;
const checkedVals = (sel) => [...document.querySelectorAll(`${sel} input:checked`)].map((x) => x.value);

function renderDimPreview() {
  const el = $('dimHfPreview');
  if (!el) return;
  const on = $('dimHfEnabled').checked;
  const parts = [];
  const degs = checkedVals('#dimHfDegrees').map((x) => HARD_DEGREE_LABEL[x]);
  const yrs = checkedVals('#dimHfYears').map((x) => HARD_YEAR_LABEL[x]);
  const schools = checkedVals('#dimHfSchools').map((x) => HARD_SCHOOL_LABEL_UI[x]);
  const gender = radioVal('dimHfGender');
  const jobHop = radioVal('dimHfJobHop');
  if (degs.length) parts.push(`全日制${degs.join('/')}`);
  if (yrs.length) parts.push(`年限落在 ${yrs.join('、')}`);
  if (schools.length) parts.push(`院校 ${schools.join('/')}`);
  if (gender !== 'any') parts.push(`性别 ${gender === 'male' ? '男' : '女'}`);
  if (jobHop !== 'any') parts.push(`跳槽 ${HARD_JOB_HOP_LABEL_UI[jobHop]}（全文判定）`);
  if (!on) { el.textContent = '全局未开启：各岗位用自己的硬门槛设置'; return; }
  const fast = degs.length || yrs.length || schools.length || gender !== 'any';
  el.textContent = parts.length
    ? `全局强制：${parts.join('；')}——不达标直接淘汰${fast ? '，学历/年限/院校/性别可只读首屏与末尾两屏快筛' : ''}；跳槽频率在读取完整简历后判定`
    : '全局已开启但未配任何门槛，不会淘汰任何人';
}

/* ---------- 三层权重渲染 ---------- */
function renderDimGroups(sc) {
  const desc = config.dimensionDescriptions || {};
  $('dimGroups').innerHTML = sc.groups.map((g) => `
    <div class="dim-group" data-group="${esc(g.key)}" data-tag="${esc(g.tag || '')}">
      <div class="dim-group-head">
        <span class="dim-group-tag">${esc(g.tag || '分类')}</span>
        <input class="dim-group-label" data-glabel="${esc(g.key)}" value="${esc(g.label || g.key)}" aria-label="分类名称">
        <span class="dim-group-w">类权重 <input type="number" class="w-input" data-gweight="${esc(g.key)}" min="0" max="100" step="1" value="${+g.weight || 0}"> %</span>
        <span class="dim-group-sum" data-gsum="${esc(g.key)}"></span>
      </div>
      <div class="dim-rows">
        ${(g.dims || []).map((d) => `
          <div class="dim-card dim-row" data-dimkey="${esc(d.key)}">
            <div class="dim-row-head">
              <label class="check"><input type="checkbox" class="dim-enable" ${d.enabled !== false ? 'checked' : ''}> 启用</label>
              <input class="dim-row-label" data-dlabel="${esc(d.key)}" value="${esc(d.label || d.key)}" aria-label="维度名称">
              <span class="dim-w">类内占比 <input type="number" class="w-input" data-dratio="${esc(d.key)}" min="0" max="100" step="1" value="${+d.ratio || 0}"> %</span>
              <span class="dim-eff" data-deff="${esc(d.key)}"></span>
              <span class="dim-meta">${esc((DIM_NOTE[d.key] || {}).note || '内置评分维度')}</span>
            </div>
            <details class="dim-desc-fold"><summary>评分说明</summary><textarea class="dim-desc" data-dim="${esc(d.key)}" placeholder="这一维度的评分说明…">${esc(desc[d.key] || '')}</textarea></details>
          </div>`).join('')}
      </div>
    </div>`).join('');
}

function renderCustomDims() {
  const box = $('customDimList');
  if (!customDraft.length) {
    box.innerHTML = '<p class="hint" style="margin:6px 0 0">暂无自定义维度。内置七维之外想考察的内容（如行业资源、敬业度）可在这里新增。</p>';
    return;
  }
  const gopts = (cur) => [...document.querySelectorAll('#dimGroups .dim-group')]
    .map((g) => `<option value="${esc(g.dataset.group)}" ${g.dataset.group === cur ? 'selected' : ''}>${esc(g.querySelector('[data-glabel]').value || g.dataset.group)}</option>`).join('');
  box.innerHTML = customDraft.map((c, i) => `
    <div class="custom-dim" data-cidx="${i}" data-ckey="${esc(c.key)}">
      <div class="custom-dim-head">
        <input data-cfield="label" value="${esc(c.label || '')}" placeholder="维度名称" aria-label="维度名称">
        <select data-cfield="group" aria-label="归属分类">${gopts(c.group)}</select>
        <select data-cfield="mode" aria-label="判定方式">
          <option value="keyword" ${c.mode !== 'evidence' ? 'selected' : ''}>事实型 · 关键词</option>
          <option value="evidence" ${c.mode === 'evidence' ? 'selected' : ''}>特质型 · 行为证据</option>
        </select>
        <span class="dim-w">类内占比 <input type="number" class="w-input" data-cfield="ratio" min="0" max="100" step="1" value="${+c.ratio || 0}"> %</span>
        <span class="dim-eff" data-deff="${esc(c.key)}"></span>
        <label class="check"><input type="checkbox" data-cfield="enabled" ${c.enabled !== false ? 'checked' : ''}> 启用</label>
        <button class="btn tiny ghost" data-cdel="${i}">删除</button>
      </div>
      <div class="custom-dim-body">
        <label>命中词（每行一组，组内用 <code>|</code> 分隔同义词；特质型留空即用内置行为证据词）
          <textarea data-cfield="words" rows="2" placeholder="行业资源|客户资源&#10;从0到1|主导">${esc((c.words || []).join('\n'))}</textarea></label>
        <div class="cd-thresh">
          <span>A 需命中 <input type="number" class="w-input" data-cfield="gradeA" min="1" max="20" step="1" value="${+c.gradeA || 3}"> 项</span>
          <span>B 需命中 <input type="number" class="w-input" data-cfield="gradeB" min="1" max="20" step="1" value="${+c.gradeB || 1}"> 项</span>
          <span class="hint">达不到 B 一律记 C，不产生 D/E、不参与一票否决</span>
        </div>
      </div>
    </div>`).join('');
}

// 把自定义维度 DOM 的当前值同步回内存草稿（新增/删除/保存前调用）
function syncCustomFromDom() {
  document.querySelectorAll('#customDimList .custom-dim').forEach((c) => {
    const i = +c.dataset.cidx;
    if (!customDraft[i]) return;
    const get = (f) => c.querySelector(`[data-cfield="${f}"]`);
    Object.assign(customDraft[i], {
      label: get('label').value.trim() || '自定义维度',
      group: get('group').value,
      mode: get('mode').value,
      ratio: Math.max(0, +get('ratio').value || 0),
      enabled: get('enabled').checked,
      words: get('words').value.split('\n').map((s) => s.trim()).filter(Boolean),
      gradeA: Math.max(1, +get('gradeA').value || 3),
      gradeB: Math.max(1, +get('gradeB').value || 1),
      soft: get('mode').value === 'evidence',
    });
  });
}

function collectScoring() {
  const groups = [];
  document.querySelectorAll('#dimGroups .dim-group').forEach((g) => {
    const dims = [];
    g.querySelectorAll('.dim-row').forEach((r) => {
      dims.push({
        key: r.dataset.dimkey,
        label: r.querySelector('[data-dlabel]').value.trim() || r.dataset.dimkey,
        ratio: Math.max(0, +r.querySelector('[data-dratio]').value || 0),
        enabled: r.querySelector('.dim-enable').checked,
        builtin: true,
      });
    });
    groups.push({
      key: g.dataset.group,
      label: g.querySelector('[data-glabel]').value.trim() || g.dataset.group,
      weight: Math.max(0, +g.querySelector('[data-gweight]').value || 0),
      tag: g.dataset.tag || '',
      dims,
    });
  });
  return { version: 1, groups, customDimensions: customDraft.map((c) => ({ ...c })) };
}

/* ---------- 动态冰山模型：色带高度 = 最终权重，水面线 = 冰山上/下权重分界 ---------- */
const ICE_TOP = 20, ICE_BOTTOM = 390, ICE_UP_X = 26, ICE_UP_W = 268, ICE_DOWN_X = 16, ICE_DOWN_W = 288;

function icebergBands(sc) {
  const groupSum = sc.groups.reduce((a, g) => a + (+g.weight || 0), 0);
  const out = [];
  for (const g of sc.groups) {
    const down = /冰山下|水下|潜/.test(g.tag || '') || g.key === 'potential';
    const members = (g.dims || []).filter((d) => d.enabled !== false)
      .map((d) => ({ key: d.key, label: d.label || d.key, ratio: d.ratio }))
      .concat(sc.customDimensions.filter((c) => c.enabled !== false && c.group === g.key)
        .map((c) => ({ key: c.key, label: c.label || c.key, ratio: c.ratio, custom: true })));
    const rs = members.reduce((a, m) => a + (+m.ratio || 0), 0);
    for (const m of members) {
      const eff = groupSum > 0 && rs > 0 ? (g.weight / groupSum) * (m.ratio / rs) * 100 : 0;
      if (eff > 0) out.push({ key: m.key, label: m.label, eff, side: down ? 'down' : 'up', groupLabel: g.label || g.key, custom: !!m.custom });
    }
  }
  return out.sort((a, b) => (a.side === b.side ? 0 : a.side === 'up' ? -1 : 1));
}

function renderIceberg(sc) {
  const box = $('icebergSvg');
  if (!box) return;
  const bands = icebergBands(sc);
  const usable = ICE_BOTTOM - ICE_TOP;
  const total = bands.reduce((a, b) => a + b.eff, 0) || 100;
  // 高度分配：按「冰山上 / 冰山下」两侧各自的总权重切分可用高度，保证水面线位置
  // 严格等于两类的权重分界；每侧内部 = 最小可读高度 + 按权重分配的剩余空间。
  // 自定义维度给 20px 下限并强制画文字，避免小权重维度变成一条看不见的空白色带。
  const minOf = (b) => (b.custom ? 20 : 9);
  const bySide = { up: [], down: [] };
  bands.forEach((b, i) => bySide[b.side].push(i));
  const heights = new Array(bands.length).fill(0);
  for (const side of ['up', 'down']) {
    const idxs = bySide[side];
    if (!idxs.length) continue;
    const sideEff = idxs.reduce((a, i) => a + bands[i].eff, 0);
    const space = usable * sideEff / total;
    const mins = idxs.map((i) => minOf(bands[i]));
    const minSum = mins.reduce((a, b) => a + b, 0);
    if (minSum >= space) {
      idxs.forEach((i, j) => { heights[i] = space * mins[j] / minSum; });
    } else {
      const extra = space - minSum;
      idxs.forEach((i, j) => {
        heights[i] = mins[j] + extra * (sideEff ? bands[i].eff / sideEff : 1 / idxs.length);
      });
    }
  }
  let y = ICE_TOP;
  let upCount = 0, downCount = 0;
  const rects = bands.map((b, i) => {
    const h = heights[i];
    const up = b.side === 'up';
    const seq = up ? upCount++ : downCount++;
    const x = up ? ICE_UP_X : ICE_DOWN_X;
    const w = up ? ICE_UP_W : ICE_DOWN_W;
    const fill = b.custom ? 'var(--surface-3)' : (seq % 2 ? (up ? 'var(--indigo-bg)' : 'var(--lilac-bg)') : 'var(--surface)');
    const stroke = up ? 'var(--indigo-bd)' : 'var(--lilac-bd)';
    const dash = b.custom ? ' stroke-dasharray="4 2" stroke-width="1.4"' : ' stroke-width="0.8"';
    const pct = b.eff.toFixed(1);
    // 自定义维度无论多窄都标出名称与百分比；其余色带太窄时省略文字避免重叠。
    const label = (h >= 17 || b.custom)
      ? `<text x="${x + 9}" y="${y + h / 2 + 4}" font-size="12" fill="var(--text)">${esc((b.custom ? '+ ' : '') + b.label)}</text>
         <text x="${x + w - 9}" y="${y + h / 2 + 4}" font-size="12" font-weight="500" text-anchor="end" fill="${up ? 'var(--indigo-d)' : 'var(--lilac)'}">${pct}%</text>`
      : '';
    const s = `<g class="ice-band" data-icekey="${esc(b.key)}">
      <title>${esc(b.label)} ${pct}% · ${esc(b.groupLabel)}${b.custom ? ' · 自定义维度' : ''}</title>
      <rect x="${x}" y="${y.toFixed(1)}" width="${w}" height="${h.toFixed(1)}" rx="3" fill="${fill}" stroke="${stroke}"${dash}/>
      ${label}
    </g>`;
    y += h;
    return s;
  }).join('');
  const waterY = ICE_TOP + bands.reduce((a, b, i) => a + (b.side === 'up' ? heights[i] : 0), 0);
  box.innerHTML = `<svg viewBox="0 0 320 430" width="100%" role="img" aria-label="考察维度冰山模型">
    <title>考察维度冰山模型</title><desc>色带高度表示各维度最终权重，水面线区分冰山上与冰山下维度。</desc>
    ${rects}
    <line x1="8" y1="${waterY.toFixed(1)}" x2="312" y2="${waterY.toFixed(1)}" stroke="var(--indigo)" stroke-width="1.4" stroke-dasharray="6 4"/>
    <text x="8" y="${(waterY - 6).toFixed(1)}" font-size="11" fill="var(--indigo-d)">水面</text>
  </svg>`;
  const upW = bands.filter((b) => b.side === 'up').reduce((a, b) => a + b.eff, 0);
  const downW = bands.filter((b) => b.side === 'down').reduce((a, b) => a + b.eff, 0);
  const customBands = bands.filter((b) => b.custom);
  const customW = customBands.reduce((a, b) => a + b.eff, 0);
  const customTxt = customBands.length
    ? `；自定义 ${customBands.length} 个合计 ${customW.toFixed(1)}%（${customBands.map((b) => `${b.label} ${b.eff.toFixed(1)}%`).join('、')}）`
    : '';
  $('icebergSummary').textContent = `冰山上 ${upW.toFixed(1)}% · 冰山下 ${downW.toFixed(1)}% · 共 ${bands.length} 个维度${customTxt}。悬停色带可定位左侧对应配置；窄色带有最小可读高度，以百分比数字为准。`;
}

function setIceHover(key) {
  document.querySelectorAll('.ice-hover').forEach((x) => x.classList.remove('ice-hover'));
  document.querySelectorAll('.ice-active').forEach((x) => x.classList.remove('ice-active'));
  if (!key) return;
  document.querySelectorAll('#dimGroups .dim-row, #customDimList .custom-dim').forEach((el) => {
    if ((el.dataset.dimkey || el.dataset.ckey) === key) el.classList.add('ice-hover');
  });
  document.querySelectorAll('#icebergSvg .ice-band').forEach((el) => {
    if (el.dataset.icekey === key) el.classList.add('ice-active');
  });
}

$('icebergSvg').addEventListener('mouseover', (e) => {
  const g = e.target.closest('.ice-band');
  setIceHover(g ? g.dataset.icekey : '');
});
$('icebergSvg').addEventListener('mouseleave', () => setIceHover(''));
$('icebergSvg').addEventListener('click', (e) => {
  const g = e.target.closest('.ice-band');
  if (!g) return;
  const key = g.dataset.icekey;
  const el = [...document.querySelectorAll('#dimGroups .dim-row, #customDimList .custom-dim')]
    .find((x) => (x.dataset.dimkey || x.dataset.ckey) === key);
  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  setIceHover(key);
  setTimeout(() => setIceHover(''), 1600);
});

// 实时权重校验 + 每个维度的最终权重预览（与后端 resolveScoring 同口径）
function renderScoringCheck() {
  const sc = collectScoring();
  const groupSum = sc.groups.reduce((a, g) => a + g.weight, 0);
  const lines = [];
  let customEffSum = 0;
  for (const g of sc.groups) {
    const customs = sc.customDimensions.filter((c) => c.enabled !== false && c.group === g.key);
    const members = g.dims.filter((d) => d.enabled !== false).concat(customs);
    const rs = members.reduce((a, m) => a + (+m.ratio || 0), 0);
    const el = document.querySelector(`[data-gsum="${g.key}"]`);
    if (el) {
      // 有自定义维度时合计必然 >100（相对份额），这是正常的归一化口径，不再提示「建议 100」。
      const cRatio = customs.reduce((a, c) => a + (+c.ratio || 0), 0);
      el.textContent = customs.length
        ? `类内相对份额 ${rs}%（含自定义 ${cRatio}，按比例归一化）`
        : `类内合计 ${rs}%${Math.abs(rs - 100) > 0.5 ? '（建议 100）' : ' ✓'}`;
    }
    for (const m of members) {
      const eff = groupSum > 0 && rs > 0 ? (g.weight / groupSum) * (m.ratio / rs) * 100 : 0;
      const t = document.querySelector(`[data-deff="${m.key}"]`);
      if (t) t.textContent = `最终 ${eff.toFixed(1)}%`;
      if (customs.some((c) => c.key === m.key)) customEffSum += eff;
    }
  }
  lines.push(`类权重合计 ${groupSum}%${Math.abs(groupSum - 100) > 0.5 ? '（引擎会按比例归一化）' : ' ✓'}`);
  if (sc.customDimensions.length) {
    lines.push(`自定义维度 ${sc.customDimensions.length} 个，合计真实权重 ${customEffSum.toFixed(1)}%（会稀释内置七维）`);
  }
  $('dimWeightCheck').textContent = lines.join(' · ');
  renderIceberg(sc);
  return groupSum;
}

function loadDimensionsTab() {
  const hf = config.hardFilter || freshHardFilter();
  // 先清空所有复选/单选，避免重复切入残留
  document.querySelectorAll('#dimHfDegrees input, #dimHfYears input, #dimHfSchools input').forEach((c) => { c.checked = false; });
  $('dimHfEnabled').checked = !!hf.enabled;
  (hf.degrees || []).forEach((d) => {
    const c = document.querySelector(`#dimHfDegrees input[value="${d}"]`); if (c) c.checked = true;
  });
  (hf.yearRanges || []).forEach((y) => {
    const c = document.querySelector(`#dimHfYears input[value="${y}"]`); if (c) c.checked = true;
  });
  (hf.schools || []).forEach((s) => {
    const c = document.querySelector(`#dimHfSchools input[value="${s}"]`); if (c) c.checked = true;
  });
  const gr = document.querySelector(`input[name="dimHfGender"][value="${hf.gender || 'any'}"]`);
  if (gr) gr.checked = true;
  const jr = document.querySelector(`input[name="dimHfJobHop"][value="${hf.jobHop || 'any'}"]`);
  if (jr) jr.checked = true;
  $('dimHfGenderSelector').value = hf.genderSelector || '';
  renderDimPreview();

  const sc = (config.scoringConfig && Array.isArray(config.scoringConfig.groups))
    ? JSON.parse(JSON.stringify(config.scoringConfig)) : SCORING_DEFAULT();
  customDraft = Array.isArray(sc.customDimensions) ? sc.customDimensions : [];
  renderDimGroups(sc);
  renderCustomDims();
  renderScoringCheck();
  $('dimSaved').textContent = '';
  $('dimHfSaved').textContent = '';
}

document.querySelectorAll('#dimHfDegrees input, #dimHfYears input, #dimHfSchools input, input[name="dimHfGender"], input[name="dimHfJobHop"]').forEach((c) => {
  c.addEventListener('change', renderDimPreview);
});
$('dimHfEnabled').addEventListener('change', renderDimPreview);
$('dimGroups').addEventListener('input', renderScoringCheck);
$('dimGroups').addEventListener('change', renderScoringCheck);
$('customDimList').addEventListener('input', () => { syncCustomFromDom(); renderScoringCheck(); });
$('customDimList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-cdel]');
  if (!b) return;
  syncCustomFromDom();
  customDraft.splice(+b.dataset.cdel, 1);
  renderCustomDims();
  renderScoringCheck();
});
$('btnAddCustomDim').addEventListener('click', () => {
  syncCustomFromDom();
  const group = (config.scoringConfig?.groups?.[0] || {}).key || 'potential';
  customDraft.push({
    key: `custom_${Date.now().toString(36)}`, label: '新维度', group,
    mode: 'keyword', ratio: 10, enabled: true, words: [], gradeA: 3, gradeB: 1, soft: false,
  });
  renderCustomDims();
  renderScoringCheck();
});

$('btnSaveDimHf').addEventListener('click', async () => {
  config.hardFilter = {
    enabled: $('dimHfEnabled').checked,
    degrees: checkedVals('#dimHfDegrees'),
    yearRanges: checkedVals('#dimHfYears'),
    schools: checkedVals('#dimHfSchools'),
    gender: radioVal('dimHfGender'),
    jobHop: radioVal('dimHfJobHop'),
    genderSelector: $('dimHfGenderSelector').value.trim(),
  };
  await api.post('/api/config', { hardFilter: config.hardFilter });
  $('dimHfSaved').textContent = '已保存 ✓';
  pushLog({ level: 'info', msg: config.hardFilter.enabled ? '全局硬门槛已保存，强制所有岗位' : '全局硬门槛已关闭，各岗位用自己的设置' });
  setTimeout(() => { $('dimHfSaved').textContent = ''; }, 3000);
});

$('btnSaveDims').addEventListener('click', async () => {
  syncCustomFromDom();
  const sc = collectScoring();
  const groupSum = sc.groups.reduce((a, g) => a + g.weight, 0);
  if (Math.abs(groupSum - 100) > 0.5 && !confirm(`类权重合计为 ${groupSum}%，引擎会按比例归一化到 100%。仍要保存吗？`)) return;
  const desc = {};
  document.querySelectorAll('.dim-desc').forEach((t) => { desc[t.dataset.dim] = t.value; });
  config.scoringConfig = sc;
  config.dimensionDescriptions = desc;
  await api.post('/api/config', { scoringConfig: sc, dimensionDescriptions: desc });
  $('dimSaved').textContent = '已保存 ✓';
  pushLog({ level: 'info', msg: `评分配置已保存（${sc.groups.length} 类 / ${sc.customDimensions.length} 个自定义维度），历史分数不可与新结果直接横向比较` });
  setTimeout(() => { $('dimSaved').textContent = ''; }, 3000);
});

$('btnResetDims').addEventListener('click', async () => {
  if (!confirm('恢复为评分技能标准的默认配置？三层权重、自定义维度、维度说明文字都会被覆盖。')) return;
  const sc = SCORING_DEFAULT();
  const defaults = {};
  DIM_META.forEach((m) => { defaults[m.key] = m.def; });
  config.scoringConfig = sc;
  config.dimensionDescriptions = defaults;
  await api.post('/api/config', { scoringConfig: sc, dimensionDescriptions: defaults });
  loadDimensionsTab();
  pushLog({ level: 'info', msg: '评分配置与维度说明已恢复技能默认' });
});

/* ============================================================
   岗位编辑抽屉（二级分区：基础 / 评分口径 / 硬门槛 / 高级）
   ============================================================ */
function setPosDrawerTab(key) {
  document.querySelectorAll('#pdTabs .dtab').forEach((b) => b.classList.toggle('active', b.dataset.pdtab === key));
  document.querySelectorAll('#posDrawer .dpane').forEach((p) => p.classList.toggle('active', p.dataset.pdpane === key));
  const body = document.querySelector('#posDrawer .drawer-body');
  if (body) body.scrollTop = 0;
}
$('pdTabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pdtab]');
  if (b) setPosDrawerTab(b.dataset.pdtab);
});

function openPosDrawer(jobId, isNew = false) {
  const pos = config.positions.find((x) => x.jobId === jobId);
  if (!pos) return;
  posState.drawer = {
    open: true, jobId, isNew, original: JSON.parse(JSON.stringify(pos)),
    keywords: [...(pos.keywords || [])],
  };
  $('posDrawerTitle').textContent = isNew ? '新增岗位' : '编辑岗位';
  $('pdJobId').value = pos.jobId;
  $('pdJobId').disabled = !!pos._touched; // 已有 ID 时禁止改
  $('pdJobName').value = pos.jobName || '';
  $('pdGroup').value = pos.group || '';
  $('pdJobType').value = pos.jobType || 'tech';
  $('pdKeywordDirection').value = '';
  resetAiKeywordSuggestions();
  $('pdEnabled').checked = pos.enabled !== false;
  $('pdJd').value = pos.jdText || '';
  $('pdVetoRules').value = pos.vetoRules || '';
  setKwControls(pos.kwGate ?? KW_DEFAULT.gate, pos.kwBonus ?? KW_DEFAULT.bonus, pos.kwPenalty ?? 25, pos.kwFloor ?? 25);
  $('pdIndustryVeto').checked = !!pos.industryVeto;
  // 硬门槛回填：字段与「评分配置」页全局硬门槛完全一致
  const hf = { ...freshHardFilter(), ...(pos.hardFilter || {}) };
  const globalOn = !!(config.hardFilter && config.hardFilter.enabled);
  // 全局开启时展示生效中的全局规则（只读），避免岗位页与全局页显示两套内容
  const shown = globalOn ? { ...freshHardFilter(), ...(config.hardFilter || {}) } : hf;
  $('pdHardFilterEnabled').checked = !!shown.enabled;
  $('pdHardFilterEnabled').disabled = globalOn;
  $('pdHardFilterGlobalNote').classList.toggle('hidden', !globalOn);
  for (const [sel, vals] of [
    ['#pdHardDegrees', shown.degrees], ['#pdHardYears', shown.yearRanges], ['#pdHardSchools', shown.schools],
  ]) {
    document.querySelectorAll(`${sel} input[type=checkbox]`).forEach((c) => {
      c.checked = (vals || []).includes(c.value);
      c.disabled = globalOn;
    });
  }
  for (const [name, val] of [['pdHfGender', shown.gender], ['pdHfJobHop', shown.jobHop]]) {
    const r = document.querySelector(`input[name="${name}"][value="${val || 'any'}"]`);
    if (r) r.checked = true;
    document.querySelectorAll(`input[name="${name}"]`).forEach((x) => { x.disabled = globalOn; });
  }
  $('pdHfGenderSelector').value = shown.genderSelector || '';
  $('pdHfGenderSelector').disabled = globalOn;
  renderHardFilterPreview(shown, globalOn);
  $('pdCompare').checked = !!pos.inComparison;
  // 对比目标多选
  const sel = $('pdCompareTargets');
  sel.innerHTML = (config.positions || [])
    .filter((p) => p.jobId !== jobId)
    .map((p) => `<option value="${esc(p.jobId)}" ${(pos.compareTargets || []).includes(p.jobId) ? 'selected' : ''}>${esc(p.jobName || p.jobId)}（${esc(p.group || '未分组')}）</option>`).join('');
  // 关键词 chip
  renderKeywordChips();
  // 历史
  $('pdHistory').style.display = 'none';
  $('pdHistoryBody').innerHTML = '';
  setPosDrawerTab('basic');
  $('posDrawerMask').classList.add('on');
  $('posDrawer').classList.add('on');
}

function closePosDrawer() {
  posState.drawer.open = false;
  $('posDrawerMask').classList.remove('on');
  $('posDrawer').classList.remove('on');
}

function renderKeywordChips() {
  $('pdKeywordList').innerHTML = posState.drawer.keywords.map((k, i) =>
    `<span class="chip" data-i="${i}">${esc(k)}<button class="chip-x" data-i="${i}">×</button></span>`
  ).join('');
  $('pdKeywordList').querySelectorAll('.chip-x').forEach((b) => {
    b.addEventListener('click', () => {
      posState.drawer.keywords.splice(+b.dataset.i, 1);
      renderKeywordChips();
      renderKwControls();
    });
  });
}

let aiKeywordSuggestions = [];
function resetAiKeywordSuggestions() {
  aiKeywordSuggestions = [];
  $('pdKeywordSuggestions').innerHTML = '';
  $('pdKeywordSuggestions').classList.add('hidden');
  $('pdKeywordAiActions').classList.add('hidden');
  $('pdKeywordAiStatus').classList.add('hidden');
  $('pdKeywordAiStatus').textContent = '';
}
function renderAiKeywordSuggestions(items) {
  const box = $('pdKeywordSuggestions');
  box.innerHTML = items.map((word, i) => `<label class="kw-ai-option"><input type="checkbox" data-ai-index="${i}" checked><span>${esc(word)}</span></label>`).join('');
  box.classList.toggle('hidden', !items.length);
  $('pdKeywordAiActions').classList.toggle('hidden', !items.length);
}
$('btnAiKeywords').addEventListener('click', async () => {
  const jobName = $('pdJobName').value.trim();
  const jdText = $('pdJd').value.trim();
  const direction = $('pdKeywordDirection').value.trim();
  const status = $('pdKeywordAiStatus');
  const button = $('btnAiKeywords');
  if (!jobName && !jdText && !direction) {
    status.textContent = '请先填写岗位名称、JD，或补充一个岗位方向。';
    status.classList.remove('hidden');
    return;
  }
  button.disabled = true;
  button.textContent = '正在生成…';
  status.textContent = '正在根据岗位信息整理关键词建议…';
  status.classList.remove('hidden');
  $('pdKeywordSuggestions').classList.add('hidden');
  $('pdKeywordAiActions').classList.add('hidden');
  try {
    const result = await api.post('/api/positions/suggest-keywords', {
      jobName, jdText, direction, jobType: $('pdJobType').value,
      existingKeywords: posState.drawer.keywords,
    });
    if (!result.ok) throw new Error(result.error || '生成失败');
    if (result.needDirection || !result.keywords?.length) {
      status.textContent = `岗位信息还不足以确定关键词方向${result.reason ? `：${result.reason}` : '。请补充方向后再生成。'}`;
      status.classList.remove('hidden');
      return;
    }
    const existing = new Set(posState.drawer.keywords.map((x) => x.toLocaleLowerCase()));
    aiKeywordSuggestions = result.keywords.filter((x) => !existing.has(x.toLocaleLowerCase()));
    if (!aiKeywordSuggestions.length) {
      status.textContent = '生成的关键词都已在列表中，没有新增建议。';
      status.classList.remove('hidden');
      return;
    }
    status.textContent = '请检查建议并勾选要加入的词；确认后仍需点击岗位「保存」。';
    status.classList.remove('hidden');
    renderAiKeywordSuggestions(aiKeywordSuggestions);
  } catch (e) {
    status.textContent = e.message || '生成失败，请检查模型配置和网络后重试。';
    status.classList.remove('hidden');
  } finally {
    button.disabled = false;
    button.textContent = 'AI 帮我补充';
  }
});
$('btnAddAiKeywords').addEventListener('click', () => {
  const selected = [...$('pdKeywordSuggestions').querySelectorAll('input[data-ai-index]:checked')]
    .map((el) => aiKeywordSuggestions[+el.dataset.aiIndex]).filter(Boolean);
  const known = new Set(posState.drawer.keywords.map((x) => x.toLocaleLowerCase()));
  for (const word of selected) {
    const key = word.toLocaleLowerCase();
    if (!known.has(key)) { posState.drawer.keywords.push(word); known.add(key); }
  }
  renderKeywordChips();
  resetAiKeywordSuggestions();
});
$('btnClearAiKeywords').addEventListener('click', resetAiKeywordSuggestions);

/* ---------------- 关键词契合度：进度条 ---------------- */
const KW_PENALTY_MAX = 40;
const KW_FLOOR_MAX = 60;
function setKwControls(gate, bonus, penalty, floor) {
  $('pdKwGate').value = gate;
  $('pdKwBonus').value = bonus;
  $('pdKwPenalty').value = penalty ?? 25;
  $('pdKwFloor').value = floor ?? 25;
  renderKwControls();
}

/** 滑块填充 + 数值标签 + 口径预览（让用户拖动时就知道会加/扣多少分） */
function renderKwControls() {
  const gate = +$('pdKwGate').value;
  const bonus = +$('pdKwBonus').value;
  const penalty = +$('pdKwPenalty').value;
  const floor = +$('pdKwFloor').value;
  $('pdKwGateVal').textContent = `${gate}%`;
  $('pdKwBonusVal').textContent = `${bonus} 分`;
  $('pdKwPenaltyVal').textContent = `${penalty} 分`;
  $('pdKwFloorVal').textContent = `${floor}%`;
  $('pdKwGate').style.setProperty('--pct', `${gate}%`);
  $('pdKwBonus').style.setProperty('--pct', `${Math.round((bonus / KW_BONUS_MAX) * 100)}%`);
  $('pdKwPenalty').style.setProperty('--pct', `${Math.round((penalty / KW_PENALTY_MAX) * 100)}%`);
  $('pdKwFloor').style.setProperty('--pct', `${Math.round((floor / KW_FLOOR_MAX) * 100)}%`);

  const preview = $('pdKwPreview');
  const parts = [];
  if (bonus > 0) {
    const atGate = Math.round((bonus * gate) / 100);
    parts.push(`契合 ${gate}% → +${atGate} 分，契合 100% → +${bonus} 分；达标时学历/年限缺口不再一票否决`);
  } else {
    parts.push('加分上限为 0：不再加分');
  }
  if (penalty > 0) {
    parts.push(`未达 ${gate}% 按缺口扣分，0% 契合扣 ${penalty} 分`);
  } else {
    parts.push('未达门槛不扣分');
  }
  if (floor > 0) {
    parts.push(`契合低于 ${floor}% 最高只到 B 级（不给 A）`);
  }
  preview.className = 'hint kw-preview-on';
  preview.textContent = `当前口径：${parts.join('；')}。`;
}

/** 从岗位抽屉读出完整硬门槛，字段与全局/后端一致 */
function readPosHardFilter() {
  return {
    enabled: $('pdHardFilterEnabled').checked,
    degrees: checkedVals('#pdHardDegrees'),
    yearRanges: checkedVals('#pdHardYears'),
    schools: checkedVals('#pdHardSchools'),
    gender: radioVal('pdHfGender'),
    jobHop: radioVal('pdHfJobHop'),
    genderSelector: $('pdHfGenderSelector').value.trim(),
  };
}

/** 口径预览与「评分配置」页全局硬门槛保持一致 */
function renderHardFilterPreview(hf, isGlobal) {
  const el = $('pdHardFilterPreview');
  if (!el) return;
  const degs = (hf?.degrees || []).map((d) => HARD_DEGREE_LABEL[d]).filter(Boolean);
  const yrs = (hf?.yearRanges || []).map((y) => HARD_YEAR_LABEL[y]).filter(Boolean);
  const schools = (hf?.schools || []).map((s) => HARD_SCHOOL_LABEL_UI[s]).filter(Boolean);
  const parts = [];
  if (degs.length) parts.push(`全日制${degs.join('/')}`);
  if (yrs.length) parts.push(`年限落在 ${yrs.join('、')}`);
  if (schools.length) parts.push(`院校 ${schools.join('/')}`);
  if (hf?.gender && hf.gender !== 'any') parts.push(`性别 ${hf.gender === 'male' ? '男' : '女'}`);
  if (hf?.jobHop && hf.jobHop !== 'any') parts.push(`跳槽 ${HARD_JOB_HOP_LABEL_UI[hf.jobHop] || hf.jobHop}（全文判定）`);
  const head = isGlobal ? '全局规则：' : (hf?.enabled ? '本岗位：' : '（未开启）');
  const fast = degs.length || yrs.length || schools.length || (hf?.gender && hf.gender !== 'any');
  el.textContent = parts.length
    ? `${head}${parts.join('；')}——不达标直接淘汰${fast ? '，学历/年限/院校/性别可只读首屏与末尾两屏快筛' : ''}；跳槽频率在读取完整简历后判定`
    : `${head}未配置具体门槛，开启后也不会淘汰任何人`;
}

document.querySelectorAll('#pdHardDegrees input, #pdHardYears input, #pdHardSchools input, input[name="pdHfGender"], input[name="pdHfJobHop"]').forEach((c) => {
  c.addEventListener('change', () => renderHardFilterPreview(readPosHardFilter(), false));
});
$('pdHardFilterEnabled').addEventListener('change', () => renderHardFilterPreview(readPosHardFilter(), false));

$('pdKwGate').addEventListener('input', renderKwControls);
$('pdKwBonus').addEventListener('input', renderKwControls);
$('pdKwPenalty').addEventListener('input', renderKwControls);
$('pdKwFloor').addEventListener('input', renderKwControls);

$('pdKeywordInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ',') {
    e.preventDefault();
    const v = e.target.value.trim();
    if (v && !posState.drawer.keywords.includes(v)) posState.drawer.keywords.push(v);
    e.target.value = '';
    renderKeywordChips();
  } else if (e.key === 'Backspace' && !e.target.value && posState.drawer.keywords.length) {
    posState.drawer.keywords.pop();
    renderKeywordChips();
  }
});

$('btnPosDrawerClose').addEventListener('click', closePosDrawer);
$('btnPosDrawerCancel').addEventListener('click', closePosDrawer);
$('posDrawerMask').addEventListener('click', closePosDrawer);
$('btnPosDrawerDelete').addEventListener('click', () => {
  if (!confirm(`删除岗位「${$('pdJobName').value || $('pdJobId').value}」？此操作不可撤销。`)) return;
  const id = $('pdJobId').value;
  config.positions = config.positions.filter((p) => p.jobId !== id);
  posState.selected.delete(id);
  closePosDrawer();
  renderPosKpis(); renderPosFilters(); renderPosGrid(); renderSharedJdV2();
  renderTargetPositions(config.positions || []);
  savePositionsDebounced();
});
$('btnPosDrawerSave').addEventListener('click', async () => {
  const newId = $('pdJobId').value.trim();
  if (!newId) { alert('岗位 ID 不能为空'); return; }
  const oldId = posState.drawer.jobId;
  const pos = config.positions.find((x) => x.jobId === oldId);
  if (!pos) return;
  // 重命名 jobId → 同步其它岗位的 compareTargets
  if (newId !== oldId) {
    pos.jobId = newId;
    for (const other of config.positions) {
      if (Array.isArray(other.compareTargets)) {
        other.compareTargets = other.compareTargets.map((t) => (t === oldId ? newId : t));
      }
    }
    posState.drawer.jobId = newId;
    $('pdJobId').disabled = true;
  }
  pos.jobName = $('pdJobName').value.trim();
  pos.group = $('pdGroup').value.trim();
  pos.jobType = $('pdJobType').value || 'tech';
  pos.enabled = $('pdEnabled').checked;
  pos.jdText = $('pdJd').value;
  pos.kwGate = +$('pdKwGate').value;
  pos.kwBonus = +$('pdKwBonus').value;
  pos.kwPenalty = +$('pdKwPenalty').value;
  pos.kwFloor = +$('pdKwFloor').value;
  pos.industryVeto = $('pdIndustryVeto').checked;
  // 全局硬门槛开启时控件为只读展示，不把全局规则反写进岗位级配置
  if (!(config.hardFilter && config.hardFilter.enabled)) {
    pos.hardFilter = readPosHardFilter();
  }
  pos.vetoRules = $('pdVetoRules').value;
  pos.inComparison = $('pdCompare').checked;
  pos.keywords = [...posState.drawer.keywords];
  pos.compareTargets = [...$('pdCompareTargets').selectedOptions].map((o) => o.value);
  closePosDrawer();
  renderPosKpis(); renderPosFilters(); renderPosGrid(); renderSharedJdV2();
  renderTargetPositions(config.positions || []);
  await api.post('/api/config', { positions: config.positions, sharedJd: config.sharedJd });
  pushLog({ level: 'info', msg: `岗位「${pos.jobName}」已保存` });
});

/* ---------------- init ---------------- */
(async function init() {
  await loadConfig();
  await loadDashboard();
  await loadPositionsTab();
  await loadReportList();
  await refreshGuard();
  connectEvents();
  setInterval(pollStatus, 2000);
  pollStatus();
})();
