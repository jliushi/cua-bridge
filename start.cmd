@echo off
rem MCP stdio entry point. Used when a client cannot spawn node directly.
setlocal
set NODE=C:\Program Files\nodejs\node.exe
if not exist "%NODE%" set NODE=node
"%NODE%" "%~dp0server.mjs" %*
