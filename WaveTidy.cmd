@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
node "%~dp0src\wavetidy.cjs" --auto --manual-fallback %*
set "wavetidy_exit=%errorlevel%"
echo.
pause
exit /b %wavetidy_exit%
