#!/bin/sh
# Get the latest version from GitHub. Stop the app first.
cd "$(dirname "$0")"
git pull --ff-only || { echo "Couldn't update. If you changed files yourself, ask Claude for help."; exit 1; }
npm install
echo "Updated. Start the app again with start-mac.command or ./start-mac-linux.sh"
