# Project context for recovery

This is a Windows desktop application for assisted recruitment workflow management. The code lives in `src/`; the Electron entry point is `src/main.js`, the local service is `src/server.js`, and the browser automation and workflow are in `src/core/`. The UI is in `src/ui/`. `src/watchdog.js` and `src/cleanup.js` support long-running operation and maintenance.

## Start on another Windows computer

1. Install Git and a current Node.js LTS release.
2. Clone this repository and open the project folder.
3. Run `npm install` (or use `启动.bat`, which installs dependencies on first run).
4. Start with `npm start` or `启动.bat`.
5. In the app configuration page, restore the LLM endpoint, API key, model, positions, job descriptions, notification settings, and other local settings. These values are intentionally not stored in this repository.
6. Sign in to the recruitment site in the dedicated Chrome window on the new computer. Browser login profiles are local and are intentionally excluded.
7. Run the built-in self-check and verify the selectors against the current site. Start in dry-run mode before enabling actions.
8. To run at sign-in, use `安装-开机自启.bat` after confirming the app works. Use `卸载-开机自启.bat` to remove the scheduled task.

For operating modes, health checks, watchdog behavior, cleanup, and troubleshooting, see `STABILITY.md`. For app usage and configuration fields, see `README.md`.

## Backup scope

Git tracks the application source, package manifests, launch scripts, and documentation. The local `data/` directory contains runtime records and configuration, including candidate information and credentials; it is excluded. `node_modules/`, browser profiles, temporary files, and logs are also excluded. WorkBuddy's raw memory notes may contain candidate names and evaluations, so they remain local. This file is a sanitized technical summary for project recovery.

A fresh clone restores the code, not local account sessions, API credentials, candidate records, or the currently running service process. Reconfigure credentials and sign in again on each computer.
