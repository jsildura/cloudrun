@echo off
setlocal
title gamdl Web Server
cd /d "%~dp0"

if exist "%~dp0bin" set "PATH=%~dp0bin;%PATH%"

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

echo Starting gamdl web server...
echo.
echo Access from this PC:   http://localhost:8000
echo Access from mobile:    http://%COMPUTERNAME%:8000
echo.
echo Press Ctrl+C to stop the server.
echo.

"%VENV_PYTHON%" "%~dp0run_server.py" --host 0.0.0.0 --port 8000 %*
pause
