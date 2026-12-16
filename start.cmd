@echo off
setlocal
cd /d "%~dp0"
echo Invaria - keep this window open. Press Ctrl+C to stop the local server.
node server.mjs --open
if errorlevel 1 pause
endlocal
