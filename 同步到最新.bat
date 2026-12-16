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
echo [INFO] Pull via configured proxy failed. Retrying direct HTTPS ...
set "NO_PROXY=*"
set "no_proxy=*"
git -c http.proxy= -c https.proxy= pull --ff-only
if not errorlevel 1 goto pull_ok

echo.
echo [INFO] Direct HTTPS failed. Retrying via SSH (bypass global rewrite/proxy) ...
set "EMPTY_GITCFG=%TEMP%\image-to-glb-empty-gitconfig"
type nul > "%EMPTY_GITCFG%"
set "GIT_CONFIG_GLOBAL=%EMPTY_GITCFG%"
set "GIT_CONFIG_NOSYSTEM=1"
set "GIT_SSH_COMMAND=ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes"
git pull --ff-only git@github.com:chenqiwei123/image-to-glb.git main
if not errorlevel 1 goto pull_ok

echo.
echo [ERROR] git pull failed via proxy, direct HTTPS and SSH.
echo If you have local changes, run "提交并推送.bat" first, or stash them.
echo Or start the proxy software / configure an SSH key, then rerun.
pause
exit /b 1

:pull_ok
echo.
echo [2/2] Starting local server on http://127.0.0.1:8123/ ...
echo Press Ctrl+C to stop.
echo.
python serve.py --port 8123 --open

endlocal
