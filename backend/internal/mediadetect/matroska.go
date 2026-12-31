package mediadetect

import (
	"encoding/binary"
	"io"
	"math"
)

// Matroska element IDs, with their length marker, as they appear in a file.
const (
	ebmlHeaderID     = 0x1A45DFA3
	segmentID        = 0x18538067
	seekHeadID       = 0x114D9B74
	seekTargetID     = 0x53AB
	seekPositionID   = 0x53AC
	infoID           = 0x1549A966
	timestampScaleID = 0x2AD7B1
	durationID       = 0x4489
	tracksID         = 0x1654AE6B
	trackEntryID     = 0xAE
	trackNumberID    = 0xD7
	trackTypeID      = 0x83
	trackCodecID     = 0x86
	trackVideoID     = 0xE0
	pixelWidthID     = 0xB0
	pixelHeightID    = 0xBA
	cuesID           = 0x1C53BB6B
	cuePointID       = 0xBB
	cueTimeID        = 0xB3
	cueTrackPosID    = 0xB7
	cueTrackID       = 0xF7
	cueClusterID     = 0xF1
	clusterID        = 0x1F43B675
	clusterTimeID    = 0xE7
	simpleBlockID    = 0xA3
	blockGroupID     = 0xA0
	blockID          = 0xA1
	maxElementVisits = 200_000
)

var matroskaCodecs = map[string]string{"V_MPEG4/ISO/AVC": "h264", "V_VP8": "vp8", "V_VP9": "vp9", "V_AV1": "av1"}

type element struct {
	id        uint32
	body, end int64
	// open is an element of unknown size, as a live recording writes.
	open bool
}

type matroskaReader struct {
	r      io.ReaderAt
	visits int
}

// element reads the element header at start; its body is cut at limit.
func (m *matroskaReader) element(start, limit int64) (element, bool) {
	m.visits++
	if m.visits > maxElementVisits || start >= limit {
		return element{}, false
	}
	var head [12]byte
	n, _ := m.r.ReadAt(head[:min(int64(len(head)), limit-start)], start)
	id, idWidth, ok := vint(head[:n], 4, true)
	if !ok {
		return element{}, false
	}
	size, sizeWidth, ok := vint(head[idWidth:n], 8, false)
	if !ok {
		return element{}, false
	}
	e := element{id: uint32(id), body: start + int64(idWidth+sizeWidth)} //nolint:gosec // an ID is at most 4 bytes
	if size == 1<<(7*sizeWidth)-1 {
		e.open, e.end = true, limit
		return e, true
	}
	if size > uint64(math.MaxInt64) || int64(size) > limit-e.body {
		return element{}, false
	}
	e.end = e.body + int64(size)
	return e, true
}

// vint reads an EBML variable-length number; an ID keeps its length marker.
func vint(b []byte, maxWidth int, keepMarker bool) (uint64, int, bool) {
	if len(b) == 0 || b[0] == 0 {
		return 0, 0, false
	}
	width := 1
	for mask := byte(0x80); b[0]&mask == 0; mask >>= 1 {
		width++
	}
	if width > maxWidth || width > len(b) {
		return 0, 0, false
	}
	value := uint64(b[0])
	if !keepMarker {
		value &= 1<<(8-width) - 1
	}
	for _, c := range b[1:width] {
		value = value<<8 | uint64(c)
	}
	return value, width, true
}

func (m *matroskaReader) uint(e element) uint64 {
	var b [8]byte
	size := e.end - e.body
	if size < 1 || size > 8 {
		return 0
	}
	if _, err := m.r.ReadAt(b[8-size:], e.body); err != nil {
		return 0
	}
	return binary.BigEndian.Uint64(b[:])
}

func (m *matroskaReader) float(e element) float64 {
	switch e.end - e.body {
	case 4:
		return float64(math.Float32frombits(uint32(m.uint(e)))) //nolint:gosec // a 4-byte element
	case 8:
		return math.Float64frombits(m.uint(e))
	}
	return 0
}

func (m *matroskaReader) text(e element) string {
	b := make([]byte, min(e.end-e.body, 64))
	if _, err := m.r.ReadAt(b, e.body); err != nil {
		return ""
	}
	for len(b) > 0 && b[len(b)-1] == 0 {
		b = b[:len(b)-1]
	}
	return string(b)
}

// each calls visit for every child of e until it returns false.
func (m *matroskaReader) each(e element, visit func(element) bool) {
	for start := e.body; start < e.end; {
		child, ok := m.element(start, e.end)
		if !ok || !visit(child) || child.open {
			return
		}
		start = child.end
	}
}

type cuePoint struct{ time, cluster int64 }

func inspectMatroska(r io.ReaderAt, size int64) (VideoInfo, bool) {
	m := &matroskaReader{r: r}
	header, ok := m.element(0, size)
	if !ok || header.open {
		return VideoInfo{}, false
	}
	segment, ok := m.element(header.end, size)
	if !ok || segment.id != segmentID {
		return VideoInfo{}, false
	}
	info := VideoInfo{Matroska: true}
	scale, duration, track := 1e6, 0.0, uint64(0)
	var cues *element
	var cuesAt int64
	top := func(e element) bool {
		switch e.id {
		case seekHeadID:
			m.each(e, func(seek element) bool {
				var target, position uint64
				m.each(seek, func(field element) bool {
					switch field.id {
					case seekTargetID:
						target = m.uint(field)
					case seekPositionID:
						position = m.uint(field)
					}
					return true
				})
				if target == cuesID && position < uint64(size) { //nolint:gosec // a file size is not negative
					cuesAt = segment.body + int64(position) //nolint:gosec // below size
				}
				return true
			})
		case infoID:
			m.each(e, func(field element) bool {
				switch field.id {
				case timestampScaleID:
					if value := m.uint(field); value > 0 {
						scale = float64(value)
					}
				case durationID:
					duration = m.float(field)
				}
				return true
			})
		case tracksID:
			m.each(e, func(entry element) bool {
				if entry.id == trackEntryID {
					m.track(entry, &info, &track)
				}
				return true
			})
		case cuesID:
			cues = &e
		case clusterID:
			// The rest is frames, except cues the seek head points to.
			return false
		}
		return cues == nil
	}
	m.each(segment, top)
	if cues == nil && cuesAt > 0 {
		if e, ok := m.element(cuesAt, segment.end); ok && e.id == cuesID {
			cues = &e
		}
	}
	if info.Width <= 0 || info.Height <= 0 || info.Width > maxVideoSide || info.Height > maxVideoSide {
		return VideoInfo{}, false
	}
	if duration > 0 && !math.IsInf(duration, 0) {
		info.Seconds = duration * scale / 1e9
	}
	var points []cuePoint
	if cues != nil {
		points = m.cuePoints(*cues, segment, track)
	}
	info.NoIndex = len(points) == 0 || info.Seconds == 0
	if !info.NoIndex {
		info.KeyframeGap = m.cueGap(points, segment, track, duration, 1e9/scale) * scale / 1e9
	}
	return info, true
}

func (m *matroskaReader) track(entry element, info *VideoInfo, track *uint64) {
	var number, kind uint64
	var codec string
	var width, height int
	m.each(entry, func(field element) bool {
		switch field.id {
		case trackNumberID:
			number = m.uint(field)
		case trackTypeID:
			kind = m.uint(field)
		case trackCodecID:
			codec = m.text(field)
		case trackVideoID:
			m.each(field, func(video element) bool {
				switch video.id {
				case pixelWidthID:
					width = int(min(m.uint(video), maxVideoSide+1)) //nolint:gosec // capped
				case pixelHeightID:
					height = int(min(m.uint(video), maxVideoSide+1)) //nolint:gosec // capped
				}
				return true
			})
		}
		return true
	})
	switch {
	case kind == 2:
		info.HasAudio = true
	case kind == 1 && info.Width == 0:
		*track, info.Width, info.Height, info.Codec = number, width, height, codec
		if known, ok := matroskaCodecs[codec]; ok {
			info.Codec = known
		}
	}
}

func (m *matroskaReader) cuePoints(cues, segment element, track uint64) []cuePoint {
	var points []cuePoint
	m.each(cues, func(point element) bool {
		if point.id != cuePointID {
			return true
		}
		var at uint64
		m.each(point, func(field element) bool {
			switch field.id {
			case cueTimeID:
				at = m.uint(field)
			case cueTrackPosID:
				var number, cluster uint64
				m.each(field, func(position element) bool {
					switch position.id {
					case cueTrackID:
						number = m.uint(position)
					case cueClusterID:
						cluster = m.uint(position)
					}
					return true
				})
				if number == track && at < 1<<62 && cluster < uint64(segment.end-segment.body) { //nolint:gosec // a segment does not end before its body
					points = append(points, cuePoint{int64(at), segment.body + int64(cluster)}) //nolint:gosec // both capped above
				}
			}
			return true
		})
		return true
	})
	return points
}

// cueGap returns, in timestamp units, the longest time between cues, with
// each frame counted as at most maxFrameSeconds. Frames are looked at only in
// a gap long enough to matter.
func (m *matroskaReader) cueGap(points []cuePoint, segment element, track uint64, duration, second float64) float64 {
	longest := 0.0
	for i, point := range points {
		end, stop := duration, segment.end
		if i+1 < len(points) {
			end, stop = float64(points[i+1].time), points[i+1].cluster
		}
		gap := end - float64(point.time)
		if gap <= longest || gap <= second {
			longest = max(longest, gap)
			continue
		}
		longest = max(longest, m.heldTime(point, stop, segment.end, track, end, maxFrameSeconds*second, gap))
	}
	return longest
}

// heldTime adds up the video frames' times from a cue to end, or returns gap
// when the frames cannot be followed.
func (m *matroskaReader) heldTime(from cuePoint, stop, segmentEnd int64, track uint64, end, maxFrame, gap float64) float64 {
	total, last := 0.0, float64(from.time)
	frame := func(at float64) {
		if at > last && at < end {
			total += min(at-last, maxFrame)
			last = at
		}
	}
	// Two cues can share a cluster: then the frames up to end are all in it.
	shared := stop <= from.cluster
	if shared {
		stop = segmentEnd
	}
	for start := from.cluster; start < stop; {
		cluster, ok := m.element(start, stop)
		if ok && cluster.id != clusterID {
			break
		}
		if !ok || cluster.open {
			return gap
		}
		base := 0.0
		block := func(e element) {
			var head [12]byte
			n, _ := m.r.ReadAt(head[:min(int64(len(head)), e.end-e.body)], e.body)
			number, width, ok := vint(head[:n], 8, false)
			if ok && number == track && n >= width+2 {
				frame(base + float64(int16(binary.BigEndian.Uint16(head[width:])))) //nolint:gosec // a signed offset
			}
		}
		m.each(cluster, func(e element) bool {
			switch e.id {
			case clusterTimeID:
				base = float64(m.uint(e))
			case simpleBlockID:
				block(e)
			case blockGroupID:
				m.each(e, func(child element) bool {
					if child.id == blockID {
						block(child)
					}
					return true
				})
			}
			return true
		})
		if m.visits > maxElementVisits {
			return gap
		}
		if shared {
			break
		}
		start = cluster.end
	}
	return total + min(max(end-last, 0), maxFrame)
}
