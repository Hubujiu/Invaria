@echo off
setlocal
cd /d "%~dp0"
if not defined INVARIA_WORKBENCH_ROOT set "INVARIA_WORKBENCH_ROOT=%~dp0..\local-api-workbench"
if not exist "%INVARIA_WORKBENCH_ROOT%\src\database.mjs" (
  echo Local API Workbench was not found. Set INVARIA_WORKBENCH_ROOT to its folder.
  echo You can also run start.cmd for the built-in SQLite reader.
  pause
  exit /b 1
)
echo Invaria - Local API Workbench integration. Press Ctrl+C to stop the local server.
node server.mjs --open
if errorlevel 1 pause
endlocal
