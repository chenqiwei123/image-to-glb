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
if errorlevel 1 (
  echo.
  echo [ERROR] git pull failed.
  echo If you have local changes, run "提交并推送.bat" first, or stash them.
  pause
  exit /b 1
)

echo.
echo [2/2] Starting local server on http://127.0.0.1:8123/ ...
echo Press Ctrl+C to stop.
echo.
python serve.py --port 8123 --open

endlocal
