@echo off
setlocal
title gamdl Tunnel
cd /d "%~dp0"

echo ============================================
echo   gamdl - Local Server + Cloudflare Tunnel
echo ============================================
echo.

:: Check if cloudflared is available (in project directory or PATH)
set "CLOUDFLARED_BIN=cloudflared"
if exist "%~dp0cloudflared.exe" (
    set "CLOUDFLARED_BIN=%~dp0cloudflared.exe"
) else (
    where cloudflared >nul 2>nul
    if errorlevel 1 (
        echo ERROR: cloudflared is not installed.
        echo Install it with: winget install Cloudflare.cloudflared
        echo or place cloudflared.exe directly in this folder: %~dp0
        pause
        exit /b 1
    )
)

if exist "%~dp0bin" set "PATH=%~dp0bin;%PATH%"

:: Ensure .venv exists and points to a valid Python installation with required packages
set "VENV_PYTHON=%~dp0.venv\Scripts\python.exe"
set "NEED_SETUP=0"

if not exist "%VENV_PYTHON%" (
    set "NEED_SETUP=1"
) else (
    "%VENV_PYTHON%" -c "import uvicorn, fastapi, gamdl" >nul 2>nul
    if errorlevel 1 set "NEED_SETUP=1"
)

if "%NEED_SETUP%"=="1" (
    echo Virtual environment is missing or outdated. Setting up .venv...
    set "SYS_PYTHON="
    for /f "usebackq delims=" %%P in (`python -c "import sys; print(sys.executable)" 2^>nul`) do set "SYS_PYTHON=%%P"
    if not defined SYS_PYTHON (
        for /f "usebackq delims=" %%P in (`py -3 -c "import sys; print(sys.executable)" 2^>nul`) do set "SYS_PYTHON=%%P"
    )
    if not defined SYS_PYTHON (
        echo ERROR: Python 3.10+ was not found on PATH.
        echo Please install Python from https://www.python.org/downloads/ and check "Add python.exe to PATH".
        pause
        exit /b 1
    )

    echo Using base Python: "%SYS_PYTHON%"
    "%SYS_PYTHON%" -m venv --clear "%~dp0.venv"
    if errorlevel 1 (
        echo ERROR: Failed to create virtual environment in "%~dp0.venv".
        pause
        exit /b 1
    )

    echo Installing dependencies...
    "%VENV_PYTHON%" -m pip install -e "%~dp0." socksio PySocks -r "%~dp0server\requirements.txt"
    if errorlevel 1 (
        echo ERROR: Failed to install Python dependencies.
        pause
        exit /b 1
    )
    echo.
)

:: Start the gamdl server in the background
echo Starting gamdl server on port 8080...
start "gamdl-server" "%VENV_PYTHON%" "%~dp0run_server.py" --host 0.0.0.0 --port 8080

:: Wait for server to accept connections (up to ~15 seconds)
"%VENV_PYTHON%" -c "import sys,time,urllib.request;exec('o=urllib.request.build_opener(urllib.request.ProxyHandler({}))\nfor _ in range(30):\n try:o.open(sys.argv[1],timeout=1);break\n except Exception:time.sleep(0.5)')" http://127.0.0.1:8080/api/health >nul 2>nul

:: Start Cloudflare Tunnel (quick tunnel, no account needed)
echo.
echo Starting Cloudflare Tunnel...
echo.
echo ============================================
echo   IMPORTANT: Look for the tunnel URL below!
echo   It will look like: https://xxxxx.trycloudflare.com
echo.
echo   Copy that URL and add it as API_URL in your
echo   Cloudflare Workers dashboard:
echo   Settings ^> Variables and Secrets ^> Add
echo ============================================
echo.

"%CLOUDFLARED_BIN%" tunnel --url http://127.0.0.1:8080

:: When tunnel is closed (Ctrl+C), also stop the server
echo.
echo Shutting down server...
taskkill /FI "WINDOWTITLE eq gamdl-server*" /T /F >nul 2>nul
echo Done.
pause
