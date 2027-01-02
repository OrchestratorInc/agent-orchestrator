#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'U'
Record a device this session holds. DEVICE is the "Device id:" from ao device open.

  record.sh start ios|android DEVICE OUT.mp4
  record.sh stop OUT.mp4

Android stops by itself after 3 minutes. Record both platforms at once by running start twice.
A connected iPhone can't be recorded from here: ask its owner to use Screen Recording in Control Center.
U
}

state_of() { echo "/tmp/ao-mobile-record-$(printf %s "$1" | shasum | cut -c1-12)"; }
remote_of() { echo "/sdcard/$(basename "$1").mp4"; }
absolute() { case $1 in /*) echo "$1" ;; *) echo "$PWD/$1" ;; esac; }

start() {
	local platform=$1 device=$2 out state pid display=()
	out=$(absolute "$3")
	state=$(state_of "$out")
	[ ! -d "$state" ] || { echo "Already recording $out" >&2; exit 1; }
	mkdir -p "$(dirname "$out")" "$state"
	if [ "$platform" = ios ]; then
		if ! xcrun simctl list devices booted | grep -q "$device"; then
			rm -rf "$state"
			echo "$device is not a running simulator. For a connected iPhone, ask its owner to record the screen." >&2
			exit 1
		fi
		if command -v axe >/dev/null; then
			nohup axe record-video --udid "$device" --fps 30 --output "$state/raw.mp4" >"$state/log" 2>&1 </dev/null &
		else
			xcrun simctl io "$device" screenshot "$state/probe.png" >/dev/null 2>&1 || display=(--display=1)
			nohup xcrun simctl io "$device" recordVideo ${display[@]+"${display[@]}"} --codec=h264 --force "$state/raw.mp4" >"$state/log" 2>&1 </dev/null &
		fi
	else
		nohup adb -s "$device" shell screenrecord --bit-rate 12000000 "$(remote_of "$state")" >"$state/log" 2>&1 </dev/null &
	fi
	pid=$!
	printf '%s\n' "$platform" "$device" "$pid" >"$state/info"
	sleep 1.5
	kill -0 "$pid" 2>/dev/null || { cat "$state/log" >&2; rm -rf "$state"; exit 1; }
	echo "Recording $out"
}

stop() {
	local out state platform device pid seconds
	out=$(absolute "$1")
	state=$(state_of "$out")
	[ -f "$state/info" ] || { echo "Not recording $out" >&2; exit 1; }
	{ read -r platform; read -r device; read -r pid; } <"$state/info"
	if [ "$platform" = ios ]; then
		kill -INT "$pid" 2>/dev/null || true
	else
		adb -s "$device" shell pkill -INT -f "'^screenrecord .*$(remote_of "$state")'" || true
	fi
	for _ in $(seq 120); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
	if kill -0 "$pid" 2>/dev/null; then echo "The recorder is still running, so nothing was saved yet. Run stop again." >&2; exit 1; fi
	if [ "$platform" = android ]; then
		sleep 1
		adb -s "$device" pull "$(remote_of "$state")" "$state/raw.mp4" >/dev/null
	fi
	ffmpeg -v error -y -i "$state/raw.mp4" -vf "fps=30,scale=trunc(iw/2)*2:trunc(ih/2)*2" -c:v libx264 -crf 20 -pix_fmt yuv420p -movflags +faststart -an "$out" ||
		{ echo "Could not convert the recording. The original is $state/raw.mp4" >&2; exit 1; }
	seconds=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$out" | cut -d. -f1)
	if [ "$platform" = android ]; then adb -s "$device" shell rm -f "$(remote_of "$state")"; fi
	rm -rf "$state"
	case $seconds in '' | N/A) rm -f "$out"; echo "Nothing moved on screen, so the recording is empty" >&2; exit 1 ;; esac
	echo "$out (${seconds}s)"
}

case "${1:-}" in
	start) [ $# -eq 4 ] || { usage >&2; exit 2; }; case $2 in ios | android) start "$2" "$3" "$4" ;; *) usage >&2; exit 2 ;; esac ;;
	stop) [ $# -eq 2 ] || { usage >&2; exit 2; }; stop "$2" ;;
	*) usage; [ "${1:-}" = help ] || exit 2 ;;
esac
