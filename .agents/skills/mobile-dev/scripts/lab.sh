#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'U'
A throwaway Orchestrator daemon with its own data, for testing and recording.

  lab.sh start            build the daemon from this checkout, start it, add a demo project
  lab.sh connect ios|android AGENT_DEVICE
                          pair the installed app; AGENT_DEVICE is the command ao device open printed
  lab.sh pair             print the host, port and password, to type them on a phone
  lab.sh chat NAME TEXT   start a real demo chat (uses your signed-in Claude Code)
  lab.sh open AGENT_DEVICE NAME
                          tap the row for the chat called NAME on the Workers screen
  lab.sh ao ARGS...       run any ao command against the lab daemon
  lab.sh pause | resume   freeze the daemon to test offline and reconnecting states
  lab.sh stop             stop everything the lab started and delete its data
U
}

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
lab=${AO_MOBILE_LAB:-/tmp/ao-mobile-lab/$(basename "$root")}
marker="$lab/.ao-mobile-lab"

lab_env() {
	local port acp=${AO_ACP_RUNTIME_DIR:-}
	port=$(cat "$lab/port")
	[ -n "$acp" ] || acp="/Applications/Agent Orchestrator.app/Contents/Resources/acp-runtime"
	env -i HOME="$HOME" USER="${USER:-}" PATH="$PATH" SHELL="${SHELL:-/bin/sh}" LANG="${LANG:-en_US.UTF-8}" \
		TMPDIR="${TMPDIR:-/tmp}" AO_DATA_DIR="$lab/data" AO_RUN_FILE="$lab/running.json" AO_PORT="$port" \
		AO_TELEMETRY_REMOTE=off AO_HARNESS_UPDATE_CHECKS=off AO_ACP_RUNTIME_DIR="$acp" "$@"
}

running() { [ -f "$lab/pid" ] && kill -0 "$(cat "$lab/pid")" 2>/dev/null; }
need_running() { running || { echo "The lab is not running. Run: lab.sh start" >&2; exit 1; }; }
free_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
api() { curl -fsS -m 20 -X "$1" "http://127.0.0.1:$(cat "$lab/port")/api/v1/$2"; }

start() {
	if running; then echo "Already running: $lab"; pair; return; fi
	if [ -e "$lab" ] && [ ! -f "$marker" ]; then echo "$lab exists and is not a lab folder" >&2; exit 1; fi
	mkdir -p "$lab/data"
	touch "$marker"
	(cd "$root/backend" && go build -o "$lab/ao" ./cmd/ao)
	free_port >"$lab/port"
	lab_env nohup "$lab/ao" daemon >"$lab/daemon.log" 2>&1 </dev/null &
	echo $! >"$lab/pid"
	for _ in $(seq 60); do api GET sessions >/dev/null 2>&1 && break; sleep 0.5; done
	api GET sessions >/dev/null || { tail -20 "$lab/daemon.log" >&2; exit 1; }
	if [ ! -d "$lab/weather-app" ]; then
		git init -q --bare -b main "$lab/weather-app.git"
		git init -q -b main "$lab/weather-app"
		printf '# Weather app\n\nA demo project.\n' >"$lab/weather-app/README.md"
		git -C "$lab/weather-app" add README.md
		git -C "$lab/weather-app" -c user.name=Demo -c user.email=demo@example.com commit -qm "Start the weather app"
		git -C "$lab/weather-app" remote add origin "$lab/weather-app.git"
		git -C "$lab/weather-app" push -q origin main
		git -C "$lab/weather-app" remote set-head origin main
		lab_env "$lab/ao" project add --path "$lab/weather-app" --name "Weather app"
	fi
	api POST mobile/enable-lan-only >/dev/null
	pair
}

pair() {
	need_running
	api GET mobile/status | node -e '
		const s = JSON.parse(require("fs").readFileSync(0, "utf8"));
		const lan = Object.values(require("os").networkInterfaces()).flat().find((a) => a.family === "IPv4" && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.address));
		console.log(`iOS simulator     127.0.0.1\nAndroid emulator  10.0.2.2\nPhone, same Wi-Fi ${lan ? lan.address : "no network"}\nPort              ${s.port}\nPassword          ${s.password}`);'
}

connect() {
	need_running
	[ $# -eq 2 ] || { usage >&2; exit 2; }
	local app host status port password screen
	case $1 in
		ios) app=${AO_MOBILE_APP:-aoagents.ao} host=127.0.0.1 ;;
		android) app=${AO_MOBILE_APP:-aoagents.dev.test} host=10.0.2.2 ;;
		*) usage >&2; exit 2 ;;
	esac
	status=$(api GET mobile/status)
	port=$(node -pe 'JSON.parse(process.argv[1]).port' "$status")
	password=$(node -pe 'JSON.parse(process.argv[1]).password' "$status")
	"$2" open "$app" --launch-url aomobile://connect >/dev/null
	"$2" wait 'id="manual-connect-name"' 20000 >/dev/null
	"$2" fill 'id="manual-connect-name"' "Studio Mac" >/dev/null
	"$2" fill 'id="manual-connect-host"' "$host" >/dev/null
	"$2" fill 'id="manual-connect-port"' "$port" >/dev/null
	"$2" fill 'id="manual-connect-password"' "$password" >/dev/null 2>&1 || { echo "Could not fill the password" >&2; exit 1; }
	"$2" click 'role=button label="Connect"' >/dev/null
	for _ in $(seq 10); do
		sleep 1
		screen=$("$2" snapshot -i 2>/dev/null || true)
		case $screen in
			*'"Not Now"'*) "$2" click 'role=button label="Not Now"' >/dev/null ;;
			'' | *'Show password'*) ;;
			*) break ;;
		esac
	done
	"$2" open "$app" --relaunch --launch-url aomobile:/// >/dev/null
	for _ in $(seq 10); do
		sleep 1
		if "$2" snapshot -i 2>/dev/null | grep -q 'Weather app'; then echo "Paired: the app shows the lab's demo project"; return; fi
	done
	echo "The app doesn't show the lab's demo project. Take a screenshot to see why." >&2
	exit 1
}

open() {
	[ $# -eq 2 ] || { usage >&2; exit 2; }
	local ref
	ref=$("$1" snapshot -i | grep '\[button\]' | grep -F "\"$2. " | head -1 | cut -d' ' -f1 || true)
	[ -n "$ref" ] || { echo "No chat called \"$2\" on screen" >&2; exit 1; }
	"$1" click "$ref" >/dev/null
	echo "Opened $2"
}

chat() {
	need_running
	[ $# -eq 2 ] || { usage >&2; exit 2; }
	lab_env "$lab/ao" spawn --standalone --harness claude-code --mode chat --name "$1" --prompt "$2"
}

stop() {
	[ -f "$marker" ] || { echo "No lab at $lab"; return; }
	local pids
	if running; then kill -CONT "$(cat "$lab/pid")"; kill "$(cat "$lab/pid")"; sleep 2; fi
	pids=$(pgrep -f "^$lab/ao |AO_DATA_DIR=$lab/|$lab/data/" || true)
	for pid in $pids; do kill -9 "$pid" 2>/dev/null || true; done
	rm -rf "$lab"
	echo "Stopped and deleted $lab"
}

command=${1:-}
[ $# -gt 0 ] && shift
case $command in
	start | pair | stop) "$command" ;;
	chat | connect | open) "$command" "$@" ;;
	ao) need_running; lab_env "$lab/ao" "$@" ;;
	pause) need_running; kill -STOP "$(cat "$lab/pid")"; echo "Paused. Resume before stopping." ;;
	resume) need_running; kill -CONT "$(cat "$lab/pid")"; echo "Resumed" ;;
	*) usage; [ "$command" = help ] || exit 2 ;;
esac
