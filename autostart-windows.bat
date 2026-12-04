@echo off
REM Start Stream automatically when you log in to Windows (minimised, no browser window).
REM Run this again to turn it off.
cd /d "%~dp0"
set "LNK=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\Stream.lnk"
if exist "%LNK%" (
  del "%LNK%"
  echo Stream will no longer start with Windows.
  pause
  exit /b 0
)
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:LNK); $s.TargetPath = '%~dp0start-windows.bat'; $s.Arguments = '--background'; $s.WorkingDirectory = '%~dp0'; $s.WindowStyle = 7; $s.Description = 'Stream'; $s.Save()"
if exist "%LNK%" (
  echo Done. Stream will start by itself, minimised, when you log in.
  echo Run this file again to turn that off.
) else (
  echo Sorry, that didn't work.
)
pause
