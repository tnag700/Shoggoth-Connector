@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
set "RUNTIME=node.exe"
if exist "runtime\node.exe" set "RUNTIME=%~dp0runtime\node.exe"
"%RUNTIME%" connector.mjs control
if errorlevel 1 pause
