@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://github.com/ryuto-alt/jakochat/releases/latest/download/install.ps1 | iex"
pause
