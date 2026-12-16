'use strict';
// 只用虚构数据，在独立目录创建 Store。不连接招聘网站，不启动 Chrome。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createServer } = require('../src/server');
const { DEFAULT_CONFIG } = require('../src/core/store');
const { ResumeService } = require('../src/core/resume');
const { resolveScoring, resolveHardFilter } = require('../src/core/resume-rubric');

async function check() {
  assert.equal(typeof WebSocket, 'function', '需要带全局 WebSocket 的 Node.js，建议 Node 24');
  const model = structuredClone(DEFAULT_CONFIG.scoringConfig);
  assert.equal(DEFAULT_CONFIG.grading.dryRun, true);
  assert.equal(resolveScoring(model).keys.length, 7);
  model.customDimensions = [{key:'sample', group:'potential', ratio:10, enabled:true, mode:'evidence'}];
  const { weights } = resolveScoring(model);
  assert.ok(Math.abs(weights.sample - 0.3 * 10 / 110) < 1e-9);
  assert.ok(Math.abs(Object.values(weights).reduce((a,b) => a+b, 0) - 1) < 1e-9);
  assert.equal(resolveHardFilter({enabled:true},{enabled:true}).source, 'global');
  assert.equal(resolveHardFilter({enabled:false},{enabled:true}).source, 'position');
  const service = new ResumeService({});
  assert.equal(service.decide({gradePrimary:'C'}).toList, 'manual_c');
  assert.equal(service.decide({gradePrimary:'C',roundTwoResult:{recommended:{total_score:95}},thresholds:DEFAULT_CONFIG.grading.thresholds}).toList, 'cross_position');
  console.log('PASS 评分权重、全局覆盖、C 档分流与首次试运行默认值');
  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hr-restore-'));
  let ctx;
  try {
    ctx = createServer(testRoot);
    ctx.server.listen(0, '127.0.0.1');
    await once(ctx.server, 'listening');
    const base = 'http://127.0.0.1:' + ctx.server.address().port;
    // 健康检查只探测自己的临时端口，避免接触已运行的专用浏览器。
    ctx.store.saveConfig({profile:{cdpPort:ctx.server.address().port}});
    const get = async route => {
      const r = await fetch(base + route, {signal:AbortSignal.timeout(12000)});
      assert.equal(r.status, 200, route);
      return r;
    };
    const html = await (await get('/')).text();
    for (const tab of ['board','positions','dimensions','run','report','config']) assert.ok(html.includes('data-tab="'+tab+'"'), tab);
    for (const id of ['icebergSvg','customDimList','pdTabs']) assert.ok(html.includes('id="'+id+'"'), id);
    const health = await (await get('/api/health')).json();
    assert.equal(health.ok,true);
    assert.equal(health.running,false);
    assert.equal(health.fatalErrors,0);
    ctx.store.upsertRecord({conversationKey:'example',messageKey:'one',status:'success'});
    assert.ok(ctx.store.isProcessed('example','one'));
    assert.ok(!ctx.store.isProcessed('example','two'));
    console.log('PASS 隔离看板、六个页签、健康检查、空闲状态与消息去重');
  } finally {
    if (ctx) await ctx.closeServer();
    fs.rmSync(testRoot, {recursive:true,force:true});
  }
}
check().catch(err => { console.error(err.message); process.exitCode = 1; });
