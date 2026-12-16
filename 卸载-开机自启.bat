@echo off
chcp 65001 > nul
title 卸载 Boss直聘招聘助手 - 开机自启
cd /d "%~dp0"

set TASK_NAME=BossRecruitAgent Watchdog

echo 正在删除任务：%TASK_NAME%
schtasks /DELETE /TN "%TASK_NAME%" /F
if errorlevel 1 (
    echo [提示] 任务不存在或删除失败（可能之前未安装）。
) else (
    echo [完成] 已卸载。
)
echo.
pause
