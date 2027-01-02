package verify

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/image/font"
	"golang.org/x/image/font/gofont/goregular"
	"golang.org/x/image/font/opentype"
	"golang.org/x/image/math/fixed"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
)

// A test that says what it does (Say) gets a demo for its video: each line is
// a scene with that subtitle, held long enough to read it, and what lies
// outside the scenes is left out. The whole recording stays beside it.
const (
	subtitlesFile = "subtitles.jsonl"
	recordingFile = "recording.mp4"
	failedLine    = "The test failed here."

	readPerCharacter = 50 * time.Millisecond
	readAtLeast      = 1500 * time.Millisecond
	holdResult       = 1200 * time.Millisecond
	longestStill     = time.Second
	shortestScene    = 100 * time.Millisecond
)

type subtitle struct {
	At   time.Time `json:"at"`
	Text string    `json:"text"`
}

// Say starts a scene with this subtitle in the video of the run whose
// AO_VERIFY_DIR is dir. An empty text leaves out what follows, up to the next
// scene.
func Say(dir, text string) error {
	line, err := json.Marshal(subtitle{At: time.Now(), Text: strings.Join(strings.Fields(text), " ")})
	if err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(dir, subtitlesFile), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = file.Write(append(line, '\n'))
	return errors.Join(err, file.Close())
}

type scene struct {
	from, to time.Duration
	text     string
	failed   bool
	// blank is a scene without the picture: the test had cut what was on it.
	blank bool
}

// fit gives a scene that is too short for a frame time from the scenes beside
// it. The picture is seen only between from and to: without room there, the
// scene has none.
func (s *scene) fit(from, to, last time.Duration) {
	if s.to-s.from >= shortestScene {
		return
	}
	s.from = max(from, min(s.from, to-shortestScene))
	if s.blank = s.from+shortestScene > to; s.blank {
		s.from = min(s.from, last)
	}
	s.to = s.from + shortestScene
}

// scenes are the parts of a recording of this length that its test spoke about.
func scenes(dir string, started time.Time, length time.Duration, failed bool) []scene {
	data, err := os.ReadFile(filepath.Join(dir, subtitlesFile))
	if err != nil {
		return nil
	}
	last := max(0, length-shortestScene)
	var found []scene
	// The scenes since first follow each other without a cut.
	first, open := 0, false
	stretch := func(end time.Duration) (from time.Duration) {
		from = found[first].from
		found[len(found)-1].to = end
		for i := range found[first:] {
			found[first+i].fit(from, end, last)
		}
		first, open = len(found), false
		return from
	}
	lines := bufio.NewScanner(bytes.NewReader(data))
	for lines.Scan() {
		var said subtitle
		if json.Unmarshal(lines.Bytes(), &said) != nil {
			continue
		}
		at := min(max(0, said.At.Sub(started)), length)
		switch {
		case said.Text != "":
			if open {
				found[len(found)-1].to = at
			}
			found, open = append(found, scene{from: at, text: said.Text}), true
		case open:
			stretch(at)
		}
	}
	// The last moment is seen unless the test cut it.
	seen := open && stretch(length) <= last
	if failed && len(found) > 0 {
		found = append(found, scene{from: last, to: length, text: failedLine, failed: true, blank: !seen})
	}
	return found
}

// makeDemo turns the recording into the demo and one picture of its scenes'
// ends. The label stays below every scene.
func makeDemo(ctx context.Context, recording, video, sheet, label string, parts []scene) error {
	if len(parts) == 0 {
		return errors.New("the test left everything out")
	}
	work, err := os.MkdirTemp(filepath.Dir(video), ".demo-")
	if err != nil {
		return err
	}
	defer func() { _ = os.RemoveAll(work) }()
	first := filepath.Join(work, "first.png")
	if err := ffmpeg(ctx, "-i", recording, "-frames:v", "1", first); err != nil {
		return err
	}
	size, err := pictureSize(first)
	if err != nil {
		return err
	}
	var list strings.Builder
	for i, part := range parts {
		strip, clip := filepath.Join(work, "strip.png"), fmt.Sprintf("%03d.mp4", i)
		height, err := drawStrip(strip, size, part, label)
		if err != nil {
			return err
		}
		read := max(readAtLeast, time.Duration(utf8.RuneCountInString(part.text))*readPerCharacter)
		// A still stretch is waiting: it is cut to longestStill. The first frame
		// stays until the subtitle is read, the last one until the result is seen.
		// The end is a moment of the recording: a length would count from the first
		// frame, and take one more behind a cut.
		filter := func(length time.Duration) string {
			return fmt.Sprintf(`[0:v]trim=end=%s,mpdecimate,setpts='if(eq(N,0),0,PREV_OUTPTS+min(PTS-PREV_INPTS,%.3f/TB))',fps=30,`+
				`tpad=start_mode=clone:start_duration=%.3f:stop_mode=clone:stop_duration=%.3f,pad=iw:ih+%d[picture];`+
				`[picture][1:v]overlay=0:main_h-overlay_h,format=yuv420p`,
				seconds(length), longestStill.Seconds(), read.Seconds(), holdResult.Seconds(), height)
		}
		render := func(length time.Duration, picture ...string) error {
			err := ffmpeg(ctx, append(picture, "-i", strip, "-filter_complex", filter(length), "-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
				filepath.Join(work, clip))...)
			if err != nil {
				return err
			}
			return ffmpeg(ctx, "-sseof", "-0.2", "-i", filepath.Join(work, clip), "-frames:v", "1", filepath.Join(work, fmt.Sprintf("%03d.png", i)))
		}
		err = errors.New("what the scene would show was cut")
		if !part.blank {
			err = render(part.to-part.from-time.Millisecond, "-ss", seconds(part.from), "-i", recording)
		}
		// A recording can also have no frame in so short a time.
		if err != nil && ctx.Err() == nil {
			err = render(time.Second, "-f", "lavfi", "-i", fmt.Sprintf("color=0x1c1e23:size=%dx%d:rate=30:duration=1", size.X, size.Y))
		}
		if err != nil {
			return err
		}
		fmt.Fprintf(&list, "file '%s'\n", clip)
	}
	names := filepath.Join(work, "clips.txt")
	if err := os.WriteFile(names, []byte(list.String()), 0o600); err != nil {
		return err
	}
	if err := ffmpeg(ctx, "-f", "concat", "-i", names, "-c", "copy", "-movflags", "+faststart", video); err != nil {
		return err
	}
	const across = 3
	tile := fmt.Sprintf("scale=640:-2,tile=%dx%d:padding=8", across, (len(parts)+across-1)/across)
	return ffmpeg(ctx, "-i", filepath.Join(work, "%03d.png"), "-vf", tile, "-frames:v", "1", sheet)
}

func seconds(d time.Duration) string { return fmt.Sprintf("%.3f", d.Seconds()) }

func ffmpeg(ctx context.Context, args ...string) error {
	out, err := aoprocess.CommandContext(ctx, "ffmpeg", append([]string{"-v", "error", "-nostdin", "-y"}, args...)...).CombinedOutput()
	if reason := strings.TrimSpace(string(out)); err != nil && reason != "" {
		return fmt.Errorf("ffmpeg: %s (%w)", reason, err)
	}
	return err
}

func pictureSize(path string) (image.Point, error) {
	file, err := os.Open(path) //nolint:gosec // a frame this run wrote
	if err != nil {
		return image.Point{}, err
	}
	defer func() { _ = file.Close() }()
	config, err := png.DecodeConfig(file)
	return image.Pt(config.Width, config.Height), err
}

const stripLines = 2

// drawStrip draws the strip below a picture of this size that holds the
// scene's subtitle and the label, and returns its height.
func drawStrip(path string, picture image.Point, part scene, label string) (int, error) {
	size := 0.04 * min(float64(picture.Y), 0.9*float64(picture.X))
	small, room := size*0.55, 0.0
	if label != "" {
		room = small * 1.6
	}
	height := int(size*3.2+room) / 2 * 2
	parsed, err := opentype.Parse(goregular.TTF)
	if err != nil {
		return 0, err
	}
	face, err := opentype.NewFace(parsed, &opentype.FaceOptions{Size: size, DPI: 72, Hinting: font.HintingNone})
	if err != nil {
		return 0, err
	}
	defer func() { _ = face.Close() }()
	smallFace, err := opentype.NewFace(parsed, &opentype.FaceOptions{Size: small, DPI: 72, Hinting: font.HintingNone})
	if err != nil {
		return 0, err
	}
	defer func() { _ = smallFace.Close() }()
	ink := color.RGBA{0xf4, 0xf4, 0xf6, 0xff}
	if part.failed {
		ink = color.RGBA{0xff, 0x7a, 0x70, 0xff}
	}
	strip := image.NewRGBA(image.Rect(0, 0, picture.X, height))
	draw.Draw(strip, strip.Bounds(), image.NewUniform(color.RGBA{0x14, 0x15, 0x19, 0xff}), image.Point{}, draw.Src)
	fits := func(face font.Face) func(string) bool {
		return func(text string) bool { return font.MeasureString(face, text) <= fixed.I(picture.X*88/100) }
	}
	write := func(face font.Face, ink color.Color, line string, y float64) {
		pen := font.Drawer{Dst: strip, Src: image.NewUniform(ink), Face: face}
		pen.Dot = fixed.Point26_6{X: (fixed.I(picture.X) - pen.MeasureString(line)) / 2, Y: fixed.I(int(y))}
		pen.DrawString(line)
	}
	lines := wrap(part.text, stripLines, fits(face))
	step := size * 1.3
	top := (float64(height) - room - step*float64(len(lines))) / 2
	for i, line := range lines {
		write(face, ink, line, top+step*float64(i)+size)
	}
	if label != "" {
		write(smallFace, color.RGBA{0x9b, 0x9e, 0xa7, 0xff}, wrap(label, 1, fits(smallFace))[0], float64(height)-small*0.9)
	}
	file, err := os.Create(path) //nolint:gosec // in this run's own folder
	if err != nil {
		return 0, err
	}
	return height, errors.Join(png.Encode(file, strip), file.Close())
}

// wrap breaks text into at most limit lines that fit. What is left over ends
// the last line as "...".
func wrap(text string, limit int, fits func(string) bool) []string {
	var lines []string
	line := ""
	for _, word := range strings.Fields(text) {
		longer := strings.TrimSpace(line + " " + word)
		if line == "" || fits(longer) {
			line = longer
			continue
		}
		if len(lines) == limit-1 {
			for cut := strings.Fields(line); len(cut) > 1 && !fits(line+"..."); cut = cut[:len(cut)-1] {
				line = strings.Join(cut[:len(cut)-1], " ")
			}
			return append(lines, line+"...")
		}
		lines, line = append(lines, line), word
	}
	return append(lines, line)
}
