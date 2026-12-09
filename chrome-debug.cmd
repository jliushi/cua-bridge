@echo off
setlocal
set CHROME=C:\Program Files\Google\Chrome\Application\chrome.exe
set UD=%LOCALAPPDATA%\Google\Chrome\User Data

echo Closing Chrome and reopening it on your real profile with the debug port...
echo (tabs restore via --restore-last-session)
taskkill /IM chrome.exe /F >nul 2>&1
timeout /t 3 /nobreak >nul
start "" "%CHROME%" --remote-debugging-port=9222 --user-data-dir="%UD%" --restore-last-session --no-first-run --no-default-browser-check
timeout /t 5 /nobreak >nul

powershell -NoProfile -Command "try { (Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 http://127.0.0.1:9222/json/version).Content } catch { 'FAILED: port 9222 not listening' }"
echo.
pause
