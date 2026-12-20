@echo off
rem NexusCore CLI. The installer puts this bin directory on your user PATH,
rem so plain `nexuscore` in a new terminal is the CLI. The desktop stays
rem NexusCore.exe in the install root: adding that root to PATH instead
rem would let PATHEXT pick the .exe over this file every time.
setlocal
if not defined NEXUSCORE_DATA_DIR set "NEXUSCORE_DATA_DIR=%USERPROFILE%\.nexuscore"
"%~dp0..\resources\node\node.exe" "%~dp0..\resources\app\runtime\dist\cli\main.js" %*
exit /b %ERRORLEVEL%
