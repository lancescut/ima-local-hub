@echo off
rem Compatibility entry point: reuse the existing app window and service.
wscript.exe "%~dp0launch.vbs" %*
