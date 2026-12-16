'use strict';
// Electron 主进程：自己拉起本地服务，再用窗口加载界面。

const path = require('node:path');
const { app, BrowserWindow, shell, dialog } = require('electron');
const { startServer } = require('./launch');

const ROOT = path.resolve(__dirname, '..');
let win = null;
let ctx = null;

async function boot() {
  ctx = await startServer();
  win = new BrowserWindow({
    width: 1440,
    height: 940,
    minWidth: 1080,
    minHeight: 720,
    title: 'Boss直聘招聘自动化助手',
    backgroundColor: '#f6f7f9',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadURL(ctx.url);

  // 外链一律交给系统浏览器，避免在应用窗口里打开第三方页面
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 首次启动展示一次风险告知
  const cfg = ctx.store.getConfig();
  if (!cfg.acknowledgedRisk) {
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: ['我已了解并自行承担风险', '退出'],
      defaultId: 1,
      cancelId: 1,
      title: '风险告知',
      message: '本工具会对 Boss直聘 执行自动化操作',
      detail:
        '自动点击「求简历」「不合适」、自动发送消息，属于 Boss直聘《用户协议》第八条第 10 项明令禁止的第三方工具接入行为。\n\n'
        + '平台采用设备指纹 + 行为时序 + 语义识别联合风控，本工具内置的护栏只能降低被识别概率，不能消除账号被限流或封禁的风险。\n\n'
        + '另外，抓取并分析候选人简历属于处理个人信息，请确认已履行告知义务并取得相应授权。\n\n'
        + '建议先用「试运行」（dry-run）模式跑通全流程，确认评分与选择器都正确后再关闭试运行。',
    });
    if (response === 1) { app.quit(); return; }
    ctx.store.saveConfig({ acknowledgedRisk: true });
  }
}

app.whenReady().then(boot);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) boot();
});

app.on('before-quit', () => {
  try { ctx?.pipeline?.stop('应用退出'); } catch { /* ignore */ }
});
