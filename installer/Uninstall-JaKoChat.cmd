@echo off
rem Copy the script to TEMP first, because it deletes its own folder.
chcp 65001 >nul
set "JK_TMP=%TEMP%\Uninstall-JaKoChat-run.ps1"
copy /y "%~dp0Uninstall-JaKoChat.ps1" "%JK_TMP%" >nul
(
    powershell -NoProfile -ExecutionPolicy Bypass -File "%JK_TMP%"
    del "%JK_TMP%" >nul 2>&1
    pause
    exit /b
)
