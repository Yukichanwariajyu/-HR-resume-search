@echo off
chcp 65001 > nul
title Boss直聘招聘助手 - 看门狗模式
cd /d "%~dp0"

echo ===================================================
echo  启动看门狗（自动守护服务，崩溃后自动拉起）
echo ===================================================
echo.
echo 端口：       39001
echo 健康检查：   http://127.0.0.1:39001/api/health
echo 看门狗日志：%CD%\data\logs\watchdog.log
echo.
echo 关闭窗口 = 停止看门狗（也会停止服务）。
echo 如需完全后台运行，请改用 安装-开机自启.bat + 任务计划程序。
echo.

if not exist "data\logs" mkdir "data\logs" 2>nul

node src\watchdog.js
if errorlevel 1 (
    echo.
    echo [错误] 看门狗退出。按任意键关闭...
    pause > nul
)
