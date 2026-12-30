@echo off
REM WebADN - Arranca el dashboard minimizado (sin ventana de terminal delante).
REM El servidor queda en una ventana minimizada en la taskbar ("WebADN Server").
REM Para detenerlo: stop-dashboard.bat (detiene el proceso del puerto 4173).
cd /d "%~dp0"
title WebADN Dashboard (background)

where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js no esta instalado.
  echo Descargalo de https://nodejs.org  (version LTS, 20 o superior^)
  pause
  exit /b
)

if not exist "node_modules\playwright" (
  echo Primera ejecucion: instalando dependencias. Puede tardar varios minutos...
  call npm install
  if errorlevel 1 ( echo [ERROR] Fallo npm install & pause & exit /b )
  call npx playwright install chromium
  if errorlevel 1 ( echo [ERROR] Fallo la instalacion de Chromium & pause & exit /b )
)

start "WebADN Server" /min cmd /c node src/server.js

echo Esperando a que el servidor este listo...
set "TRIES=0"
:waitloop
node -e "require('net').connect(4173,'127.0.0.1').on('connect',function(){process.exit(0)}).on('error',function(){process.exit(1)})" 2>nul
if not errorlevel 1 goto ready
set /a TRIES+=1
if %TRIES% GEQ 60 goto timeout
timeout /t 1 /nobreak >nul
goto waitloop

:ready
start http://127.0.0.1:4173/
echo Dashboard abierto en el navegador. El servidor sigue minimizado en la taskbar.
echo Para detenerlo: stop-dashboard.bat
exit /b

:timeout
echo [ERROR] El servidor no respondio tras 60s. Revisa la ventana minimizada "WebADN Server".
pause
exit /b
