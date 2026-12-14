@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
if /i "%~x1"==".shoggoth" if exist "%~dp0ShoggothConnector.exe" (
  start "" "%~dp0ShoggothConnector.exe" "%~f1"
  exit /b 0
)
if "%~1"=="" if exist "%~dp0ShoggothConnector.exe" (
  start "" "%~dp0ShoggothConnector.exe"
  exit /b 0
)
if exist "worker\connector.mjs" cd /d "%~dp0worker"
set "RUNTIME=node.exe"
if exist "runtime\node.exe" set "RUNTIME=%CD%\runtime\node.exe"
"%RUNTIME%" connector.mjs %1
if not errorlevel 1 exit /b 0
pause
exit /b 1
