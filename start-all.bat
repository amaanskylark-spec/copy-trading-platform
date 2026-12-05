@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title Services Manager
color 0A
set "PROJECT_DIR=%~dp0"
set "PID_DIR=%~dp0.service-pids"
if not exist "%PID_DIR%" mkdir "%PID_DIR%"
:MENU
cls
echo =====================================
echo          SERVICES MANAGER
echo =====================================
echo [1] Start All Services
echo [2] Stop All Services
echo [3] Restart All Services
echo [4] Check Service Status
echo [5] Stop All and Exit
echo [6] Exit Manager Only
choice /c 123456 /n /m "Enter your choice: "
if errorlevel 6 exit /b
if errorlevel 5 goto EXIT_ALL
if errorlevel 4 goto STATUS
if errorlevel 3 goto RESTART
if errorlevel 2 goto STOP
goto START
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
if errorlevel 1 goto RESTART_FAILED
call :START_SERVICES
pause
goto MENU
:RESTART_FAILED
echo Restart cancelled: check remaining processes.
pause
goto MENU
:STATUS
for %%S in (api worker web market) do call :CHECK %%S
call :PORTS
pause
goto MENU
:START_SERVICES
call :LAUNCH api "API Server" "pnpm dev:api"
if errorlevel 1 exit /b 1
echo Waiting for API port 4000...
powershell -NoProfile -Command "for($i=0;$i -lt 30;$i++){ $c=New-Object Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',4000);exit 0}catch{}finally{$c.Dispose()};Start-Sleep 1 };exit 1"
if errorlevel 1 (
 echo API not ready. Check API window.
 exit /b 1
)
call :LAUNCH worker "Copy Engine" "pnpm dev:worker"
call :LAUNCH market "Market Data" "pnpm --filter @ct/worker start:market"
call :LAUNCH web "Web UI" "pnpm dev:web"
exit /b
:LAUNCH
set "SERVICE_KEY=%~1"
set "SERVICE_TITLE=%~2"
set "SERVICE_CMD=%~3"
powershell -NoProfile -Command "$ErrorActionPreference='Stop';$f=Join-Path $env:PID_DIR ($env:SERVICE_KEY+'.pid');if(Test-Path $f){$r=Get-Content $f | ConvertFrom-Json;$p=Get-Process -Id $r.Id -ErrorAction SilentlyContinue;if($p -and $p.StartTime.Ticks.ToString() -eq $r.Stamp){Write-Host 'Already running:' $env:SERVICE_TITLE;exit 0}};$arg='/k title '+$env:SERVICE_TITLE+' '+[char]38+' '+$env:SERVICE_CMD;$p=Start-Process cmd.exe -ArgumentList $arg -WorkingDirectory $env:PROJECT_DIR -PassThru;@{Id=$p.Id;Stamp=$p.StartTime.Ticks.ToString()} | ConvertTo-Json | Set-Content $f;Write-Host 'Started:' $env:SERVICE_TITLE $p.Id"
exit /b %errorlevel%
:STOP_SERVICES
set "FAILED=0"
for %%S in (web market worker api) do call :KILL %%S
 timeout /t 2 /nobreak >nul
call :PORTS
if not errorlevel 1 set "FAILED=1"
if "%FAILED%"=="1" exit /b 1
exit /b 0
:KILL
set "SERVICE_KEY=%~1"
powershell -NoProfile -Command "$f=Join-Path $env:PID_DIR ($env:SERVICE_KEY+'.pid');if(!(Test-Path $f)){Write-Host 'Not tracked:' $env:SERVICE_KEY;exit 0};$r=Get-Content $f | ConvertFrom-Json;$p=Get-Process -Id $r.Id -ErrorAction SilentlyContinue;if($p -and $p.StartTime.Ticks.ToString() -eq $r.Stamp){& taskkill.exe /F /T /PID $r.Id;if($LASTEXITCODE -ne 0){exit 1}};Remove-Item $f;Write-Host 'Stopped or already exited:' $env:SERVICE_KEY"
if errorlevel 1 set "FAILED=1"
exit /b
:CHECK
set "SERVICE_KEY=%~1"
powershell -NoProfile -Command "$f=Join-Path $env:PID_DIR ($env:SERVICE_KEY+'.pid');if(Test-Path $f){$r=Get-Content $f | ConvertFrom-Json;$p=Get-Process -Id $r.Id -ErrorAction SilentlyContinue;if($p -and $p.StartTime.Ticks.ToString() -eq $r.Stamp){Write-Host $env:SERVICE_KEY 'RUNNING (launcher)';exit}};Write-Host $env:SERVICE_KEY 'NOT TRACKED OR STOPPED'"
exit /b
:PORTS
echo Checking API and Web ports...
netstat -ano -p tcp | findstr /R /C:":4000 .*LISTENING" /C:":5173 .*LISTENING"
if errorlevel 1 (
 echo No listeners found on ports 4000 and 5173.
 exit /b 1
)
echo Active listeners shown above.
exit /b 0
:EXIT_ALL
call :STOP_SERVICES
if errorlevel 1 (
 echo Some processes or ports remain active.
 pause
 goto MENU
)
exit /b
