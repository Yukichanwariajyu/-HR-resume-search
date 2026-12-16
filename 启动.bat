@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Boss直聘招聘自动化助手

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  [错误] 未检测到 Node.js。
  echo  请先安装 Node.js 22 或更高版本：https://nodejs.org
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo [1/2] 首次运行，正在安装依赖（需要联网，约 1-3 分钟）...
  call npm install
  if errorlevel 1 (
    echo.
    echo  [错误] 依赖安装失败。请检查网络后重试。
    pause
    exit /b 1
  )
)

echo [2/2] 正在启动...
call npm start
