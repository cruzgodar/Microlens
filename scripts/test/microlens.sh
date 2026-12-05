#!/bin/bash
# Runs a dev Microlens with the test hook (app/test-hook.ts) and drives it, without any macOS permissions:
#
#   scripts/test/microlens.sh start [Microlens args]   start in the background (window not focused); --no-xr for no headset
#   scripts/test/microlens.sh run '<js>' ['<js>' …]   evaluate in the main process with t = the test API, in order
#   scripts/test/microlens.sh stop                    quit it
#
# Examples:
#   run 't.key("cmd+l")' 't.type("cruz")' 't.key("Enter")' 't.state()'
#   run 't.click("#back")' 't.swipe("back")' 't.menu("View", "Reload")'
#   run 't.snapshot({ crop: { x: 0, y: 0, width: 1280, height: 120 } })'   writes out/test/snapshot.png
#   run 't.shellEval("document.activeElement.id")' 't.pageEval("location.href")' 't.log(20)'
#
# Only instances started here are touched (they're the ones with the inspector on port 9229). The main process's
# inspector is on 127.0.0.1:9229 and the shell and page's DevTools protocol on 127.0.0.1:9333.
set -euo pipefail
cd "$(dirname "$0")/../.."
mkdir -p out/test
pattern="MacOS/Electron --inspect=127.0.0.1:9229"

if command -v fnm > /dev/null
then
	eval "$(fnm env)"
fi

case "${1:-}" in
	start)
		shift
		if pgrep -f "$pattern" > /dev/null
		then
			echo "a test instance is already running (scripts/test/microlens.sh stop)"
			exit 1
		fi

		fnm use > /dev/null 2>&1 || true
		MICROLENS_TEST=1 MICROLENS_INACTIVE=1 nohup npx electron --inspect=127.0.0.1:9229 . --remote-debugging-port=9333 "$@" > out/test/console.txt 2>&1 &
		fnm use 22 > /dev/null 2>&1 || true
		for _ in $(seq 1 60)
		do
			if node scripts/test/microlens-test.mjs --quiet 't.state().url' > /dev/null 2>&1
			then
				node scripts/test/microlens-test.mjs 't.state()'
				exit 0
			fi

			sleep 0.5
		done

		echo "the test instance didn't come up; see out/test/console.txt"
		exit 1
		;;
	run)
		shift
		fnm use 22 > /dev/null 2>&1 || true
		exec node scripts/test/microlens-test.mjs "$@"
		;;
	stop)
		pkill -TERM -f "$pattern" || echo "no test instance running"
		for _ in $(seq 1 20)
		do
			pgrep -f "$pattern" > /dev/null || exit 0
			sleep 0.5
		done

		echo "still running after 10 s"
		exit 1
		;;
	*)
		sed -n '2,17p' "$0"
		exit 1
		;;
esac
