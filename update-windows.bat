@echo off
REM Double-click to get the latest version from GitHub. Close the app window first.
cd /d "%~dp0"
where git >nul 2>nul || (echo Git isn't installed. Install it with:  winget install Git.Git & pause & exit /b 1)
git pull --ff-only || (echo. & echo Couldn't update. If you changed files yourself, ask Claude for help. & pause & exit /b 1)
call npm install
echo.
echo Updated. Start the app again with start-windows.bat
pause
