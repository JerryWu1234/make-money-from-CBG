@echo off
setlocal
cd /d "%~dp0" || exit /b 1
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy RemoteSigned -File "%~dp0scripts\setup-windows.ps1" -ImportEmail
set "result=%errorlevel%"
pause
exit /b %result%
