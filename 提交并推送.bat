@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================
echo   Image-to-GLB  ^|  Commit and Push
echo ============================================
echo.

git add -A
if errorlevel 1 (
  echo [ERROR] git add failed.
  pause
  exit /b 1
)

set "MSG=%~1"
if "%MSG%"=="" set /p "MSG=Commit message (Enter = auto timestamp): "
if "%MSG%"=="" set "MSG=update effects %date% %time%"

git commit -m "%MSG%"
if errorlevel 1 (
  echo.
  echo [INFO] Nothing to commit, or commit failed.
  pause
  exit /b 0
)

echo.
echo Pushing to GitHub ...
git push
if not errorlevel 1 goto push_ok

echo.
echo [INFO] Push via configured proxy failed. Retrying direct HTTPS ...
set "NO_PROXY=*"
set "no_proxy=*"
git -c http.proxy= -c https.proxy= push
if not errorlevel 1 goto push_ok

echo.
echo [INFO] Direct HTTPS failed. Retrying via SSH (bypass global rewrite/proxy) ...
set "EMPTY_GITCFG=%TEMP%\image-to-glb-empty-gitconfig"
type nul > "%EMPTY_GITCFG%"
set "GIT_CONFIG_GLOBAL=%EMPTY_GITCFG%"
set "GIT_CONFIG_NOSYSTEM=1"
set "GIT_SSH_COMMAND=ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes"
git push git@github.com:chenqiwei123/image-to-glb.git main
if not errorlevel 1 goto push_ok

echo.
echo [ERROR] git push failed via proxy, direct HTTPS and SSH.
echo Try one of:
echo   1) Start the proxy software for the configured 127.0.0.1 port, then rerun.
echo   2) Clear a dead proxy:
echo        git config --global --unset http.proxy
echo        git config --global --unset https.proxy
echo   3) Use SSH: add your id_rsa.pub to GitHub -^> Settings -^> SSH and GPG keys.
pause
exit /b 1

:push_ok
echo.
echo [OK] Pushed. GitHub Pages rebuilds in about 1 minute.
echo      https://chenqiwei123.github.io/image-to-glb/
pause
endlocal
