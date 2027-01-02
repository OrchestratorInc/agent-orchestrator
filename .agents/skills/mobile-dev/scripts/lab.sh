#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'U'
A throwaway Orchestrator daemon with its own data, for testing and recording.

  lab.sh start            build the daemon from this checkout, start it, add a demo project
  lab.sh connect ios|android AGENT_DEVICE
                          pair the installed app; AGENT_DEVICE is the command ao device open printed
  lab.sh pair             print the host, port and password, to type them on a phone
  lab.sh chat NAME TEXT   start a real demo chat with your signed-in Claude Code; for another agent,
                          set AO_MOBILE_LAB_AGENT to its name in ao spawn --help, such as codex
  lab.sh open AGENT_DEVICE NAME
                          tap the row for the chat called NAME on the Workers screen
  lab.sh ao ARGS...       run any ao command against the lab daemon
  lab.sh pause | resume   freeze the daemon to test offline and reconnecting states
  lab.sh stop             stop everything the lab started and delete its data
U
}

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
lab=${AO_MOBILE_LAB:-/tmp/ao-mobile-lab/$(basename "$root")-$(printf %s "$root" | shasum | cut -c1-8)}
marker="$lab/.ao-mobile-lab"

lab_env() {
	local port dir acp=${AO_ACP_RUNTIME_DIR:-}
	port=${lab_port:-$(run_value port)}
	for dir in "/Applications/Agent Orchestrator.app/Contents/Resources/acp-runtime" "$HOME/.ao/host/current/resources/acp-runtime"; do
		[ -n "$acp" ] || { [ -d "$dir" ] && acp=$dir; }
	done
	env -i HOME="$HOME" USER="${USER:-}" PATH="$PATH" SHELL="${SHELL:-/bin/sh}" LANG="${LANG:-en_US.UTF-8}" \
		TMPDIR="${TMPDIR:-/tmp}" AO_DATA_DIR="$lab/data" AO_RUN_FILE="$lab/running.json" AO_PORT="$port" \
		AO_TELEMETRY_REMOTE=off AO_HARNESS_UPDATE_CHECKS=off AO_ACP_RUNTIME_DIR="$acp" "$@"
}

run_value() { node -pe 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))[process.argv[2]]' "$lab/running.json" "$1"; }
running() {
	[ -f "$lab/running.json" ] || return 1
	case $(ps -ww -o command= -p "$(run_value pid)") in "$lab/ao daemon"*) ;; *) return 1 ;; esac
}
need_running() { running || { echo "The lab is not running. Run: lab.sh start" >&2; exit 1; }; }
free_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
api() { curl -fsS -m 20 -X "$1" "http://127.0.0.1:$(run_value port)/api/v1/$2"; }

lock() {
	mkdir -p "$(dirname "$1")"
	exec 9>"$1.lock"
	perl -e 'open(my $f, ">&=", 9) or die $!; flock($f, 6) or do { print STDERR "Waiting for another run to finish\n"; flock($f, 2) or die $! }'
}

start() {
	lock "$lab"
	if running; then echo "Already running: $lab"; demo_project; pair; return; fi
	if [ -e "$lab" ] && [ ! -f "$marker" ]; then echo "$lab exists and is not a lab folder" >&2; exit 1; fi
	mkdir -p "$lab/data"
	touch "$marker"
	(cd "$root/backend" && go build -o "$lab/ao" ./cmd/ao)
	lab_port=$(free_port) lab_env nohup "$lab/ao" daemon >"$lab/daemon.log" 2>&1 </dev/null 9>&- &
	for _ in $(seq 60); do running && api GET sessions >/dev/null 2>&1 && break; sleep 0.5; done
	api GET sessions >/dev/null || { tail -20 "$lab/daemon.log" >&2; exit 1; }
	demo_project
	pair
}

demo_project() {
	local projects
	projects=$(api GET projects) || { echo "The lab isn't answering. If you paused it, run: lab.sh resume" >&2; exit 1; }
	if ! grep -q '"Weather app"' <<<"$projects"; then
		rm -rf "$lab/weather-app" "$lab/weather-app.git"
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
	lab_env "$lab/ao" spawn --standalone --harness "${AO_MOBILE_LAB_AGENT:-claude-code}" --mode chat --name "$1" --prompt "$2"
}

lab_processes() {
	ps xww -o pid=,command= | lab="$lab" awk '{
		pid = $1; sub(/^ *[0-9]+ +/, "")
		if (index($0, ENVIRON["lab"] "/ao ") == 1 || index($0, "AO_DATA_DIR=" ENVIRON["lab"] "/") || index($0, ENVIRON["lab"] "/data/")) print pid
	}'
}

stop() {
	lock "$lab"
	[ -f "$marker" ] || { echo "No lab at $lab"; return; }
	local pid
	if running; then
		pid=$(run_value pid)
		kill -CONT "$pid"
		kill "$pid"
		sleep 2
	fi
	for pid in $(lab_processes); do kill -9 "$pid" 2>/dev/null || true; done
	rm -rf "$lab"
	echo "Stopped and deleted $lab"
}

command=${1:-}
[ $# -gt 0 ] && shift
case $command in
	start | pair | stop) "$command" ;;
	chat | connect | open) "$command" "$@" ;;
	ao) need_running; lab_env "$lab/ao" "$@" ;;
	pause) need_running; kill -STOP "$(run_value pid)"; echo "Paused. Resume before stopping." ;;
	resume) need_running; kill -CONT "$(run_value pid)"; echo "Resumed" ;;
	*) usage; [ "$command" = help ] || exit 2 ;;
esac
