@echo off
chcp 65001 >nul
setlocal EnableDelayedExpansion

cd /d "%~dp0"

echo ==================================================
echo   码迹 CodeTrail · 本地编程能力成长画像工具
echo ==================================================

where gcc >nul 2>nul
if errorlevel 1 (
    echo [警告] 当前环境未检测到 gcc 编译器，在线编译评测将不可用。
    echo [提示] 系统仍可正常启动，请使用「手动补录」或「导入 JSON」功能。
) else (
    echo [检测] gcc 编译器就绪。
)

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
    echo [错误] 未找到已安装 fastapi 与 uvicorn 的 Python 3.11+ 环境。
    echo 请先执行: pip install -r requirements.txt
    pause
    exit /b 1
)

echo [启动] 正在启动本地服务 http://127.0.0.1:8000 ...
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://127.0.0.1:8000"
!PY_CMD! -m uvicorn app.main:app --host 127.0.0.1 --port 8000
endlocal
