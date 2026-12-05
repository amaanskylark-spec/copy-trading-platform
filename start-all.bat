
@echo off
cd /d "%~dp0"
title Services Manager
color 0A

:MENU
cls
echo =====================================
echo          SERVICES MANAGER
echo =====================================
echo.
echo [1] Start All Services
echo [2] Stop All Services
echo [3] Restart All Services
echo [4] Exit
echo.
set "choice="
set /p choice="Enter your choice: "

if "%choice%"=="1" goto START
if "%choice%"=="2" goto STOP
if "%choice%"=="3" goto RESTART
if "%choice%"=="4" exit /b
goto MENU

:START
call :START_SERVICES
pause
goto MENU

:STOP
call :STOP_SERVICES
pause
goto MENU

:RESTART
call :STOP_SERVICES
timeout /t 3 /nobreak >nul
call :START_SERVICES
pause
goto MENU

:START_SERVICES
echo Starting all services...

start "API Server" cmd /k "pnpm dev:api"
start "Copy Engine" cmd /k "pnpm dev:worker"
start "Web UI" cmd /k "pnpm dev:web"
start "Market Data" cmd /k "pnpm --filter @ct/worker start:market"

echo All services launched.
exit /b

:STOP_SERVICES
echo Stopping all services...

taskkill /F /T /FI "WINDOWTITLE eq API Server*" >nul 2>&1
taskkill /F /T /FI "WINDOWTITLE eq Copy Engine*" >nul 2>&1
taskkill /F /T /FI "WINDOWTITLE eq Web UI*" >nul 2>&1
taskkill /F /T /FI "WINDOWTITLE eq Market Data*" >nul 2>&1

echo Stop commands executed.
exit /b
