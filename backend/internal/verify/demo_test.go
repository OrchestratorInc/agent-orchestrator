//go:build !windows

package verify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestScenesAreWhatTheTestSpokeAbout(t *testing.T) {
	dir, began := t.TempDir(), time.Now()
	if got := scenes(dir, began, time.Minute, true); got != nil {
		t.Fatalf("a test that says nothing has scenes: %+v", got)
	}
	for _, text := range []string{"add  a lamp\n", "", "", "the total is right"} {
		if err := Say(dir, text); err != nil {
			t.Fatal(err)
		}
	}
	// As if the recording began a while before, and once after, the first line.
	got := scenes(dir, began.Add(-10*time.Second), time.Minute, false)
	if len(got) != 2 || got[0].text != "add a lamp" || got[1].text != "the total is right" {
		t.Fatalf("scenes = %+v", got)
	}
	if got[0].from < 10*time.Second || got[0].to-got[0].from != shortestScene || got[1].to != time.Minute {
		t.Fatalf("scenes = %+v", got)
	}
	got = scenes(dir, time.Now().Add(time.Hour), time.Second, true)
	if len(got) != 3 || got[0].from != 0 || got[2].text != failedLine || !got[2].failed || got[2].to != time.Second {
		t.Fatalf("scenes = %+v", got)
	}
	for _, part := range scenes(dir, began.Add(-time.Hour), time.Second, false) {
		if part.from >= time.Second {
			t.Fatalf("a scene past the recording's end: %+v", part)
		}
	}
}

// A test that fails after a cut, as at a sign-in, does not show it.
func TestTheFailureSceneIsBlankAfterACut(t *testing.T) {
	dir, began := t.TempDir(), time.Now()
	for _, text := range []string{"sign in", ""} {
		if err := Say(dir, text); err != nil {
			t.Fatal(err)
		}
		if got := scenes(dir, began, time.Minute, true); got[len(got)-1].blank != (text == "") {
			t.Fatalf("after %q: %+v", text, got)
		}
	}
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("needs ffmpeg")
	}
	recording, video := filepath.Join(dir, recordingFile), filepath.Join(dir, "video.mp4")
	if err := ffmpeg(t.Context(), "-f", "lavfi", "-i", "color=red:size=640x360:rate=30:duration=2", "-pix_fmt", "yuv420p", recording); err != nil {
		t.Fatal(err)
	}
	reds := func(blank bool) int {
		part := scene{from: 1900 * time.Millisecond, to: 2 * time.Second, text: failedLine, failed: true, blank: blank}
		if err := makeDemo(t.Context(), recording, video, filepath.Join(dir, "sheet.png"), "", []scene{part}); err != nil {
			t.Fatal(err)
		}
		frame := filepath.Join(dir, "frame.png")
		if err := ffmpeg(t.Context(), "-ss", "1", "-i", video, "-frames:v", "1", frame); err != nil {
			t.Fatal(err)
		}
		return rowsOf(t, frame, func(r, g, _ uint32) bool { return r > 0x8000 && g < 0x4000 })
	}
	if got := reds(false); got < 300 {
		t.Fatalf("the recording's picture is not in a usual scene: %d", got)
	}
	if got := reds(true); got > 0 {
		t.Errorf("%d rows of what was cut are in the demo", got)
	}
}

// A scene too short for a frame gets its time from what was seen, never from
// what the test cut.
func TestNoSceneCrossesACut(t *testing.T) {
	const ms = time.Millisecond
	type line struct {
		at   time.Duration
		text string
	}
	began := time.Now().Truncate(time.Second)
	for name, tc := range map[string]struct {
		said   []line
		failed bool
		seen   [2]time.Duration // what may be seen of a recording of 2 seconds
		want   []scene
	}{
		"cut at once":             {[]line{{1000 * ms, "a"}, {1020 * ms, ""}}, false, [2]time.Duration{1000 * ms, 1020 * ms}, []scene{{from: 1000 * ms, to: 1100 * ms, text: "a", blank: true}}},
		"at the end, after a cut": {[]line{{0, "a"}, {500 * ms, ""}, {1950 * ms, "b"}}, false, [2]time.Duration{1950 * ms, 2000 * ms}, []scene{{to: 500 * ms, text: "a"}, {from: 1900 * ms, to: 2000 * ms, text: "b", blank: true}}},
		"two lines and a cut":     {[]line{{1000 * ms, "a"}, {1020 * ms, "b"}, {1040 * ms, ""}}, false, [2]time.Duration{1000 * ms, 1040 * ms}, []scene{{from: 1000 * ms, to: 1100 * ms, text: "a", blank: true}, {from: 1000 * ms, to: 1100 * ms, text: "b", blank: true}}},
		"short, with room behind": {[]line{{1000 * ms, "a"}, {1500 * ms, "b"}, {1520 * ms, ""}}, false, [2]time.Duration{1000 * ms, 1520 * ms}, []scene{{from: 1000 * ms, to: 1500 * ms, text: "a"}, {from: 1420 * ms, to: 1520 * ms, text: "b"}}},
		"short, with room ahead":  {[]line{{1000 * ms, "a"}, {1020 * ms, "b"}, {1500 * ms, ""}}, false, [2]time.Duration{1000 * ms, 1500 * ms}, []scene{{from: 1000 * ms, to: 1100 * ms, text: "a"}, {from: 1020 * ms, to: 1500 * ms, text: "b"}}},
		"on a frame of the cut":   {[]line{{1000 * ms, "a"}, {1500 * ms, ""}}, false, [2]time.Duration{1000 * ms, 1500 * ms}, []scene{{from: 1000 * ms, to: 1500 * ms, text: "a"}}},
		"fails right after a cut": {[]line{{0, "a"}, {500 * ms, ""}, {1950 * ms, "b"}}, true, [2]time.Duration{1950 * ms, 2000 * ms}, []scene{{to: 500 * ms, text: "a"}, {from: 1900 * ms, to: 2000 * ms, text: "b", blank: true}, {from: 1900 * ms, to: 2000 * ms, text: failedLine, failed: true, blank: true}}},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			var said strings.Builder
			for _, one := range tc.said {
				data, err := json.Marshal(subtitle{At: began.Add(one.at), Text: one.text})
				if err != nil {
					t.Fatal(err)
				}
				said.WriteString(string(data) + "\n")
			}
			if err := os.WriteFile(filepath.Join(dir, subtitlesFile), []byte(said.String()), 0o600); err != nil {
				t.Fatal(err)
			}
			got := scenes(dir, began, 2*time.Second, tc.failed)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("scenes = %+v\nwant     %+v", got, tc.want)
			}
			if _, err := exec.LookPath("ffmpeg"); err != nil {
				t.Skip("needs ffmpeg")
			}
			// What may be seen is green, and what was cut is red. The first scene of
			// some cases is seen earlier, and so it is red here: it is left out.
			recording, video, sheet := filepath.Join(dir, recordingFile), filepath.Join(dir, "video.mp4"), filepath.Join(dir, "sheet.png")
			seen := fmt.Sprintf("color=red:size=640x360:rate=30:duration=2,drawbox=color=lime:t=fill:enable='between(t,%s,%s)'", seconds(tc.seen[0]), seconds(tc.seen[1]-ms))
			if err := ffmpeg(t.Context(), "-f", "lavfi", "-i", seen, "-c:v", "libx264", "-qp", "0", "-pix_fmt", "yuv444p", recording); err != nil {
				t.Fatal(err)
			}
			parts := slices.DeleteFunc(got, func(part scene) bool { return part.to <= tc.seen[0] })
			if err := makeDemo(t.Context(), recording, video, sheet, "", parts); err != nil {
				t.Fatal(err)
			}
			if err := ffmpeg(t.Context(), "-i", video, filepath.Join(dir, "frame-%04d.png")); err != nil {
				t.Fatal(err)
			}
			frames, _ := filepath.Glob(filepath.Join(dir, "frame-*.png"))
			if len(frames) < 30 {
				t.Fatalf("the demo has %d frames", len(frames))
			}
			for _, frame := range append(frames, sheet) {
				if red := rowsOf(t, frame, func(r, g, _ uint32) bool { return r > 0x8000 && g < 0x4000 }); red > 0 {
					t.Fatalf("%d rows of what was cut are in %s", red, filepath.Base(frame))
				}
			}
		})
	}
}

// rowsOf counts the rows of a page's middle that are of a colour, in a frame or
// in each page of a sheet. The subtitle below is not the page.
func rowsOf(t *testing.T, path string, is func(r, g, b uint32) bool) (count int) {
	t.Helper()
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = file.Close() }()
	picture, err := png.Decode(file)
	if err != nil {
		t.Fatal(err)
	}
	for x := 320; x < picture.Bounds().Max.X; x += 648 {
		for y := range 350 {
			if r, g, b, _ := picture.At(x, y).RGBA(); is(r, g, b) {
				count++
			}
		}
	}
	return count
}

func TestASubtitleFitsItsStrip(t *testing.T) {
	fits := func(text string) bool { return len(text) <= 14 }
	for text, want := range map[string][]string{
		"short":                                {"short"},
		"two lines of this":                    {"two lines of", "this"},
		"far more words than two lines hold":   {"far more words", "than two..."},
		"averyveryverylongword stays as it is": {"averyveryverylongword", "stays as it is"},
	} {
		if got := wrap(text, 2, fits); !slices.Equal(got, want) {
			t.Errorf("wrap(%q) = %q, want %q", text, got, want)
		}
	}
	for _, size := range []image.Point{{X: 1920, Y: 1080}, {X: 585, Y: 1266}} {
		path := filepath.Join(t.TempDir(), "strip.png")
		height, err := drawStrip(path, size, scene{text: strings.Repeat("remove everything ", 12)}, "")
		if err != nil || height%2 != 0 || height > size.Y/6 {
			t.Fatalf("height %d for %v, err %v", height, size, err)
		}
		labelled, err := drawStrip(path, size, scene{text: strings.Repeat("remove everything ", 12)}, strings.Repeat("cart 0123456789 + main ", 20))
		if err != nil || labelled%2 != 0 || labelled <= height || labelled > size.Y/5 {
			t.Fatalf("height %d with a label for %v, err %v", labelled, size, err)
		}
		height = labelled
		data, _ := os.ReadFile(path)
		if strip, err := png.Decode(bytes.NewReader(data)); err != nil || strip.Bounds().Max != image.Pt(size.X, height) {
			t.Fatalf("strip %v, err %v", strip.Bounds(), err)
		}
	}
}

func probe(t *testing.T, video, what string) float64 {
	t.Helper()
	out, err := exec.CommandContext(t.Context(), "ffprobe", "-v", "error", "-show_entries", what, "-of", "csv=p=0", video).Output()
	if err != nil {
		t.Fatal(err)
	}
	number, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		t.Fatal(err)
	}
	return number
}

// The recording has a second of movement, six still ones and a second of
// movement. The demo's scene cuts the wait and adds the time to read.
func TestADemoCutsWaitingAndHoldsItsSubtitles(t *testing.T) {
	for _, program := range []string{"ffmpeg", "ffprobe"} {
		if _, err := exec.LookPath(program); err != nil {
			t.Skip("needs " + program)
		}
	}
	dir := t.TempDir()
	recording, video, sheet := filepath.Join(dir, recordingFile), filepath.Join(dir, "video.mp4"), filepath.Join(dir, "sheet.png")
	if err := ffmpeg(t.Context(), "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=1", "-vf",
		"split[a][b];[a]tpad=stop_mode=clone:stop_duration=6[a];[a][b]concat", "-pix_fmt", "yuv420p", recording); err != nil {
		t.Fatal(err)
	}
	parts := []scene{{from: 0, to: 8 * time.Second, text: "One"}, {from: 7900 * time.Millisecond, to: 8 * time.Second, text: failedLine, failed: true}}
	if err := makeDemo(t.Context(), recording, video, sheet, "", parts); err != nil {
		t.Fatal(err)
	}
	// Two scenes of at least readAtLeast and holdResult; the first also has two seconds of movement and one still.
	least := 2 * (readAtLeast + holdResult).Seconds()
	if got := probe(t, video, "format=duration"); got < least+2 || got > least+4.5 {
		t.Errorf("the demo takes %.1f s, want about %.1f", got, least+3)
	}
	if got := probe(t, video, "stream=height"); got <= 360 {
		t.Errorf("no room for the subtitle: the picture is %v high", got)
	}
	if got := probe(t, video, "stream=width"); got != 640 {
		t.Errorf("the picture is %v wide", got)
	}
	files, _ := os.ReadDir(dir)
	if len(files) != 3 {
		t.Errorf("files = %v, want the recording, the demo and its picture", files)
	}
}

// A test can fail right after it said something, and a recording can end early.
func TestASceneWithoutTimeIsStillInTheDemo(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("needs ffmpeg")
	}
	dir := t.TempDir()
	recording := filepath.Join(dir, recordingFile)
	if err := ffmpeg(t.Context(), "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=1", "-pix_fmt", "yuv420p", recording); err != nil {
		t.Fatal(err)
	}
	parts := []scene{{from: time.Second / 2, to: time.Second / 2, text: "One"}, {from: 3 * time.Second, to: 3 * time.Second, text: failedLine, failed: true}}
	if err := makeDemo(t.Context(), recording, filepath.Join(dir, "video.mp4"), filepath.Join(dir, "sheet.png"), "", parts); err != nil {
		t.Fatal(err)
	}
}

// sayALine is `ao verify say` for a test without the ao program.
const sayALine = `printf '{"at":"%s","text":"A step"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"$AO_VERIFY_DIR/` + subtitlesFile + `"`

func TestARunKeepsTheDemoAndTheRecording(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("needs ffmpeg")
	}
	recipe, _ := appRecipe(t)
	recipe.Test = sayALine + "; exit 1"
	video := ""
	result, out := run(t.Context(), t, recipe, func(ctx context.Context, args ...string) error {
		switch strings.Join(args[:2], " ") {
		case "record start":
			video = args[2]
		case "record stop":
			return ffmpeg(ctx, "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=2", "-pix_fmt", "yuv420p", video)
		}
		return nil
	})
	if result.OK || result.Video != "video.mp4" || result.Recording != recordingFile || result.Sheet == "" {
		t.Fatalf("result = %+v", result)
	}
	for _, name := range []string{result.Video, result.Recording, result.Sheet} {
		if info, err := os.Stat(filepath.Join(out, name)); err != nil || info.Size() < 1000 {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// A demo that cannot be made does not cost the run. The recording is no stand-in
// for it: it has what the test cut.
func TestTheRecordingIsNoDemo(t *testing.T) {
	for _, test := range []string{sayALine, strings.Replace(sayALine, "A step", "", 1)} {
		recipe, _ := appRecipe(t)
		recipe.Test = test
		var calls []string
		result, out := run(t.Context(), t, recipe, filmingBrowser(&calls)) // Its video is not one.
		recording, _ := os.ReadFile(filepath.Join(out, recordingFile))
		if !result.OK || result.Video != "" || result.NoVideo == "" || result.Recording != recordingFile || string(recording) != "mp4" {
			t.Fatalf("result = %+v, recording %q, failed step %q", result, recording, failedStep(result))
		}
		for _, left := range []string{"video.mp4", subtitlesFile} {
			if _, err := os.Stat(filepath.Join(out, left)); err == nil {
				t.Errorf("%s is left in the proof", left)
			}
		}
	}
}
