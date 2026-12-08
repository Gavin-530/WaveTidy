@echo off
setlocal
chcp 65001 >nul
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js is required. Install Node.js and make sure node.exe is on PATH.
  pause
  exit /b 1
)
node "%~dp0audio-repair.cjs" --direct %*
set "repair_exit=%errorlevel%"
echo.
pause
exit /b %repair_exit%
