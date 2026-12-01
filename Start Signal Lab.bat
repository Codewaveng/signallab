@echo off
cd /d "%~dp0"
echo Starting Signal Lab... keep this window open.
start "" http://localhost:8791
node server.js
pause
