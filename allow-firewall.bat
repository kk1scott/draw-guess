@echo off
setlocal
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Requesting administrator privileges ...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
echo Adding firewall rule for TCP port 3000 ...
netsh advfirewall firewall delete rule name="DrawGuess LAN 3000" >nul 2>&1
netsh advfirewall firewall delete rule name="DrawGuess LAN 3000 v2" >nul 2>&1
netsh advfirewall firewall add rule name="DrawGuess LAN 3000 v2" dir=in action=allow protocol=TCP localport=3000 profile=any remoteip=localsubnet,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16
echo.
echo Done. If the rule was added, run start.bat again.
echo.
pause