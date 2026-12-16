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
if errorlevel 1 (
  echo.
  echo [ERROR] git push failed.
  echo On a new PC, sign in to GitHub once in the browser, or configure a PAT:
  echo   git config --global credential.helper manager
  pause
  exit /b 1
)

echo.
echo [OK] Pushed. GitHub Pages rebuilds in about 1 minute.
echo      https://chenqiwei123.github.io/image-to-glb/
pause
endlocal
