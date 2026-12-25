@echo off
setlocal
cd /d "%~dp0"
set "NODE_EXE="
if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%ProgramFiles(x86)%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles(x86)%\nodejs\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE_EXE for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE (
  echo.
  echo [ERROR] Node.js was not found.
  echo Please install Node.js LTS from https://nodejs.org and run start.bat again.
  echo.
  pause
  exit /b 1
)

rem Check firewall rule (v2 allows all private LAN ranges), request elevation if missing
netsh advfirewall firewall show rule name="DrawGuess LAN 3000 v2" 2>nul | findstr /C:"DrawGuess LAN 3000 v2" >nul
if errorlevel 1 (
  echo.
  echo [INFO] Firewall rule is missing. Please click YES in the UAC prompt...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~dp0allow-firewall.bat' -Verb RunAs"
  timeout /t 5 /nobreak >nul
)

echo.
echo Starting Draw and Guess LAN Game...
echo Browser will open http://localhost:3000
echo Keep this window open. Close it to stop the server.
echo [TIP] If other computers cannot connect, run allow-firewall.bat as administrator.
echo.
"%NODE_EXE%" server.js
echo.
echo Server stopped.
pause