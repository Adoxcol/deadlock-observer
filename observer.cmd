@echo off
rem Smart Observer: double-click to check everything and start the standalone spectator.
rem See docs/OBSERVER.md section 7. Extra arguments go to "observer start" (e.g. --settings other.json).
cd /d "%~dp0"
title Smart Observer
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing dependencies. This happens once and takes a few minutes...
  call npm install
  if errorlevel 1 (
    echo npm install failed. The message is above.
    pause
    exit /b 1
  )
)
call npm run observer -- start %*
echo.
pause
