@echo off
setlocal
cd /d "%~dp0"
set "LECTOR_INSTALAR_DEPS="
set "LECTOR_NPM_CLI="
set "NODE_VERSION=v24.23.0"
set "PLATAFORMA="
set "ARQUITECTURA=%PROCESSOR_ARCHITECTURE%"
if defined PROCESSOR_ARCHITEW6432 set "ARQUITECTURA=%PROCESSOR_ARCHITEW6432%"
if /i "%ARQUITECTURA%"=="AMD64" set "PLATAFORMA=win-x64"
if /i "%ARQUITECTURA%"=="ARM64" set "PLATAFORMA=win-arm64"
set "DISTRIBUCION=node-%NODE_VERSION%-%PLATAFORMA%"
set "NODE_LOCAL=.runtime\%DISTRIBUCION%"
if exist "%NODE_LOCAL%\node.exe" if exist "%NODE_LOCAL%\node_modules\npm\bin\npm-cli.js" goto usar_local

where node.exe >nul 2>nul
if errorlevel 1 goto preparar
where npm.cmd >nul 2>nul
if errorlevel 1 goto preparar
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 goto preparar
node iniciar.mjs
goto terminar

:preparar
if not defined PLATAFORMA (
  echo Este equipo necesita una instalacion de Node.js 22 o posterior compatible con su procesador.
  goto fallo
)
choice /c SN /n /m "Descargar Node.js y las dependencias de la aplicacion [S/N]? "
if errorlevel 2 goto cancelada
if not errorlevel 1 goto cancelada
if not exist ".runtime" (
  mkdir ".runtime"
  if errorlevel 1 goto fallo
)
set "LECTOR_ARCHIVO=.runtime\%DISTRIBUCION%.zip"
set "LECTOR_SUMAS=.runtime\%NODE_VERSION%-SHASUMS256.txt"
curl.exe --fail --silent --show-error --location --proto "=https" "https://nodejs.org/dist/%NODE_VERSION%/%DISTRIBUCION%.zip" -o "%LECTOR_ARCHIVO%"
if errorlevel 1 goto fallo
curl.exe --fail --silent --show-error --location --proto "=https" "https://nodejs.org/dist/%NODE_VERSION%/SHASUMS256.txt" -o "%LECTOR_SUMAS%"
if errorlevel 1 goto fallo
powershell.exe -NoProfile -Command "$name = [IO.Path]::GetFileName($env:LECTOR_ARCHIVO); $expected = ((Get-Content -LiteralPath $env:LECTOR_SUMAS) | Where-Object { ($_ -split '\s+', 2)[1] -ceq $name } | ForEach-Object { ($_ -split '\s+', 2)[0] }); if (-not $expected -or (Get-FileHash -LiteralPath $env:LECTOR_ARCHIVO -Algorithm SHA256).Hash -ine $expected) { exit 1 }"
if errorlevel 1 goto fallo
tar.exe -xf "%LECTOR_ARCHIVO%" -C ".runtime"
if errorlevel 1 goto fallo
if not exist "%NODE_LOCAL%\node.exe" goto fallo
if not exist "%NODE_LOCAL%\node_modules\npm\bin\npm-cli.js" goto fallo
set "LECTOR_INSTALAR_DEPS=1"

:usar_local
set "LECTOR_NPM_CLI=%CD%\%NODE_LOCAL%\node_modules\npm\bin\npm-cli.js"
"%NODE_LOCAL%\node.exe" iniciar.mjs
goto terminar

:cancelada
echo Instalacion cancelada.
goto fin

:terminar
if not errorlevel 1 goto fin
:fallo
echo No se pudo preparar la aplicacion. Comprueba tu conexion y vuelve a abrir el iniciador.
pause
exit /b 1
:fin
exit /b 0
