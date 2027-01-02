// Package videocopy makes one copy of a video that Chromium plays and seeks
// well, with the ffmpeg and ffprobe already installed on this machine.
package videocopy

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/mediadetect"
	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/process"
)

const (
	// MaxSourceBytes is the largest video that gets a copy.
	MaxSourceBytes = 500 << 20

	timeLimit     = 30 * time.Minute
	maxBitrate    = 8e6
	maxSide       = 2048
	maxKeyGap     = 10.0
	maxFrameRate  = 60.0
	worthwhile    = 0.8
	maxPixels     = "40000000"
	allowedCodecs = "h264,hevc,vp8,vp9,av1,libdav1d,libaom-av1,mpeg4,mjpeg,prores," +
		"aac,mp3,mp3float,opus,libopus,vorbis,libvorbis,alac,flac,ac3,eac3," +
		"pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_f32le"
)

// IsVideo is whether name has the extension of a video this package reads.
func IsVideo(name string) bool {
	return slices.Contains([]string{".mp4", ".m4v", ".mov", ".webm", ".mkv"}, strings.ToLower(filepath.Ext(name)))
}

// Action is what a video needs to play and seek well.
type Action string

// The actions: play the video as it is, repack it, or encode it again.
const (
	Keep   Action = "keep"
	Remux  Action = "remux"
	Encode Action = "encode"
)

// Plan is an Action and the reason for it.
type Plan struct {
	Action Action
	Reason string
	// needed is whether the copy is worth having even when it is not smaller.
	needed       bool
	copyAudio    bool
	lowerFPS     bool
	sourceLength int64
}

// Tools are this machine's ffmpeg and ffprobe.
type Tools struct{ ffmpeg, ffprobe string }

// Find reports false on a machine without them: its videos play as they are.
func Find() (Tools, bool) {
	ffmpeg, err := exec.LookPath("ffmpeg")
	ffprobe, probeErr := exec.LookPath("ffprobe")
	return Tools{ffmpeg, ffprobe}, err == nil && probeErr == nil
}

// Make writes a copy of the video at src to dst, an .mp4 path, and reports
// whether there is one: a video that plays well, or whose copy would gain
// nothing, gets none. dst appears only once it is complete.
func (t Tools) Make(ctx context.Context, src, dst string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, timeLimit)
	defer cancel()
	plan, err := t.Plan(ctx, src)
	if err != nil || plan.Action == Keep {
		return false, err
	}
	partial := strings.TrimSuffix(dst, ".mp4") + ".partial.mp4"
	defer func() { _ = os.Remove(partial) }()
	args := slices.Concat([]string{"-hide_banner", "-nostdin", "-y", "-filter_threads", threads(), "-threads", threads()},
		input(src), plan.output(), []string{"-threads", threads()})
	if _, err = t.run(ctx, t.ffmpeg, append(args, partial)...); err != nil && ctx.Err() == nil {
		_, err = t.run(ctx, t.ffmpeg, append(args, partial)...)
	}
	if err != nil {
		return false, err
	}
	made, err := os.Stat(partial)
	if err != nil {
		return false, err
	}
	if !plan.needed && float64(made.Size()) > worthwhile*float64(plan.sourceLength) {
		return false, nil
	}
	return true, os.Rename(partial, dst)
}

// threads keeps ffmpeg to about half the cores: it decodes, scales and encodes
// at once, and together those use up to twice the threads each of them gets.
func threads() string {
	return strconv.Itoa(max(1, runtime.GOMAXPROCS(0)/4))
}

// input is how a video is read: only from disk, as MP4 or Matroska, with common decoders.
func input(src string) []string {
	return []string{
		"-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska",
		"-codec_whitelist", allowedCodecs, "-max_pixels", maxPixels, "-i", src,
	}
}

func (p Plan) output() []string {
	args := []string{"-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1", "-movflags", "+faststart"}
	if p.Action == Remux {
		args = append(args, "-c:v", "copy")
	} else {
		filters := "scale=w='min(1920,iw)':h='min(1920,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos,format=yuv420p"
		if p.lowerFPS {
			filters = "fps=60," + filters
		}
		args = append(args, "-vf", filters, "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "high",
			"-crf", "23", "-maxrate", "4M", "-bufsize", "8M", "-force_key_frames", "expr:gte(t,n_forced*2)")
	}
	if p.copyAudio {
		return append(args, "-c:a", "copy")
	}
	return append(args, "-c:a", "aac", "-b:a", "128k", "-ac", "2")
}

type probed struct {
	Streams []struct {
		Type        string `json:"codec_type"`
		Codec       string `json:"codec_name"`
		PixelFormat string `json:"pix_fmt"`
		Width       int    `json:"width"`
		Height      int    `json:"height"`
		FrameRate   string `json:"avg_frame_rate"`
		Disposition struct {
			Picture int `json:"attached_pic"`
		} `json:"disposition"`
	} `json:"streams"`
	Format struct {
		Name     string `json:"format_name"`
		Duration string `json:"duration"`
	} `json:"format"`
}

// Plan says what the video at src needs.
func (t Tools) Plan(ctx context.Context, src string) (Plan, error) {
	stat, err := os.Stat(src)
	if err != nil {
		return Plan{}, err
	}
	if stat.Size() > MaxSourceBytes {
		return Plan{Action: Keep, Reason: "over 500 MB"}, nil
	}
	out, err := t.run(ctx, t.ffprobe, append([]string{"-print_format", "json", "-show_format", "-show_streams"}, input(src)...)...)
	if err != nil {
		return Plan{}, err
	}
	var info probed
	if err := json.Unmarshal(out, &info); err != nil {
		return Plan{}, errors.Errorf("read ffprobe's answer: %w", err)
	}
	plan := Plan{copyAudio: true, sourceLength: stat.Size()}
	codec, pixels, side, audioPlays := "", "", 0, true
	for _, stream := range slices.Backward(info.Streams) {
		switch {
		case stream.Type == "video" && stream.Disposition.Picture == 0:
			codec, pixels, side = stream.Codec, stream.PixelFormat, max(stream.Width, stream.Height)
			plan.lowerFPS = ratio(stream.FrameRate) > maxFrameRate+.5
		case stream.Type == "audio":
			plan.copyAudio = slices.Contains([]string{"aac", "mp3", "opus"}, stream.Codec)
			audioPlays = plan.copyAudio || slices.Contains([]string{"vorbis", "flac"}, stream.Codec)
		}
	}
	if codec == "" {
		return Plan{Action: Keep, Reason: "no video track"}, nil
	}
	seconds, _ := strconv.ParseFloat(info.Format.Duration, 64)
	fits := func(action Action, needed bool, reason string) (Plan, error) {
		plan.Action, plan.needed, plan.Reason = action, needed, reason
		return plan, nil
	}
	if !plays(codec, pixels) {
		return fits(Encode, true, fmt.Sprintf("Chromium can't play %s %s", codec, pixels))
	}
	gap, err := t.keyframeGap(ctx, src)
	if err != nil {
		return Plan{}, err
	}
	indexed := true
	if strings.Contains(info.Format.Name, "mp4") {
		if indexed, err = indexFirst(src); err != nil {
			return Plan{}, err
		}
	}
	switch {
	case gap > maxKeyGap:
		return fits(Encode, true, fmt.Sprintf("%.0f s between keyframes", gap))
	case seconds > 0 && float64(stat.Size())*8/seconds > maxBitrate:
		return fits(Encode, !indexed, fmt.Sprintf("%.0f Mbit/s", float64(stat.Size())*8/seconds/1e6))
	case side > maxSide:
		return fits(Encode, !indexed, fmt.Sprintf("%d pixels on a side", side))
	case indexed && seconds > 0 && audioPlays:
		return fits(Keep, false, "plays well")
	case codec == "vp8": // MP4 can't hold it
		return fits(Encode, true, "no index")
	case audioPlays:
		return fits(Remux, true, "no index at the front")
	}
	return fits(Remux, true, "Chromium can't play its sound")
}

func plays(codec, pixels string) bool {
	switch codec {
	case "h264":
		return pixels == "yuv420p" || pixels == "yuvj420p"
	case "vp8", "vp9", "av1":
		return strings.HasPrefix(pixels, "yuv420p") || strings.HasPrefix(pixels, "yuva420p")
	}
	return false
}

// keyframeGap is the longest time between keyframes in the first minute.
func (t Tools) keyframeGap(ctx context.Context, src string) (float64, error) {
	out, err := t.run(ctx, t.ffprobe, append([]string{
		"-select_streams", "V:0", "-read_intervals", "%+60", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0",
	}, input(src)...)...)
	if err != nil {
		return 0, err
	}
	gap, key, last := 0.0, math.Inf(1), math.Inf(-1)
	for line := range strings.Lines(string(out)) {
		at, flags, _ := strings.Cut(strings.TrimSpace(line), ",")
		seconds, err := strconv.ParseFloat(at, 64)
		if err != nil {
			continue
		}
		last = max(last, seconds)
		if strings.HasPrefix(flags, "K") {
			gap, key = max(gap, seconds-key), seconds
		}
	}
	return max(gap, last-key), nil
}

func indexFirst(src string) (bool, error) {
	file, err := os.Open(src)
	if err != nil {
		return false, err
	}
	defer func() { _ = file.Close() }()
	stat, err := file.Stat()
	if err != nil {
		return false, err
	}
	return mediadetect.IndexFirst(file, stat.Size()), nil
}

func ratio(rate string) float64 {
	over, under, _ := strings.Cut(rate, "/")
	a, _ := strconv.ParseFloat(over, 64)
	b, _ := strconv.ParseFloat(under, 64)
	if b == 0 {
		return 0
	}
	return a / b
}

// run gives the program none of the daemon's environment but what it needs to start.
func (t Tools) run(ctx context.Context, path string, args ...string) ([]byte, error) {
	cmd := lowPriority(ctx, path, args)
	cmd.Env = []string{}
	for _, name := range []string{"PATH", "SYSTEMROOT"} {
		if value, ok := os.LookupEnv(name); ok {
			cmd.Env = append(cmd.Env, name+"="+value)
		}
	}
	process.ConfigureTreeCancellation(cmd)
	cmd.WaitDelay = 5 * time.Second
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		said := strings.TrimSpace(stderr.String())
		return nil, errors.Errorf("%s: %w: %s", filepath.Base(path), err, said[max(0, len(said)-300):])
	}
	return out, nil
}
