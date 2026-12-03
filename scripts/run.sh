#!/bin/bash
# Daily launcher: checks the WiVRn runtime, connects the Quest over USB (adb reverse and the WiVRn client), then
# starts Tidepool. Extra arguments go to Tidepool, e.g. scripts/run.sh --url=localhost:5500/applets/mandelbulb
#
# The dev server needs no adb reverse: pages load in Electron on the Mac, and only WiVRn's stream crosses the cable.
# Start this before putting the headset on (the WiVRn dashboard can crash if the headset reconnects first).
set -euo pipefail
cd "$(dirname "$0")/.."

manifest=/Applications/WiVRn.app/Contents/Resources/openxr/1/openxr_wivrn.json
if [[ ! -f $manifest ]]
then
	echo "WiVRn runtime manifest not found at $manifest. Is WiVRn.app installed?"
	exit 1
fi

if ! pgrep -xq wivrn-server
then
	echo "Starting WiVRn..."
	open -a WiVRn
	for _ in {1..30}
	do
		pgrep -xq wivrn-server && break
		sleep 0.5
	done

	if ! pgrep -xq wivrn-server
	then
		echo "wivrn-server didn't start. Open WiVRn.app, then try again."
		exit 1
	fi
fi

echo "WiVRn server running"

if ! command -v adb > /dev/null
then
	echo "adb not found (brew install android-platform-tools)."
	exit 1
fi

state=$(adb get-state 2> /dev/null || true)
if [[ $state != device ]]
then
	echo "Quest not connected over USB (adb state: ${state:-none}). Plug it in and allow USB debugging."
	exit 1
fi

adb reverse tcp:9757 tcp:9757 > /dev/null
echo "adb reverse tcp:9757 (WiVRn) ok"
adb shell am start -a android.intent.action.VIEW -d "wivrn+tcp://localhost" org.meumeu.wivrn.github > /dev/null
echo "WiVRn client started on the headset"

if [[ ! -f native/build/Release/tidepool_xr.node || ! -f dist/main.js || ! -f dist/shell-ui.js ]]
then
	echo "Tidepool isn't built yet: run npm run build"
	exit 1
fi

if command -v fnm > /dev/null
then
	eval "$(fnm env)"
	fnm use > /dev/null 2>&1 || true
fi

exec npx electron . "$@"
