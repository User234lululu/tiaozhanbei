@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

cd /d "%~dp0"

echo ==================================================
echo   码迹 CodeTrail · 公网安全演示启动脚本
echo   （已自动禁用远程 gcc 代码执行，保障本机安全）
echo ==================================================

set "CODETRAIL_PUBLIC_DEMO=1"

set "PY_CMD="
py -3.14 -c "import fastapi, uvicorn" >nul 2>nul
if not errorlevel 1 (
    set "PY_CMD=py -3.14"
) else (
    py -c "import fastapi, uvicorn" >nul 2>nul
    if not errorlevel 1 (
        set "PY_CMD=py"
    ) else (
        python -c "import fastapi, uvicorn" >nul 2>nul
        if not errorlevel 1 (
            set "PY_CMD=python"
        )
    )
)

if "!PY_CMD!"=="" (
    echo [错误] 未找到已安装 fastapi 与 uvicorn 的 Python 环境。
    pause
    exit /b 1
)

if not exist "tools\cloudflared.exe" (
    echo [错误] 未找到 tools\cloudflared.exe，请检查文件是否完整。
    pause
    exit /b 1
)

echo [1/2] 正在后台启动本地安全演示服务（127.0.0.1:8000）...
start "CodeTrail-PublicDemo-Server" /min cmd /c "set CODETRAIL_PUBLIC_DEMO=1 && !PY_CMD! -m uvicorn app.main:app --host 127.0.0.1 --port 8000"
timeout /t 2 /nobreak >nul

echo [2/2] 正在创建公网 HTTPS 链接（复制下方 https://*.trycloudflare.com 链接发送即可）...
echo 提示：关闭此窗口即停止公网访问。
tools\cloudflared.exe tunnel --protocol http2 --no-autoupdate --url http://127.0.0.1:8000
endlocal
