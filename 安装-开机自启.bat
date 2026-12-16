@echo off
chcp 65001 > nul
title 安装 Boss直聘招聘助手 - 开机自启（看门狗模式）
cd /d "%~dp0"

echo ===================================================
echo  安装开机自启（Windows 任务计划程序）
echo ===================================================
echo.
echo 开机或登录时会自动以「看门狗模式」启动服务。
echo 服务与看门狗在后台运行，不弹窗。
echo.
echo 健康检查：http://127.0.0.1:39001/api/health
echo 卸载命令：运行 卸载-开机自启.bat
echo.

set TASK_NAME=BossRecruitAgent Watchdog
set BAT_PATH=%CD%\启动-watchdog.bat

REM 检查是否已存在
schtasks /QUERY /TN "%TASK_NAME%" >nul 2>&1
if not errorlevel 1 (
    echo [提示] 任务已存在，先删除旧的…
    schtasks /DELETE /TN "%TASK_NAME%" /F >nul 2>&1
)

REM 创建任务：登录时启动，最高权限，BAT 在前台/cmd 窗口中执行（用户态即可，不需要 SYSTEM）
schtasks /CREATE ^
    /TN "%TASK_NAME%" ^
    /TR "\"%BAT_PATH%\"" ^
    /SC ONLOGON ^
    /RL HIGHEST ^
    /F >nul 2>&1
if errorlevel 1 (
    echo [失败] schtasks 创建任务失败。请右键以管理员身份运行本脚本。
    pause
    exit /b 1
)

echo [完成] 已创建任务：%TASK_NAME%
echo 触发条件：用户登录时
echo 执行命令："%BAT_PATH%"
echo.
echo 验证：schtasks /QUERY /TN "%TASK_NAME%"
echo 立即试跑：schtasks /RUN /TN "%TASK_NAME%"
echo 卸载：运行 卸载-开机自启.bat
echo.
pause
