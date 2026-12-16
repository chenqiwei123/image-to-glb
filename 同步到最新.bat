@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================
echo   Image-to-GLB  ^|  Sync from GitHub
echo ============================================
echo.
echo [1/2] git pull --ff-only ...
git pull --ff-only
if not errorlevel 1 goto pull_ok

echo.
echo [INFO] Pull via configured proxy failed. Retrying with direct connection ...
set "NO_PROXY=*"
set "no_proxy=*"
git -c http.proxy= -c https.proxy= pull --ff-only
if not errorlevel 1 goto pull_ok

echo.
echo [ERROR] git pull failed via both proxy and direct connection.
echo If you have local changes, run "提交并推送.bat" first, or stash them.
pause
exit /b 1

:pull_ok
echo.
echo [2/2] Starting local server on http://127.0.0.1:8123/ ...
echo Press Ctrl+C to stop.
echo.
python serve.py --port 8123 --open

endlocal
