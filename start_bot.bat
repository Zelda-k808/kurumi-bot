@echo off
rem Change to the project root directory (where package.json is located)
cd /d "%~dp0"

rem Start Ollama in the background (if not already running)
echo Starting Ollama...
start "" /B "%LocalAppData%\Programs\Ollama\ollama.exe" serve >nul 2>&1
timeout /t 3 /nobreak >nul

rem Start Cloudflare Tunnel + Lavalink + bot together (auto-updates SPOTIFY_REDIRECT_URI in .env)
node scripts/start-spotify-tunnel.js
pause

