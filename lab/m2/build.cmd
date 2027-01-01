@echo off
setlocal
cd /d "%~dp0..\..\codex-dev\codex-rs" || exit /b 1
set "PATH=%USERPROFILE%\.cargo\bin;%~dp0tools\cmake\data\bin;%~dp0bin;%PATH%"
if not exist R:\ subst R: "%USERPROFILE%\.cargo"
set "M2_CACHE="
for /f "delims=" %%D in ('subst') do if /i "%%D"=="R:\: => %USERPROFILE%\.cargo" set "M2_CACHE=1"
if not defined M2_CACHE (
  echo R: is unavailable. Check the drive mapping before running this script.
  exit /b 1
)
set "CARGO_HOME=R:\"
set "CARGO_NET_GIT_FETCH_WITH_CLI=true"
set "CARGO_BUILD_JOBS=5"
set "CARGO_INCREMENTAL=0"
set "CARGO_PROFILE_DEV_DEBUG=0"
set "CARGO_PROFILE_RELEASE_DEBUG=0"
set "CARGO_PROFILE_RELEASE_LTO=off"
set "CARGO_PROFILE_RELEASE_CODEGEN_UNITS=32"
set "CARGO_PROFILE_RELEASE_OPT_LEVEL=2"
if /i "%~2"=="proxy" (
  set "HTTPS_PROXY=http://127.0.0.1:17890"
  set "CARGO_HTTP_PROXY=http://127.0.0.1:17890"
)
set "FLAGS="
if /i "%~1"=="release" set "FLAGS=--release"
if /i "%~1"=="package" set "FLAGS=--release -p codex-windows-sandbox --bin codex-windows-sandbox-setup --bin codex-command-runner -p codex-windows-sandbox-service --bin codex-windows-sandbox-service"
if /i "%~1"=="debug" goto build
if /i "%~1"=="release" goto build
if /i "%~1"=="package" goto build
echo Usage: build.cmd debug^|release^|package [proxy]
exit /b 2
:build
cargo build --locked -p codex-cli --bin codex %FLAGS%
exit /b %errorlevel%
