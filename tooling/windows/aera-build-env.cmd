@echo off
set "AERA_ROOT=%~dp0..\.."
for %%I in ("%AERA_ROOT%") do set "AERA_ROOT=%%~fI"
set "AERA_LOCAL=%AERA_ROOT%\.local"
if not defined AERA_DEVTOOLS set "AERA_DEVTOOLS=E:\DevTools"
set "RUSTUP_HOME=%AERA_DEVTOOLS%\Rust\rustup"
set "CARGO_HOME=%AERA_DEVTOOLS%\Rust\cargo"
set "CARGO_TARGET_DIR=%AERA_LOCAL%\aera-target"
set "AERA_MSVC_ROOT=%AERA_DEVTOOLS%\MSVC\VC\Tools\MSVC"
set "AERA_MSVC_VERSION="
for /f "delims=" %%V in ('dir /b /ad /o-n "%AERA_MSVC_ROOT%" 2^>nul') do (
  if not defined AERA_MSVC_VERSION set "AERA_MSVC_VERSION=%%V"
)
if not defined AERA_MSVC_VERSION (
  echo AERA MSVC toolchain not found under "%AERA_MSVC_ROOT%". 1>&2
  exit /b 1
)
set "AERA_MSVC=%AERA_MSVC_ROOT%\%AERA_MSVC_VERSION%"
set "AERA_WINSDK=C:\Program Files (x86)\Windows Kits\10"
set "AERA_WINSDK_VERSION=10.0.26100.0"
set "PATH=%AERA_MSVC%\bin\Hostx64\x64;%AERA_WINSDK%\bin\%AERA_WINSDK_VERSION%\x64;%CARGO_HOME%\bin;%PATH%"
set "INCLUDE=%AERA_MSVC%\include;%AERA_WINSDK%\Include\%AERA_WINSDK_VERSION%\ucrt;%AERA_WINSDK%\Include\%AERA_WINSDK_VERSION%\shared;%AERA_WINSDK%\Include\%AERA_WINSDK_VERSION%\um;%AERA_WINSDK%\Include\%AERA_WINSDK_VERSION%\winrt"
set "LIB=%AERA_MSVC%\lib\x64;%AERA_WINSDK%\Lib\%AERA_WINSDK_VERSION%\ucrt\x64;%AERA_WINSDK%\Lib\%AERA_WINSDK_VERSION%\um\x64"
