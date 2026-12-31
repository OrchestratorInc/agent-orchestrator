package mediadetect

import (
	"bufio"
	"encoding/binary"
	"io"
)

// maxSampleTableBytes bounds one sample table read: about 2 million entries.
const maxSampleTableBytes = 16 << 20

// maxFrameSeconds keeps a pause in a screen recording, one held frame that
// costs nothing to decode, from looking like missing keyframes.
const maxFrameSeconds = 0.25

// VideoInfo is what a video file's headers say about how it will play. A zero
// Seconds or KeyframeGap means the headers do not say.
type VideoInfo struct {
	// Matroska is a WebM or MKV file; otherwise it is MP4 or QuickTime.
	Matroska      bool
	Width, Height int
	Seconds       float64
	// KeyframeGap is the most video, in seconds, a player decodes to show one
	// frame. A frame held longer than maxFrameSeconds counts as that long.
	KeyframeGap float64
	// Codec is "h264", "vp8", "vp9", "av1" or the container's own name for
	// anything a browser may not play.
	Codec    string
	HasAudio bool
	// IndexAtEnd is an MP4 whose index follows the frames.
	IndexAtEnd bool
	// NoIndex is a file a player must search to find a moment: a fragmented
	// MP4, or a WebM without cues or a length, as browsers record.
	NoIndex bool
	// CutOff is an MP4 whose index comes first but whose frames are not all there.
	CutOff bool
}

// InspectVideo reads the headers and sample tables of the first video track,
// never the frames. ok is false for a file that is neither container, has no
// video track, or is too damaged to tell.
func InspectVideo(r io.ReaderAt, size int64) (VideoInfo, bool) {
	var magic [4]byte
	if _, err := r.ReadAt(magic[:], 0); err != nil {
		return VideoInfo{}, false
	}
	if binary.BigEndian.Uint32(magic[:]) == ebmlHeaderID {
		return inspectMatroska(r, size)
	}
	return inspectMP4(r, size)
}

func inspectMP4(r io.ReaderAt, size int64) (info VideoInfo, ok bool) {
	visits := 0
	moov, moovEnd, found := findBox(r, 0, size, "moov", &visits)
	if !found {
		return VideoInfo{}, false
	}
	_, _, info.IndexAtEnd = findBox(r, 0, moov, "mdat", &visits)
	_, _, info.NoIndex = findBox(r, moov, moovEnd, "mvex", &visits)
	info.CutOff = !info.IndexAtEnd && !hasWholeFrames(r, moovEnd, size, &visits)
	for start := moov; start < moovEnd; {
		box, ok := readBoxHeader(r, start, moovEnd, &visits)
		if !ok {
			return VideoInfo{}, false
		}
		start = box.end
		if box.kind != "trak" {
			continue
		}
		mdia, mdiaEnd, ok := findBox(r, box.body, box.end, "mdia", &visits)
		if !ok {
			continue
		}
		if handlerType(r, mdia, mdiaEnd, &visits) == "soun" {
			info.HasAudio = true
			continue
		}
		width, height, ok := trackVideoSize(r, box.body, box.end, &visits)
		if !ok || info.Width > 0 {
			continue
		}
		info.Width, info.Height = width, height
		info.Codec = sampleCodec(r, mdia, mdiaEnd, &visits)
		if timescale, duration := headerTimes(r, mdia, mdiaEnd, "mdhd", &visits); timescale > 0 {
			info.Seconds = duration / timescale
			info.KeyframeGap = keyframeGap(r, mdia, mdiaEnd, timescale*maxFrameSeconds, &visits) / timescale
		}
	}
	// The movie's length, not the track's, which counts trimmed-off frames and
	// leaves out a last frame shown late.
	if timescale, duration := headerTimes(r, moov, moovEnd, "mvhd", &visits); timescale > 0 && duration > 0 {
		info.Seconds = duration / timescale
	}
	if info.NoIndex {
		// The header knows only what was recorded before the first fragment.
		info.Seconds, info.KeyframeGap = 0, 0
	}
	return info, info.Width > 0
}

// hasWholeFrames is whether an mdat box, and every other box from start, ends within the file.
func hasWholeFrames(r io.ReaderAt, start, size int64, visits *int) bool {
	frames := false
	for start < size {
		box, ok := readBoxHeader(r, start, size, visits)
		if !ok {
			return false
		}
		frames = frames || box.kind == "mdat"
		start = box.end
	}
	return frames
}

func handlerType(r io.ReaderAt, mdia, mdiaEnd int64, visits *int) string {
	hdlr, hdlrEnd, ok := findBox(r, mdia, mdiaEnd, "hdlr", visits)
	var handler [4]byte
	if !ok || hdlrEnd-hdlr < 12 {
		return ""
	}
	if _, err := r.ReadAt(handler[:], hdlr+8); err != nil {
		return ""
	}
	return string(handler[:])
}

var mp4Codecs = map[string]string{"avc1": "h264", "avc3": "h264", "vp08": "vp8", "vp09": "vp9", "av01": "av1"}

// sampleCodec names the first sample description's codec, "" when unreadable.
func sampleCodec(r io.ReaderAt, mdia, mdiaEnd int64, visits *int) string {
	start, end := mdia, mdiaEnd
	for _, kind := range []string{"minf", "stbl", "stsd"} {
		var ok bool
		if start, end, ok = findBox(r, start, end, kind, visits); !ok {
			return ""
		}
	}
	// version/flags (4), entry count (4), then the first entry's box.
	entry, ok := readBoxHeader(r, start+8, end, visits)
	if !ok {
		return ""
	}
	if codec, ok := mp4Codecs[entry.kind]; ok {
		return codec
	}
	return entry.kind
}

// headerTimes reads the timescale and duration of an mvhd or mdhd box, which
// start alike; zeros mean unknown.
func headerTimes(r io.ReaderAt, start, limit int64, kind string, visits *int) (timescale, duration float64) {
	header, headerEnd, ok := findBox(r, start, limit, kind, visits)
	if !ok {
		return 0, 0
	}
	body := make([]byte, min(headerEnd-header, 32))
	if _, err := r.ReadAt(body, header); err != nil || len(body) < 20 {
		return 0, 0
	}
	if body[0] != 1 {
		units := binary.BigEndian.Uint32(body[16:])
		if units == 1<<32-1 {
			units = 0
		}
		return float64(binary.BigEndian.Uint32(body[12:])), float64(units)
	}
	if len(body) < 32 {
		return 0, 0
	}
	units := binary.BigEndian.Uint64(body[24:])
	if units == 1<<64-1 {
		units = 0
	}
	return float64(binary.BigEndian.Uint32(body[20:])), float64(units)
}

// keyframeGap returns, in timescale units, the longest time between keyframes,
// with each frame counted as at most maxFrame. Zero also covers a file whose frames are
// all keyframes (no stss) and a fragmented file (empty tables).
func keyframeGap(r io.ReaderAt, mdia, mdiaEnd int64, maxFrame float64, visits *int) float64 {
	minf, minfEnd, ok := findBox(r, mdia, mdiaEnd, "minf", visits)
	if !ok {
		return 0
	}
	stbl, stblEnd, ok := findBox(r, minf, minfEnd, "stbl", visits)
	if !ok {
		return 0
	}
	durations, runs, ok := sampleTable(r, stbl, stblEnd, "stts", 8, visits)
	if !ok {
		return 0
	}
	keyframes, count, ok := sampleTable(r, stbl, stblEnd, "stss", 4, visits)
	if !ok || count == 0 {
		return 0
	}
	var longest, now, keyframeAt, delta float64
	var sample, left uint32 = 1, 0
	// advance moves to a sample; false means the tables ended first.
	advance := func(to uint32) bool {
		for sample < to {
			if left == 0 {
				if runs == 0 {
					return false
				}
				runs--
				var entry [8]byte
				if _, err := io.ReadFull(durations, entry[:]); err != nil {
					return false
				}
				left = binary.BigEndian.Uint32(entry[:4])
				if left == 0 {
					continue
				}
				delta = min(float64(binary.BigEndian.Uint32(entry[4:])), maxFrame)
			}
			step := min(left, to-sample)
			sample += step
			left -= step
			now += float64(step) * delta
		}
		return true
	}
	for ; count > 0; count-- {
		var entry [4]byte
		if _, err := io.ReadFull(keyframes, entry[:]); err != nil {
			return 0
		}
		if !advance(binary.BigEndian.Uint32(entry[:])) {
			return 0
		}
		longest = max(longest, now-keyframeAt)
		keyframeAt = now
	}
	advance(1<<32 - 1)
	return max(longest, now-keyframeAt)
}

// sampleTable opens a full box of fixed-size entries and returns their count.
func sampleTable(r io.ReaderAt, stbl, stblEnd int64, kind string, entrySize int64, visits *int) (io.Reader, uint32, bool) {
	start, end, ok := findBox(r, stbl, stblEnd, kind, visits)
	if !ok || end-start < 8 {
		return nil, 0, false
	}
	var head [8]byte
	if _, err := r.ReadAt(head[:], start); err != nil {
		return nil, 0, false
	}
	count := binary.BigEndian.Uint32(head[4:])
	length := int64(count) * entrySize
	if length > end-start-8 || length > maxSampleTableBytes {
		return nil, 0, false
	}
	return bufio.NewReaderSize(io.NewSectionReader(r, start+8, length), 64<<10), count, true
}
