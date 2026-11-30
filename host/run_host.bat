@echo off
rem Launched by Chrome (native messaging). Do not print anything to stdout here.
"%~dp0.venv\Scripts\python.exe" -u "%~dp0yt_host.py" %*
