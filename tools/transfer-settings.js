'use strict';
// 仅转移指定的本地业务设置。不要将导出文件放进仓库。
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const format = 'hr-business-settings-v1';
const pick = (obj, keys) => Object.fromEntries(keys.split(' ').filter(k => Object.hasOwn(obj || {}, k)).map(k => [k, obj[k]]));
function portable(cfg) {
  if (!Array.isArray(cfg?.positions) || !cfg.positions.length) throw Error('岗位列表不存在或为空，未写入文件。');
  const settings = pick(cfg, 'sharedJd hardFilter dimensionDescriptions scoringConfig');
  settings.positions = cfg.positions.map(p => {
    if (!p?.jobId || !p.jobName) throw Error('存在缺少 ID 或名称的岗位，请先核对。');
    return pick(p, 'jobId jobName group enabled jobType jdText keywords kwGate kwBonus kwPenalty kwFloor industryVeto hardFilter vetoRules inComparison compareTargets');
  });
  if (new Set(settings.positions.map(p => p.jobId)).size !== settings.positions.length) throw Error('岗位 ID 重复，请先核对。');
  settings.scripts = pick(cfg.scripts, 'received_resume request_resume ask_availability');
  settings.grading = { ...pick(cfg.grading, 'thresholds readResumeOnChat useOwnJdForPrimary requestResumeDelayMs'),
    dryRun: true, autoRequestResume: false, autoReject: false, autoSendThankYou: false, autoActOnChat: false };
  settings.guard = { maxConversationsPerRun: 1 };
  const text = JSON.stringify(settings);
  if (/"(?:apiKey|webhookUrl|authorization|secret|password|token|cookie|__proto__|constructor|prototype)"\s*:|github_pat_|gh[pousr]_[a-z0-9]{18,}|sk-[a-z0-9_-]{20,}/i.test(text)) throw Error('设置中疑似含凭据或异常字段，未写入文件。');
  return settings;
}
function main([mode, src, dest]) {
  if (!src || !(mode === 'export' && dest || mode === 'import' && !dest)) throw Error('用法：export 源配置 外部路径.private.json 或 import 外部路径.private.json');
  const file = JSON.parse(fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, ''));
  let target, content;
  if (mode === 'export') {
    target = path.join(fs.realpathSync(path.dirname(path.resolve(dest))), path.basename(dest));
    const rel = path.relative(fs.realpathSync(root), target);
    if (!target.endsWith('.private.json') || !(path.isAbsolute(rel) || rel.startsWith('..' + path.sep))) throw Error('请指定仓库外的受保护目录，文件名需以 .private.json 结尾。');
    content = {format, settings: portable(file)};
  } else {
    if (file?.format !== format) throw Error('需要由本工具导出的设置。');
    content = portable(file.settings);
    const dir = path.join(root, 'data');
    fs.mkdirSync(dir,{recursive:true});
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error('请检查 data 路径。');
    target = path.join(dir, 'config.json');
  }
  fs.writeFileSync(target, JSON.stringify(content,null,2)+'\n',{flag:'wx',mode:0o600});
  if (mode === 'export') console.log('已导出业务设置。文件未加密，请自行核查自由文本并妥善保管。');
  else console.log('已导入，试运行开启，上限 1，自动动作关闭。请核对岗位和规则。');
}
try { main(process.argv.slice(2)); } catch(e) {
  console.error(e.code === 'EEXIST' ? '目标已存在，未覆盖原文件。' : e instanceof SyntaxError ? 'JSON 格式错误。' : e.message);
  process.exitCode = 1;
}
