@echo off
REM Double-click to start Stream. First run installs what it needs.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js isn't installed. Get the LTS version from https://nodejs.org then run this again. & pause & exit /b 1)
where ffmpeg >nul 2>nul || echo Note: ffmpeg isn't installed, so subtitles won't work. Install it with:  winget install ffmpeg
if not exist node_modules (echo Installing, this takes a few minutes the first time... & call npm install || (pause & exit /b 1))
start "" http://127.0.0.1:8090
call npm start
pause
