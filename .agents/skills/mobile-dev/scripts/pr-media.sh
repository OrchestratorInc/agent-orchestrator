#!/usr/bin/env bash
set -euo pipefail

usage() {
	cat <<'U'
Turn recordings into pull request media.

  pr-media.sh clip IN.mp4 OUT.mp4 START SECONDS [WxH+X+Y]
                                                cut to the moment, and zoom in on part of the screen (in pixels)
  pr-media.sh pair LEFT.mp4 RIGHT.mp4 OUT.mp4   before and after, or iOS and Android; wide clips are stacked
  pr-media.sh slow IN.mp4 OUT.mp4 [TIMES]       slowed copy for short animations (default 4 times)
  pr-media.sh gif IN.mp4 OUT.gif [WIDTH]        small GIF for the Before / After table (default 320)
  pr-media.sh still IN.png|IN.mp4 OUT.jpg [SEC] 540 px wide JPEG, from a screenshot or a moment in a video
  pr-media.sh publish --approved NAME FILES...  upload to your fork and print the links

publish makes the files public. Run it only after the person has seen the media and said yes.
It pushes a branch holding only these files to your own fork, never to the main repository.
U
}

pair() {
	local size stack=hstack scale=-2:960 hold="tpad=stop_mode=clone:stop_duration=600"
	size=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$1")
	if [ "${size%x*}" -gt "${size#*x}" ]; then stack=vstack scale=960:-2; fi
	ffmpeg -v error -y -i "$1" -i "$2" -filter_complex \
		"[0:v]fps=30,scale=$scale,setsar=1,$hold[a];[1:v]fps=30,scale=$scale,setsar=1,$hold[b];[a][b]$stack=inputs=2,pad=ceil(iw/2)*2:ceil(ih/2)*2[v]" \
		-map "[v]" -t "$(longest "$1" "$2")" -c:v libx264 -crf 22 -pix_fmt yuv420p -movflags +faststart "$3"
	echo "$3"
}

longest() { for f in "$@"; do ffprobe -v error -show_entries format=duration -of csv=p=0 "$f"; done | sort -rn | head -1; }

clip() {
	local filter=fps=30 w h x y
	if [ -n "${5:-}" ]; then
		IFS='x+' read -r w h x y <<<"$5"
		filter="fps=30,crop=$w:$h:$x:$y,scale=-2:960:flags=lanczos"
	fi
	ffmpeg -v error -y -ss "$3" -i "$1" -t "$4" -vf "$filter" -c:v libx264 -crf 18 -pix_fmt yuv420p -movflags +faststart -an "$2"
	echo "$2"
}

slow() {
	ffmpeg -v error -y -i "$1" -vf "setpts=${3:-4}*PTS" -r 30 -c:v libx264 -crf 20 -pix_fmt yuv420p -movflags +faststart -an "$2"
	echo "$2"
}

gif() {
	ffmpeg -v error -y -i "$1" -vf "fps=10,scale=${3:-320}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" "$2"
	echo "$2 ($(($(wc -c <"$2") / 1024)) KB)"
}

still() {
	ffmpeg -v error -y -ss "${3:-0}" -i "$1" -frames:v 1 -vf "scale=540:-2" -q:v 3 "$2"
	echo "$2"
}

publish() {
	[ "${1:-}" = --approved ] || { echo "Show the media to the person first, then pass --approved." >&2; exit 2; }
	local name=$2 fork me tree commit file ref
	shift 2
	me=$(gh api user --jq .login)
	fork=$(gh api graphql --paginate -f query='query($endCursor:String){viewer{repositories(first:100,after:$endCursor,isFork:true,ownerAffiliations:OWNER){nodes{nameWithOwner parent{nameWithOwner}} pageInfo{hasNextPage endCursor}}}}' \
		--jq '.data.viewer.repositories.nodes[] | select(.parent.nameWithOwner == "OrchestratorInc/agent-orchestrator") | .nameWithOwner' | head -1)
	if [ -z "$fork" ]; then
		echo "$me has no fork of OrchestratorInc/agent-orchestrator. Ask before making one, or give the person the files to attach." >&2
		exit 1
	fi
	tree=$(for file in "$@"; do printf '100644 blob %s\t%s\n' "$(git hash-object -w "$file")" "$(basename "$file")"; done | git mktree)
	commit=$(git -c user.name="$me" -c user.email="$me@users.noreply.github.com" commit-tree "$tree" -m "Media for $name")
	ref="refs/heads/pr-media/$name-${commit:0:8}"
	git push --no-verify "https://github.com/$fork.git" "$commit:$ref" >&2
	for file in "$@"; do echo "https://raw.githubusercontent.com/$fork/$commit/$(basename "$file")"; done
}

command=${1:-}
[ $# -gt 0 ] && shift
case $command in
	pair) [ $# -eq 3 ] || { usage >&2; exit 2; }; pair "$@" ;;
	clip) [ $# -ge 4 ] || { usage >&2; exit 2; }; clip "$@" ;;
	slow | gif | still) [ $# -ge 2 ] || { usage >&2; exit 2; }; "$command" "$@" ;;
	publish) [ $# -ge 3 ] || { usage >&2; exit 2; }; publish "$@" ;;
	*) usage; [ "$command" = help ] || exit 2 ;;
esac
