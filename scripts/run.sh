#!/bin/bash
# Runs Microlens from the source tree. Extra arguments go to Microlens, e.g.
# scripts/run.sh --url=localhost:5500/applets/mandelbulb
#
# Microlens itself starts WiVRn if needed and, with the Quest on USB, sets up adb reverse and starts the headset's WiVRn
# client (app/headset.ts). Start it before putting the headset on (the WiVRn dashboard can crash if the headset
# reconnects first). scripts/package.sh builds the same thing as Microlens.app.
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -f native/build/Release/microlens_xr.node || ! -f dist/main.js || ! -f dist/shell-ui.js ]]
then
	echo "Microlens isn't built yet: run npm run build"
	exit 1
fi

if command -v fnm > /dev/null
then
	eval "$(fnm env)"
	fnm use > /dev/null 2>&1 || true
fi

exec npx electron . "$@"
