package domain

import "slices"

const artifactVideoUnknown = "unknown"

// artifactVideoBands lists each video property's values besides unknown.
// frontend/src/renderer/lib/artifact-telemetry.ts repeats video_size.
var artifactVideoBands = map[string][]string{
	"video_size":    {"lt_10mb", "10_50mb", "50_100mb", "100_250mb", "250_500mb", "500mb_1gb", "1_2gb", "gte_2gb"},
	"video_length":  {"lt_1m", "1_5m", "5_15m", "15_30m", "30_60m", "gte_60m"},
	"video_side":    {"lte_1280", "1281_1920", "1921_2560", "2561_3840", "gt_3840"},
	"video_bitrate": {"lt_2mbps", "2_4mbps", "4_8mbps", "8_16mbps", "16_32mbps", "gte_32mbps"},
}

// ArtifactVideoBands is a video's size, length, longer side and bitrate for
// telemetry, each from a fixed list.
type ArtifactVideoBands struct{ Size, Length, Side, Bitrate string }

// NewArtifactVideoBands bands a video's measures; a zero one is unknown.
func NewArtifactVideoBands(size int64, seconds float64, longerSide int) ArtifactVideoBands {
	const mb = 1024 * 1024
	bitrate := 0.0
	if seconds > 0 {
		bitrate = float64(size) * 8 / seconds / 1e6
	}
	return ArtifactVideoBands{
		Size:    artifactVideoBand("video_size", float64(size), 10*mb, 50*mb, 100*mb, 250*mb, 500*mb, 1024*mb, 2048*mb),
		Length:  artifactVideoBand("video_length", seconds, 60, 300, 900, 1800, 3600),
		Side:    artifactVideoBand("video_side", float64(longerSide), 1281, 1921, 2561, 3841),
		Bitrate: artifactVideoBand("video_bitrate", bitrate, 2, 4, 8, 16, 32),
	}
}

// artifactVideoBand is the band of key that value is in; starts are where each band after the first begins.
func artifactVideoBand(key string, value float64, starts ...float64) string {
	if value <= 0 {
		return artifactVideoUnknown
	}
	index := slices.IndexFunc(starts, func(start float64) bool { return value < start })
	if index < 0 {
		index = len(starts)
	}
	return artifactVideoBands[key][index]
}

// ValidArtifactVideoBand reports whether value is one of the bands of key.
func ValidArtifactVideoBand(key, value string) bool {
	return value == artifactVideoUnknown || slices.Contains(artifactVideoBands[key], value)
}
