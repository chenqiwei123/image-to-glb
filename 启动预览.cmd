@echo off
setlocal
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Python not found in PATH. Install Python 3, or serve this folder with any static server.
  pause
  exit /b 1
)

echo.
echo   Image to GLB  -  http://127.0.0.1:8123/
echo   Press Ctrl+C to stop.
echo.

python serve.py --port 8123 --open

endlocal