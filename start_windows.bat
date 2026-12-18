@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 星仔排课 - 小学智能排课软件

where py >nul 2>nul
if not errorlevel 1 (
  py -3 app.py
) else (
  where python >nul 2>nul
  if errorlevel 1 (
    echo.
    echo 未检测到 Python。请安装 Python 3.10 或更高版本，并在安装时勾选 Add Python to PATH。
    echo 下载地址：https://www.python.org/downloads/
    echo.
    pause
    exit /b 1
  )
  python app.py
)

if errorlevel 1 pause

