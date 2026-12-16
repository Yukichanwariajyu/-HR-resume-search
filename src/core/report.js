'use strict';
// 报告生成与推送。
// 输出两份：
//   1) buildReport(...)    —— markdown 文本（Webhook 推到 IM 用）
//   2) buildHtmlReport(...) —— 自包含 HTML（与看板视觉一致，内联 SVG 图表，无 CDN 依赖）
// 同时过滤掉 demo:true 的示例数据，避免示例污染真实报告。

function fmtDuration(sec) {
  if (sec == null) return '-';
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m} 分 ${s} 秒` : `${s} 秒`;
}

function groupBy(arr, keyFn) {
  return arr.reduce((acc, x) => {
    const k = keyFn(x);
    (acc[k] = acc[k] || []).push(x);
    return acc;
  }, {});
}

/**
 * A / B 级候选人名单。
 * 主数据源是本轮 stats.shortlist；但早期轮次的运行日志里没有这个字段，
 * 所以用幂等台账兜底还原——台账里 grade 为 A/B 且成功处理过的记录都算数。
 * 同一候选人若在两边都存在，以本轮（字段更全）为准。
 */
function mergeShortlist(stats, ledgerRecords) {
  const byKey = new Map();
  const push = (x) => {
    const key = `${x.name || ''}|${x.position || ''}`;
    const prev = byKey.get(key);
    // 本轮记录优先：source==='run' 的条目覆盖台账兜底条目
    if (!prev || (x.source === 'run' && prev.source !== 'run')) byKey.set(key, x);
  };

  (stats.shortlist || []).forEach((x) => push({ ...x, source: x.source || 'run' }));

  const dateStr = stats.date || '';
  const fromLedger = (ledgerRecords || [])
    .filter((r) => r && r.status === 'success' && (r.grade === 'A' || r.grade === 'B') && !r.vetoed)
    .map((r) => ({
      name: r.name, position: r.position, grade: r.grade, score: r.score,
      action: r.action, autoActed: !!r.autoActed, stage: r.stage,
      kwRate: r.kwRate ?? null, kwBonus: r.kwBonus ?? 0,
      highlights: r.highlights || [], gaps: [],
      at: r.updatedAt || r.createdAt || 0,
      source: 'ledger',
      sameDay: dateStr && r.updatedAt
        ? new Date(r.updatedAt).toISOString().slice(0, 10) === dateStr : false,
    }));

  // 同日台账优先补，其次才是跨日累计（保证"当天的报告"先看当天的人）
  fromLedger.filter((x) => x.sameDay).forEach(push);
  fromLedger.filter((x) => !x.sameDay).forEach(push);

  const list = [...byKey.values()].filter((x) => x.name).sort((a, b) => (b.score || 0) - (a.score || 0));
  return { list, A: list.filter((x) => x.grade === 'A'), B: list.filter((x) => x.grade === 'B') };
}

function shortlistLine(x) {
  const bits = [];
  if (x.score != null) bits.push(`${x.score} 分`);
  if (x.kwRate != null) bits.push(`关键词契合 ${x.kwRate}%${x.kwBonus ? `（+${x.kwBonus}）` : ''}`);
  if (x.highlights?.length) bits.push(`亮点：${x.highlights.slice(0, 2).join('；')}`);
  if (x.action === 'request_resume') bits.push(x.autoActed ? '已点求简历' : '建议求简历（试运行未点击）');
  return `- **${x.name}**${bits.length ? ' — ' + bits.join('｜') : ''}`;
}

// ---- Markdown 版本（IM 推送用） ----
function buildReport(stats, guardRun, opts = {}) {
  const g = stats.grade_distribution || {};
  const { A: sA, B: sB } = mergeShortlist(stats, opts.ledgerRecords);
  const L = [];
  L.push(`# Boss直聘招聘自动化报告 — ${stats.date}`);
  L.push('');
  L.push('## 处理概况');
  L.push(`- 本次处理：${stats.total_processed}`);
  L.push(`- 成功：${stats.success}`);
  L.push(`- 失败：${stats.failed}`);
  L.push(`- 跳过（寒暄/已处理）：${stats.skipped_chat}`);
  if (stats.skipped_not_new) L.push(`- 跳过（非全新未读，聊天记录里已有我方消息）：${stats.skipped_not_new}`);
  if (stats.skipped_unknown_position) L.push(`- 跳过（岗位未配置，清单外岗位不处理）：${stats.skipped_unknown_position}`);
  if (stats.filtered_out) L.push(`- 跳过（不在本次目标岗位内）：${stats.filtered_out}`);
  L.push(`- 剩余未处理：${stats.remaining}`);
  if (stats.conversation_cap > 0) {
    L.push(`- 本次处理上限：${stats.conversation_cap} 条${stats.cap_reached ? '（已到量收尾，未清空未读）' : ''}`);
  }
  if (stats.fatal) L.push(`- ⚠ 本轮异常结束：${stats.fatal}`);
  L.push('');
  L.push('## 动作统计');
  if (stats.count_request_resume_msg) L.push(`- 先发求简历话术：${stats.count_request_resume_msg} 次（发完等待后再点按钮）`);
  L.push(`- 点击「求简历」：${stats.count_request_resume} 次`);
  L.push(`- 收到简历：${stats.count_received} 份`);
  L.push(`- 直接淘汰（D 级）：${stats.count_rejected} 人`);
  L.push('');
  L.push('## 简历质量汇总');
  L.push(`- A 级：${g.A || 0} 人`);
  L.push(`- B 级：${g.B || 0} 人`);
  L.push(`- C 级：${g.C || 0} 人`);
  L.push(`- D 级：${g.D || 0} 人`);
  L.push('');

  // A / B 级名单：报告里最该先看的一段
  L.push('## 优先推进名单（A / B 级）');
  if (sA.length) {
    L.push(`### A 级 · 强匹配（${sA.length} 人）`);
    const byPosA = groupBy(sA, (x) => x.position || '(未识别岗位)');
    for (const [pos, arr] of Object.entries(byPosA)) {
      L.push(`**${pos}**`);
      arr.forEach((x) => L.push(shortlistLine(x)));
    }
  } else L.push('### A 级 · 强匹配（0 人）');
  if (sB.length) {
    L.push('');
    L.push(`### B 级 · 匹配（${sB.length} 人）`);
    const byPosB = groupBy(sB, (x) => x.position || '(未识别岗位)');
    for (const [pos, arr] of Object.entries(byPosB)) {
      L.push(`**${pos}**`);
      arr.forEach((x) => L.push(shortlistLine(x)));
    }
  } else {
    L.push('');
    L.push('### B 级 · 匹配（0 人）');
  }
  if (!sA.length && !sB.length) L.push('（本轮暂无 A / B 级候选人）');
  L.push('');

  L.push('## 待人工筛选列表（C 级）');
  if (stats.manual_c_list?.length) {
    const byPos = groupBy(stats.manual_c_list, (x) => x.position || '(未识别岗位)');
    for (const [pos, arr] of Object.entries(byPos)) {
      L.push(`### ${pos}`);
      arr.sort((a, b) => b.score - a.score).forEach((x) => L.push(`- ${x.name}（${x.score} 分）`));
    }
  } else L.push('（无）');
  L.push('');

  L.push('## 跨岗位推荐');
  if (stats.cross_position_list?.length) {
    const byTo = groupBy(stats.cross_position_list, (x) => x.to || '(未指定)');
    for (const [to, arr] of Object.entries(byTo)) {
      L.push(`### 推荐到：${to}`);
      arr.forEach((x) =>
        L.push(`- ${x.name}（投递 ${x.from} ${x.fromGrade} 级 ${x.fromScore} 分 → ${to} ${x.toGrade} 级 ${x.toScore} 分）`)
      );
    }
  } else L.push('（无）');
  L.push('');

  L.push('## 失败明细');
  if (stats.failures?.length) {
    const byPos = groupBy(stats.failures, (x) => x.position || '(未识别岗位)');
    for (const [pos, arr] of Object.entries(byPos)) {
      L.push(`### ${pos}`);
      arr.forEach((x) => L.push(`- ${x.name} — ${x.stage} — ${x.reason}`));
    }
  } else L.push('（无）');
  L.push('');

  L.push('## 运行资源与安全护栏');
  L.push(`- 建模请求：${guardRun?.requests ?? '-'} / 上限 ${guardRun?.maxRequestsPerRun ?? '-'}`);
  L.push(`- 打开页面：${guardRun?.pagesOpened ?? '-'} / 上限 ${guardRun?.maxPagesPerRun ?? '-'}`);
  L.push(`- 对外发送：${guardRun?.outbound ?? 0} 次`);
  if (guardRun?.quota) {
    L.push(`- 今日外发累计：${guardRun.quota.dailyUsed} / ${guardRun.quota.dailyCap}（本小时 ${guardRun.quota.hourlyUsed} / ${guardRun.quota.hourlyCap}）`);
  }
  if (guardRun?.humanize) {
    L.push(`- 拟真画像：${guardRun.humanize.label}（种子 ${guardRun.humanize.seed}）`);
    const s = guardRun.humanize.stats || {};
    L.push(`- 本轮拟真动作数：鼠标移动 ${s.moves || 0} 次 / 点击 ${s.clicks || 0} 次 / 按键 ${s.keys || 0} 次 / 滚动 ${s.scrolls || 0} 次`);
  }
  if (guardRun?.stopRequested) L.push('- 本轮提前结束原因：' + guardRun.stopRequested);
  L.push(`- 执行耗时：${fmtDuration(stats.duration_seconds)}`);
  if (stats.fatal) {
    L.push('');
    L.push(`## 终止原因`);
    L.push(stats.fatal);
  }
  return L.join('\n');
}

// ---- HTML 版本（自包含扁平可视化） ----
// 设计原则：与看板同款白底 + 1px 边框 + 蓝绿橙红四主色；无阴影无渐变；信息密度高、留白克制。
const GRADE_COLOR = { A: '#4F8970', B: '#5574AC', C: '#8C6A2D', D: '#A24860' };
const GRADE_BG    = { A: '#EAF4EE', B: '#EDF2FA', C: '#F8EFE2', D: '#FBEBEF' };

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&').replace(/</g, '<').replace(/>/g, '>')
    .replace(/"/g, '"').replace(/'/g, '&#39;');
}

function ringSvg(pct, color, size = 56) {
  const r = size / 2 - 5;
  const c = 2 * Math.PI * r;
  const off = c * (1 - pct);
  return `<svg width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
    <circle cx="${size/2}" cy="${size/2}" r="${r}" fill="none" stroke="#e4e7ec" stroke-width="4"/>
    <circle cx="${size/2}" cy="${size/2}" r="${r}" fill="none" stroke="${color}" stroke-width="4"
      stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}"
      stroke-linecap="round" transform="rotate(-90 ${size/2} ${size/2})"/>
    <text x="${size/2}" y="${size/2+5}" text-anchor="middle" font-size="13" font-weight="600" fill="#1b1f26">${Math.round(pct*100)}%</text>
  </svg>`;
}

function hbar(items, total, colors) {
  // items: [{label, value, color?, sub?}]，生成一条横向分布条
  const t = Math.max(1, total);
  const segs = items.map((it) => {
    const w = (it.value / t * 100).toFixed(2);
    return `<div title="${escHtml(it.label)}: ${it.value}" style="width:${w}%;background:${it.color || '#e4e7ec'}"></div>`;
  }).join('');
  const labels = items.map((it) => {
    const pct = (it.value / t * 100).toFixed(0);
    return `<div class="hbar-label"><span class="dot" style="background:${it.color || '#e4e7ec'}"></span><b>${escHtml(it.label)}</b><span class="muted">${it.value}（${pct}%）</span>${it.sub ? `<span class="sub">${escHtml(it.sub)}</span>` : ''}</div>`;
  }).join('');
  return `<div class="hbar"><div class="hbar-segs">${segs}</div><div class="hbar-labels">${labels}</div></div>`;
}

function usageBar(used, cap, label, color = '#2f6fed') {
  const pct = cap > 0 ? Math.min(100, used / cap * 100) : 0;
  const over = pct > 90;
  return `<div class="usage">
    <div class="usage-row"><span class="usage-label">${escHtml(label)}</span><b>${used} / ${cap}</b></div>
    <div class="usage-bar"><i style="width:${pct.toFixed(1)}%;background:${over ? '#c93a3a' : color}"></i></div>
  </div>`;
}

function buildHtmlReport(stats, guardRun, opts = {}) {
  const g = stats.grade_distribution || {};
  const A = g.A || 0, B = g.B || 0, C = g.C || 0, D = g.D || 0;
  const gradedTotal = A + B + C + D;
  const successRate = stats.total_processed > 0 ? stats.success / stats.total_processed : 0;
  const gradeRate = gradedTotal > 0 ? (A + B) / gradedTotal : 0;
  const req = guardRun?.requests || 0, reqCap = guardRun?.maxRequestsPerRun || 500;
  const pg = guardRun?.pagesOpened || 0, pgCap = guardRun?.maxPagesPerRun || 20;
  const q = guardRun?.quota || {};
  const hz = guardRun?.humanize || {};

  // 失败原因聚合
  const failReasons = (stats.failures || []).reduce((m, f) => {
    const k = `${f.stage || 'unknown'} · ${f.reason || ''}`;
    m[k] = (m[k] || 0) + 1; return m;
  }, {});
  const failRows = Object.entries(failReasons).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => ({ label: k, value: v, color: '#c93a3a' }));

  // 跨岗位推荐 / C 级待人工按目标岗位 / 当前岗位分组
  const crossBy = groupBy(stats.cross_position_list || [], (x) => x.to || '(未指定)');
  const manualBy = groupBy(stats.manual_c_list || [], (x) => x.position || '(未识别岗位)');

  const css = `
    :root{
      --bg:#F4F6FA; --surface:#FFFFFF; --surface-2:#F8FAFD; --surface-3:#EEF2F8;
      --line:#E5EAF2; --line-2:#D5DCE6;
      --text:#2A3142; --text-2:#5D6678; --text-3:#8B95A8;
      --indigo:#6B86B8; --indigo-d:#5574AC; --indigo-bg:#EDF2FA; --indigo-bd:#C7D5EE;
      --teal:#7CB89B; --teal-bg:#EAF4EE; --teal-bd:#BFE0CF;
      --apricot:#D4A36A; --apricot-bg:#F8EFE2; --apricot-bd:#EDD7B5;
      --rose:#D67A8E; --rose-bg:#FBEBEF; --rose-bd:#F2C8D2;
      --lilac:#9180C0; --lilac-bg:#EFEBF8; --lilac-bd:#D4CAE9;
      --r-sm:8px; --r:14px; --r-lg:20px; --r-pill:999px;
      --shadow-1:0 1px 2px rgba(28,35,51,.04),0 1px 3px rgba(28,35,51,.04);
    }
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font:13.5px/1.75 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:32px;}
    .wrap{max-width:960px;margin:0 auto}
    .head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:22px;padding-bottom:18px;border-bottom:1px solid var(--line)}
    .head h1{margin:0 0 6px;font-size:24px;font-weight:500;letter-spacing:.005em;display:flex;align-items:center;gap:10px}
    .head h1::before{content:"";display:inline-block;width:5px;height:22px;border-radius:3px;background:linear-gradient(180deg,var(--indigo),var(--lilac))}
    .head .meta{font-size:12.5px;color:var(--text-2)}
    .head .meta b{color:var(--text);font-variant-numeric:tabular-nums}
    h2{margin:0;font-size:14px;font-weight:500;color:var(--text);padding-left:14px;position:relative;letter-spacing:.005em}
    h2::before{content:"";position:absolute;left:0;top:8px;width:5px;height:5px;border-radius:50%;background:var(--indigo)}
    h3{margin:14px 0 6px;font-size:13px;font-weight:500;color:var(--text)}
    .muted{color:var(--text-3);font-size:12px}
    .sub{color:var(--text-2);font-size:12px;margin-left:8px}
    .sec{margin-bottom:18px}
    .kpi-row{display:grid;grid-template-columns:repeat(5,1fr);gap:14px;margin-bottom:18px}
    .kpi{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:14px 16px;position:relative;overflow:hidden}
    .kpi::after{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:linear-gradient(180deg,transparent,var(--indigo-bg));border-radius:3px 0 0 3px}
    .kpi-label{font-size:11.5px;color:var(--text-3);letter-spacing:.02em}
    .kpi-value{font-size:28px;font-weight:500;line-height:1.05;color:var(--text);font-variant-numeric:tabular-nums;margin-top:6px}
    .kpi-sub{font-size:12px;color:var(--text-3);margin-top:5px}
    .rings{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin-bottom:18px}
    .ring{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:18px 20px;display:flex;align-items:center;gap:18px;box-shadow:var(--shadow-1)}
    .ring svg{flex:0 0 auto}
    .ring-body{font-size:12.5px;color:var(--text-2);line-height:1.65}
    .ring-body b{display:block;font-size:15px;color:var(--text);font-weight:500;margin-bottom:3px}
    .ring-body small{color:var(--text-3);font-size:11.5px}
    .card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:18px 22px;box-shadow:var(--shadow-1);margin-bottom:18px}
    .card-row{display:flex;align-items:center;justify-content:space-between;margin-bottom:10px}
    .card-row h2{margin:0}
    .hbar{background:var(--surface);border:1px solid var(--line);border-radius:var(--r-lg);padding:16px 20px;box-shadow:var(--shadow-1);margin-bottom:18px}
    .hbar-segs{display:flex;height:10px;border-radius:var(--r-pill);overflow:hidden;background:var(--surface-3);margin-bottom:12px;gap:2px}
    .hbar-segs > div{height:100%;transition:width .35s ease}
    .hbar-labels{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;font-size:13px}
    .hbar-label{display:flex;align-items:center;gap:7px;color:var(--text-2)}
    .hbar-label .dot{width:10px;height:10px;border-radius:3px;display:inline-block}
    .hbar-label b{color:var(--text);font-variant-numeric:tabular-nums}
    .grade-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:8px}
    .grade-cell{border:1px solid var(--line);border-radius:var(--r);padding:14px 16px;display:flex;justify-content:space-between;align-items:center;background:var(--surface-2)}
    .grade-cell .badge{font-size:12px;padding:3px 10px;border-radius:var(--r-pill);font-weight:500}
    .grade-cell .num{font-size:22px;font-weight:500;font-variant-numeric:tabular-nums}
    .tbl{width:100%;border-collapse:separate;border-spacing:0;font-size:13px;background:var(--surface);border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
    .tbl th,.tbl td{padding:10px 14px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
    .tbl thead th{font-weight:500;color:var(--text-3);font-size:12px;background:var(--surface-2);letter-spacing:.02em;text-transform:none}
    .tbl tr:last-child td{border-bottom:none}
    .tbl tbody tr:hover{background:var(--surface-2)}
    .badge{display:inline-block;padding:2px 9px;border-radius:var(--r-pill);font-size:11.5px;font-weight:500;line-height:1.7;border:1px solid transparent}
    .empty{padding:22px;text-align:center;color:var(--text-3);font-size:13px;background:var(--surface-2);border-radius:var(--r);margin-top:10px}
    .grid2{display:grid;grid-template-columns:1fr 1fr;gap:18px}
    .usage-row{display:flex;justify-content:space-between;align-items:center;font-size:12.5px;margin-bottom:6px;color:var(--text-2)}
    .usage-row b{color:var(--text);font-variant-numeric:tabular-nums;font-weight:500}
    .usage-bar{height:8px;background:var(--surface-3);border-radius:var(--r-pill);overflow:hidden;margin-bottom:10px}
    .usage-bar i{display:block;height:100%;border-radius:var(--r-pill);transition:width .35s ease}
    .usage + .usage{margin-top:6px}
    .stack{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}
    .tag{font-size:11.5px;padding:3px 10px;border:1px solid var(--line);border-radius:var(--r-pill);color:var(--text-2);background:var(--surface)}
    .fatal{background:var(--rose-bg);border:1px solid var(--rose-bd);color:#A24860;padding:12px 14px;border-radius:var(--r);font-size:13px;margin-top:10px;display:flex;align-items:center;gap:8px}
    .fatal::before{content:"⚠";font-size:14px}
    .pill{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:var(--r-pill);background:var(--surface-2);font-size:12px;color:var(--text-2);border:1px solid var(--line)}
    @media print{body{background:#fff;padding:0}.card,.kpi,.ring,.hbar{break-inside:avoid}}
    @media(max-width:720px){.kpi-row{grid-template-columns:repeat(2,1fr)}.rings{grid-template-columns:1fr}.grid2{grid-template-columns:1fr}.grade-grid{grid-template-columns:repeat(2,1fr)}.head{flex-direction:column;align-items:flex-start}}
  `;

  const gradeCells = [
    { k: 'A', n: A, desc: '强匹配', cls: 'green' },
    { k: 'B', n: B, desc: '匹配', cls: 'blue' },
    { k: 'C', n: C, desc: '可考虑', cls: 'amber' },
    { k: 'D', n: D, desc: '不匹配', cls: 'red' },
  ].map((x) => `
    <div class="grade-cell">
      <div><span class="badge" style="background:${GRADE_BG[x.k]};color:${GRADE_COLOR[x.k]};">${x.k} 级</span>
        <div class="muted" style="margin-top:2px;">${x.desc}</div></div>
      <div class="num" style="color:${GRADE_COLOR[x.k]};">${x.n}</div>
    </div>`).join('');

  const gradeBar = hbar([
    { label: 'A', value: A, color: GRADE_COLOR.A },
    { label: 'B', value: B, color: GRADE_COLOR.B },
    { label: 'C', value: C, color: GRADE_COLOR.C },
    { label: 'D', value: D, color: GRADE_COLOR.D },
  ], gradedTotal);

  const actionBar = hbar([
    { label: '求简历', value: stats.count_request_resume || 0, color: GRADE_COLOR.B },
    { label: '收到简历', value: stats.count_received || 0, color: GRADE_COLOR.A },
    { label: '淘汰', value: stats.count_rejected || 0, color: GRADE_COLOR.D },
    { label: '跳过寒暄', value: stats.skipped_chat || 0, color: '#8b94a3' },
  ], Math.max(1, stats.total_processed));

  // 跨岗位推荐行
  const crossRows = [];
  for (const [to, arr] of Object.entries(crossBy)) {
    for (const x of arr.sort((a, b) => (b.toScore || 0) - (a.toScore || 0))) {
      crossRows.push(`<tr>
        <td>${escHtml(x.name)}</td>
        <td><span class="badge" style="background:${GRADE_BG[x.fromGrade]};color:${GRADE_COLOR[x.fromGrade]};">${escHtml(x.fromGrade || '-')}</span> ${escHtml(x.fromScore || '')}</td>
        <td>${escHtml(x.from)}</td>
        <td>→</td>
        <td>${escHtml(to)}</td>
        <td><span class="badge" style="background:${GRADE_BG[x.toGrade]};color:${GRADE_COLOR[x.toGrade]};">${escHtml(x.toGrade || '-')}</span> ${escHtml(x.toScore || '')}</td>
      </tr>`);
    }
  }
  const crossTable = crossRows.length ? `<table class="tbl">
    <thead><tr><th>候选人</th><th>原评分</th><th>原岗位</th><th></th><th>推荐岗位</th><th>新评分</th></tr></thead>
    <tbody>${crossRows.join('')}</tbody></table>` : `<div class="empty">无跨岗位推荐</div>`;

  // C 级待人工行
  const manualRows = [];
  for (const [pos, arr] of Object.entries(manualBy)) {
    arr.sort((a, b) => b.score - a.score).forEach((x) => {
      manualRows.push(`<tr>
        <td>${escHtml(x.name)}</td>
        <td>${escHtml(pos)}</td>
        <td><b>${escHtml(x.score)}</b></td>
        <td class="muted">${escHtml(x.reason || '')}</td>
      </tr>`);
    });
  }
  const manualTable = manualRows.length ? `<table class="tbl">
    <thead><tr><th>候选人</th><th>投递岗位</th><th>分数</th><th>原因</th></tr></thead>
    <tbody>${manualRows.join('')}</tbody></table>` : `<div class="empty">无待人工 C 级候选人</div>`;

  // A / B 级优先推进名单（台账兜底，保证历史轮次也能看到人）
  const { A: sA, B: sB } = mergeShortlist(stats, opts.ledgerRecords);
  const shortRows = [...sA, ...sB].map((x) => {
    const kw = x.kwRate != null
      ? `契合 ${escHtml(x.kwRate)}%${x.kwBonus ? ` <span class="muted">+${escHtml(x.kwBonus)}</span>` : ''}`
      : '<span class="muted">-</span>';
    const hl = x.highlights?.length
      ? x.highlights.slice(0, 2).map((h) => `<div>${escHtml(h)}</div>`).join('')
      : '<span class="muted">-</span>';
    const act = x.action === 'request_resume'
      ? (x.autoActed ? '<span class="badge" style="background:var(--teal-bg);color:#4F8970;">已点求简历</span>'
        : '<span class="badge" style="background:var(--surface-3);color:var(--text-2);">建议求简历</span>')
      : `<span class="badge" style="background:var(--surface-3);color:var(--text-2);">${escHtml(x.action || '-')}</span>`;
    const when = x.at ? new Date(x.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '-';
    return `<tr>
      <td><span class="badge" style="background:${GRADE_BG[x.grade]};color:${GRADE_COLOR[x.grade]};">${escHtml(x.grade)} 级</span></td>
      <td><b style="font-size:15px;color:${GRADE_COLOR[x.grade]};">${escHtml(x.score ?? '-')}</b></td>
      <td><b>${escHtml(x.name)}</b>${x.source === 'ledger' ? ' <span class="muted">(台账)</span>' : ''}</td>
      <td>${escHtml(x.position || '-')}</td>
      <td>${kw}</td>
      <td class="muted" style="font-size:12px;line-height:1.6;">${hl}</td>
      <td>${act}</td>
      <td class="muted">${escHtml(when)}</td>
    </tr>`;
  }).join('');
  const shortTable = shortRows ? `<table class="tbl">
    <thead><tr><th>等级</th><th>分数</th><th>候选人</th><th>投递岗位</th><th>关键词</th><th>主要亮点</th><th>动作</th><th>时间</th></tr></thead>
    <tbody>${shortRows}</tbody></table>`
    : `<div class="empty">本轮暂无 A / B 级候选人</div>`;
  const shortSummary = `${sA.length ? `<span class="tag" style="background:var(--teal-bg);color:#4F8970;border-color:var(--teal-bd);">A 级 ${sA.length} 人</span>` : ''}`
    + `${sB.length ? ` <span class="tag" style="background:var(--indigo-bg);color:var(--indigo-d);border-color:var(--indigo-bd);">B 级 ${sB.length} 人</span>` : ''}`;

  // 失败明细
  const failTableRows = (stats.failures || []).slice(0, 50).map((f) => `<tr>
    <td>${escHtml(f.name)}</td>
    <td>${escHtml(f.position || '')}</td>
    <td><span class="tag">${escHtml(f.stage || '')}</span></td>
    <td class="muted">${escHtml(f.reason || '')}</td>
  </tr>`).join('');
  const failTable = failTableRows ? `<table class="tbl">
    <thead><tr><th>候选人</th><th>投递岗位</th><th>失败环节</th><th>原因</th></tr></thead>
    <tbody>${failTableRows}</tbody></table>` : `<div class="empty">无失败</div>`;

  const failByStage = (stats.failures || []).reduce((m, f) => {
    m[f.stage || 'unknown'] = (m[f.stage || 'unknown'] || 0) + 1; return m;
  }, {});
  const failStack = Object.entries(failByStage).sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `<span class="tag" style="background:var(--red-bg);color:var(--red);border-color:#f3c9c9;">${escHtml(k)} × ${v}</span>`).join(' ');

  const stopTag = guardRun?.stopRequested
    ? `<span class="tag" style="background:var(--red-bg);color:var(--red);border-color:#f3c9c9;">提前终止 · ${escHtml(guardRun.stopRequested)}</span>` : '';
  const humanizeTag = hz.label
    ? `<span class="tag">拟真画像：${escHtml(hz.label)}（种子 ${escHtml(hz.seed || '-')}）</span>` : '';
  const statsTag = hz.stats
    ? `<span class="tag">动作：鼠标 ${escHtml(hz.stats.moves||0)} / 点击 ${escHtml(hz.stats.clicks||0)} / 按键 ${escHtml(hz.stats.keys||0)} / 滚 ${escHtml(hz.stats.scrolls||0)}</span>` : '';

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>招聘自动化报告 — ${escHtml(stats.date)}</title>
<style>${css}</style></head><body><div class="wrap">

<div class="head">
  <h1>招聘自动化报告</h1>
  <div class="meta">${escHtml(stats.date)} · ${escHtml(opts.subtitle || '单次运行摘要')}${stats.demo ? ' <span class="pill" style="background:var(--apricot-bg);border-color:var(--apricot-bd);color:#8C6A2D;">示例数据</span>' : ''}${stopTag}${humanizeTag}${statsTag}</div>
</div>

<div class="kpi-row">
  <div class="kpi"><div class="kpi-label">处理</div><div class="kpi-value">${stats.total_processed || 0}</div><div class="kpi-sub">本次会话合计</div></div>
  <div class="kpi"><div class="kpi-label">成功</div><div class="kpi-value">${stats.success || 0}</div><div class="kpi-sub">${stats.failed || 0} 失败 · ${stats.remaining || 0} 剩余</div></div>
  <div class="kpi"><div class="kpi-label">跳过</div><div class="kpi-value">${stats.skipped_chat || 0}</div><div class="kpi-sub">寒暄 / 已处理</div></div>
  <div class="kpi"><div class="kpi-label">外发</div><div class="kpi-value">${guardRun?.outbound || 0}</div><div class="kpi-sub">点击求简历 + 不合适 + 发话术</div></div>
  <div class="kpi"><div class="kpi-label">耗时</div><div class="kpi-value">${fmtDuration(stats.duration_seconds)}</div><div class="kpi-sub">${escHtml(stats.runId || '')}</div></div>
</div>

<div class="rings">
  <div class="ring">${ringSvg(successRate, '#6B86B8')}
    <div class="ring-body"><b>成功率</b>成功 / 处理<br>= ${stats.success || 0} / ${stats.total_processed || 0}</div></div>
  <div class="ring">${ringSvg(gradeRate, '#7CB89B')}
    <div class="ring-body"><b>高匹配占比</b>（A+B）/ 评过分<br>= ${A + B} / ${gradedTotal}</div></div>
  <div class="ring">${ringSvg(req / reqCap, req / reqCap > 0.9 ? '#D67A8E' : '#D4A36A')}
    <div class="ring-body"><b>建模请求用量</b>${req} / ${reqCap}</div></div>
</div>

<div class="card">
  <div class="card-row"><h2>简历等级分布</h2><span class="muted" style="margin-left:auto">评过分合计 ${gradedTotal} 人</span></div>
  ${gradeBar}
  <div class="grade-grid">${gradeCells}</div>
</div>

<div class="card">
  <div class="card-row"><h2>优先推进名单（A / B 级）</h2><span class="muted" style="margin-left:auto">${shortSummary || '暂无'}</span></div>
  ${shortTable}
</div>

<div class="card">
  <div class="card-row"><h2>本轮动作构成</h2><span class="muted" style="margin-left:auto">基于本次处理 ${stats.total_processed || 0} 条</span></div>
  ${actionBar}
</div>

<div class="card">
  <div class="card-row"><h2>跨岗位推荐（人工转推荐）</h2><span class="muted" style="margin-left:auto">${(stats.cross_position_list || []).length} 条</span></div>
  ${crossTable}
</div>

<div class="card">
  <div class="card-row"><h2>C 级待人工筛选</h2><span class="muted" style="margin-left:auto">${(stats.manual_c_list || []).length} 条</span></div>
  ${manualTable}
</div>

<div class="card">
  <div class="card-row"><h2>失败明细</h2><span class="muted" style="margin-left:auto">${(stats.failures || []).length} 条</span></div>
  ${failStack ? `<div style="margin-bottom:8px;">${failStack}</div>` : ''}
  ${failTable}
</div>

<div class="grid2">
  <div class="card">
    <h2>护栏用量</h2>
    ${usageBar(req, reqCap, '建模请求', '#6B86B8')}
    ${usageBar(pg, pgCap, '打开页面', '#7CB89B')}
    ${q.dailyCap ? usageBar(q.dailyUsed || 0, q.dailyCap, '今日外发额度', '#D4A36A') : ''}
    ${q.hourlyCap ? usageBar(q.hourlyUsed || 0, q.hourlyCap, '本小时外发额度', '#D4A36A') : ''}
  </div>
  <div class="card">
    <h2>运行配置</h2>
    <div class="stack">
      <span class="tag">画像：${escHtml(hz.label || '-')}</span>
      <span class="tag">种子：${escHtml(hz.seed || '-')}</span>
      <span class="tag">试运行：${stats.dryRun ? '是' : '否'}</span>
      <span class="tag">运行 ID：${escHtml(stats.runId || '-')}</span>
    </div>
    <h3 style="margin-top:14px;">本次评分阈值</h3>
    <div class="stack">
      <span class="tag">A ≥ ${escHtml(opts.thresholds?.A ?? 90)}</span>
      <span class="tag">B ≥ ${escHtml(opts.thresholds?.B ?? 72)}</span>
      <span class="tag">C ≥ ${escHtml(opts.thresholds?.C ?? 55)}</span>
    </div>
  </div>
</div>

${stats.fatal ? `<div class="fatal"><b>终止原因：</b>${escHtml(stats.fatal)}</div>` : ''}

<div class="muted" style="margin-top:18px;text-align:center;">
  生成于 ${escHtml(new Date().toLocaleString('zh-CN', { hour12: false }))}
</div>

</div></body></html>`;
}

// ---- demo 过滤 ----
function isDemo(stats) {
  return stats && stats.demo === true;
}
function filterReal(runs) {
  return (runs || []).filter((r) => !isDemo(r));
}

// ---- IM 推送相关（保留兼容） ----
function chunkMarkdown(md, maxBytes = 3500) {
  const lines = md.split('\n');
  const chunks = [];
  let cur = '';
  for (const line of lines) {
    if (Buffer.byteLength(cur + line + '\n', 'utf8') > maxBytes && cur) {
      chunks.push(cur.trimEnd());
      cur = '';
    }
    cur += line + '\n';
  }
  if (cur.trim()) chunks.push(cur.trimEnd());
  return chunks.length ? chunks : [''];
}

function buildPayload(channel, text) {
  switch (channel) {
    case 'wecom':
      return { msgtype: 'markdown', markdown: { content: text } };
    case 'dingtalk':
      return { msgtype: 'markdown', markdown: { title: 'Boss直聘招聘自动化报告', text } };
    case 'feishu':
      return { msg_type: 'text', content: { text } };
    case 'serverchan':
      return null;
    default:
      return { text };
  }
}

async function pushReport(notify, markdown, log) {
  if (!notify?.webhookUrl) return { ok: false, reason: '未配置 webhook，已仅保存到本地' };
  const chunks = chunkMarkdown(markdown, 3500);
  for (let i = 0; i < chunks.length; i++) {
    const text = chunks.length > 1 ? `${chunks[i]}\n\n(${i + 1}/${chunks.length})` : chunks[i];
    const payload = buildPayload(notify.channel, text);
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), notify.timeoutMs || 10000);
      const res = await fetch(notify.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ctl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    } catch (e) {
      if (log) log('warn', `报告推送第 ${i + 1} 段失败：${e.message}`);
      return { ok: false, reason: e.message };
    }
  }
  return { ok: true, chunks: chunks.length };
}

module.exports = { buildReport, buildHtmlReport, pushReport, chunkMarkdown, fmtDuration, filterReal, isDemo };
