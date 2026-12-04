#!/bin/sh
# Start Stream. First run installs what it needs. On a Mac you can double-click start-mac.command.
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "Node.js isn't installed. Get the LTS version from https://nodejs.org"; exit 1; }
command -v ffmpeg >/dev/null || echo "Note: ffmpeg isn't installed, so MKV/x265 videos won't play and subtitles won't work (Mac: brew install ffmpeg, Linux: sudo apt install ffmpeg)"
[ -d node_modules ] || { echo "Installing, this takes a few minutes the first time..."; npm install || exit 1; }
( sleep 2; (open http://127.0.0.1:8090 || xdg-open http://127.0.0.1:8090) >/dev/null 2>&1 ) &
exec npm start
