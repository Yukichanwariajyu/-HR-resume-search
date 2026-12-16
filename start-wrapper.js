'use strict';
// Silent launcher used by Windows Task Scheduler.
// Spawns the service as a detached, windowless process so it survives after
// the scheduler's launcher exits. Same technique as src/watchdog.js.
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = __dirname;
const node = path.join(root, 'runtime', 'node.exe');
const entry = path.join(root, 'src', 'launch.js');

const child = spawn(node, [entry, '--browser', '--as-daemon'], {
  cwd: root,
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
child.unref();
