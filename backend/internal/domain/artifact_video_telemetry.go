package domain

import (
	"path"
	"slices"
	"strings"
)

// ArtifactVideoUnknown is every video band's value when the headers do not say.
const ArtifactVideoUnknown = "unknown"

// artifactVideoBands is the closed vocabulary of each video property besides
// ArtifactVideoUnknown. frontend/src/shared/artifact-video.ts repeats it.
var artifactVideoBands = map[string][]string{
	"video_size":         {"lt_10mb", "10_50mb", "50_100mb", "100_250mb", "250_500mb", "500mb_1gb", "1_2gb", "gte_2gb"},
	"video_length":       {"lt_1m", "1_5m", "5_15m", "15_30m", "30_60m", "gte_60m"},
	"video_side":         {"lte_1280", "1281_1920", "1921_2560", "2561_3840", "gt_3840"},
	"video_bitrate":      {"lt_2mbps", "2_4mbps", "4_8mbps", "8_16mbps", "16_32mbps", "gte_32mbps"},
	"video_container":    {"mp4", "mov", "webm", "mkv", "avi"},
	"video_codec":        {"h264", "hevc", "vp8", "vp9", "av1", "prores", "other"},
	"video_keyframe_gap": {"lte_2s", "2_5s", "5_10s", "10_30s", "gt_30s"},
	"video_index":        {"start", "end", "none"},
	"video_range":        {"hdr", "sdr"},
}

// ArtifactVideoFacts is what a video's headers say. A zero field is unknown.
type ArtifactVideoFacts struct {
	Seconds     float64
	LongerSide  int
	Codec       string
	KeyframeGap float64
	Index       string
	Range       string
}

// ArtifactVideoBands is one video's telemetry, every field in a fixed list.
type ArtifactVideoBands struct {
	Size, Length, Side, Bitrate, Container, Codec, KeyframeGap, Index, Range string
}

// NewArtifactVideoBands bands the video at artifactPath, of size bytes.
func NewArtifactVideoBands(artifactPath string, size int64, facts ArtifactVideoFacts) ArtifactVideoBands {
	const mb = 1024 * 1024
	bitrate := 0.0
	if facts.Seconds > 0 {
		bitrate = float64(size) * 8 / facts.Seconds / 1e6
	}
	return ArtifactVideoBands{
		Size:      bandBelow("video_size", float64(size), 10*mb, 50*mb, 100*mb, 250*mb, 500*mb, 1024*mb, 2048*mb),
		Length:    bandBelow("video_length", facts.Seconds, 60, 5*60, 15*60, 30*60, 60*60),
		Side:      bandUpTo("video_side", float64(facts.LongerSide), 1280, 1920, 2560, 3840),
		Bitrate:   bandBelow("video_bitrate", bitrate, 2, 4, 8, 16, 32),
		Container: artifactVideoContainer(artifactPath),
		Codec:     artifactVideoCodec(facts.Codec),
		// An encoder's rounding puts a keyframe slightly past its interval.
		KeyframeGap: bandUpTo("video_keyframe_gap", facts.KeyframeGap, 2.1, 5.1, 10.1, 30.1),
		Index:       knownArtifactVideoValue("video_index", facts.Index),
		Range:       knownArtifactVideoValue("video_range", facts.Range),
	}
}

// Properties is the bands by telemetry property.
func (b ArtifactVideoBands) Properties() map[string]string {
	return map[string]string{
		"video_size": b.Size, "video_length": b.Length, "video_side": b.Side, "video_bitrate": b.Bitrate,
		"video_container": b.Container, "video_codec": b.Codec, "video_keyframe_gap": b.KeyframeGap,
		"video_index": b.Index, "video_range": b.Range,
	}
}

// ValidArtifactVideoValue reports whether value is in the fixed list of the video property key.
func ValidArtifactVideoValue(key, value string) bool {
	bands, ok := artifactVideoBands[key]
	return ok && (value == ArtifactVideoUnknown || slices.Contains(bands, value))
}

func bandBelow(key string, value float64, edges ...float64) string {
	return artifactVideoBand(key, value, edges, func(edge float64) bool { return value < edge })
}

func bandUpTo(key string, value float64, edges ...float64) string {
	return artifactVideoBand(key, value, edges, func(edge float64) bool { return value <= edge })
}

func artifactVideoBand(key string, value float64, edges []float64, within func(edge float64) bool) string {
	if value <= 0 {
		return ArtifactVideoUnknown
	}
	bands := artifactVideoBands[key]
	if i := slices.IndexFunc(edges, within); i >= 0 {
		return bands[i]
	}
	return bands[len(edges)]
}

func knownArtifactVideoValue(key, value string) string {
	if ValidArtifactVideoValue(key, value) {
		return value
	}
	return ArtifactVideoUnknown
}

func artifactVideoContainer(artifactPath string) string {
	extension := strings.TrimPrefix(strings.ToLower(path.Ext(artifactPath)), ".")
	if extension == "m4v" {
		extension = "mp4"
	}
	return knownArtifactVideoValue("video_container", extension)
}

func artifactVideoCodec(codec string) string {
	switch codec {
	case "":
		return ArtifactVideoUnknown
	case "hvc1", "hev1", "dvh1", "dvhe", "V_MPEGH/ISO/HEVC":
		return "hevc"
	case "apch", "apcn", "apcs", "apco", "ap4h", "ap4x", "V_PRORES":
		return "prores"
	case "h264", "vp8", "vp9", "av1":
		return codec
	}
	return "other"
}
