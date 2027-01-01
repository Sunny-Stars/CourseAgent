@echo off
setlocal
pushd "%~dp0"
node -e "if(Number(process.versions.node.split('.')[0])<24)process.exit(1)" 2>nul
if errorlevel 1 (
  echo Install Node.js 24 LTS or newer and open this file again.
  pause
  exit /b 1
)
node --use-env-proxy "%~dp0lab\m5\web\host.ts"
if errorlevel 1 pause
popd
