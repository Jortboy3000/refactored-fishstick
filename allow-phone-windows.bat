@echo off
REM Lets your phone reach Stream: allows Node.js through the Windows firewall on home (Private) networks,
REM and on Wi-Fi that Windows wrongly marked Public. Needs one "Yes" on the admin prompt. Run once.
cd /d "%~dp0"
net session >nul 2>nul || (powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs" & exit /b)
for /f "delims=" %%n in ('where node') do (set "NODE=%%n" & goto found)
echo Node.js not found. & pause & exit /b 1
:found
netsh advfirewall firewall delete rule name="Stream (phone access)" >nul 2>nul
netsh advfirewall firewall add rule name="Stream (phone access)" dir=in action=allow program="%NODE%" profile=private,public enable=yes
echo.
echo Done. Your phone can now reach Stream on your Wi-Fi.
timeout /t 4 >nul
