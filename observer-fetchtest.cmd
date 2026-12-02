@echo off
rem Smart Observer: double-click while the spectator runs, to time the live broadcast's downloads from this PC
rem and see what keeps telemetry behind. See docs/OBSERVER.md, "Telemetry behind the picture".
rem Extra arguments go to "observer fetchtest" (e.g. --rounds 3).
cd /d "%~dp0"
title Smart Observer download test
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Run observer.cmd first: it installs what this needs.
  pause
  exit /b 1
)
call npm run observer -- fetchtest %*
echo.
pause
