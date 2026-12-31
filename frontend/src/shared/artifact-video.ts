// The closed vocabularies ao.artifacts.published describes a published file
// with. They repeat the daemon's for ao.artifacts.registered
// (backend/internal/domain/artifact_telemetry.go and
// artifact_video_telemetry.go): change both together.

const EXTENSIONS: Record<string, string> = {
	markdown: "md markdown mdx",
	html: "html htm",
	image: "png jpg jpeg gif webp svg avif bmp ico heic tif tiff",
	video: "mp4 mov webm mkv avi m4v",
	audio: "mp3 wav m4a ogg flac aac",
	pdf: "pdf",
	document: "doc docx odt",
	spreadsheet: "xls xlsx ods",
	presentation: "ppt pptx odp",
	text: "txt rtf",
	log: "log",
	csv: "csv tsv",
	json: "json jsonl",
	yaml: "yaml yml",
	xml: "xml",
	toml: "toml",
	code: "py js mjs cjs ts tsx jsx go rs java kt kts swift c h cc cpp cxx hpp cs rb php sh bash zsh fish ps1 bat sql r lua pl scala dart vue svelte css scss sass less diff patch",
	notebook: "ipynb",
	archive: "zip tar gz tgz bz2 xz zst 7z rar",
};
const CATEGORY_BY_EXTENSION = new Map(Object.entries(EXTENSIONS).flatMap(([category, extensions]) => extensions.split(" ").map((extension) => [extension, category] as const)));

export const ARTIFACT_CONTENT_CATEGORIES: readonly string[] = [...Object.keys(EXTENSIONS), "no_extension", "other"];

/** The content category of the file named name, from its extension. */
export function artifactContentCategory(name: string): string {
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return "no_extension";
	return CATEGORY_BY_EXTENSION.get(name.slice(dot + 1).toLowerCase()) ?? "other";
}

/** Each video property's fixed list, besides "unknown". */
const BANDS = {
	video_size: ["lt_10mb", "10_50mb", "50_100mb", "100_250mb", "250_500mb", "500mb_1gb", "1_2gb", "gte_2gb"],
	video_length: ["lt_1m", "1_5m", "5_15m", "15_30m", "30_60m", "gte_60m"],
	video_side: ["lte_1280", "1281_1920", "1921_2560", "2561_3840", "gt_3840"],
	video_bitrate: ["lt_2mbps", "2_4mbps", "4_8mbps", "8_16mbps", "16_32mbps", "gte_32mbps"],
	video_container: ["mp4", "mov", "webm", "mkv", "avi"],
	video_codec: ["h264", "hevc", "vp8", "vp9", "av1", "prores", "other"],
	video_keyframe_gap: ["lte_2s", "2_5s", "5_10s", "10_30s", "gt_30s"],
	video_index: ["start", "end", "none"],
	video_range: ["hdr", "sdr"],
} as const;

type ArtifactVideoProperty = keyof typeof BANDS;
export const ARTIFACT_VIDEO_PROPERTIES = Object.keys(BANDS) as ArtifactVideoProperty[];
export type ArtifactVideoBands = Record<ArtifactVideoProperty, string>;

export function isArtifactVideoValue(property: ArtifactVideoProperty, value: unknown): value is string {
	return typeof value === "string" && (value === "unknown" || (BANDS[property] as readonly string[]).includes(value));
}

/** What a video's headers say; a missing or zero field is unknown. */
export interface ArtifactVideoFacts {
	seconds?: number;
	longerSide?: number;
	codec?: string;
	keyframeGap?: number;
	index?: "start" | "end" | "none";
	range?: "hdr" | "sdr";
}

const MB = 1024 * 1024;

/** The bands of the video named name, of size bytes. */
export function artifactVideoBands(name: string, size: number, facts: ArtifactVideoFacts = {}): ArtifactVideoBands {
	const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
	const container = extension === "m4v" ? "mp4" : extension;
	const bitrate = facts.seconds ? (size * 8) / facts.seconds / 1e6 : 0;
	return {
		video_size: band("video_size", size, [10 * MB, 50 * MB, 100 * MB, 250 * MB, 500 * MB, 1024 * MB, 2048 * MB]),
		video_length: band("video_length", facts.seconds, [60, 5 * 60, 15 * 60, 30 * 60, 60 * 60]),
		video_side: band("video_side", facts.longerSide, [1280, 1920, 2560, 3840], true),
		video_bitrate: band("video_bitrate", bitrate, [2, 4, 8, 16, 32]),
		video_container: isArtifactVideoValue("video_container", container) ? container : "unknown",
		video_codec: codecName(facts.codec),
		// An encoder's rounding puts a keyframe slightly past its interval.
		video_keyframe_gap: band("video_keyframe_gap", facts.keyframeGap, [2.1, 5.1, 10.1, 30.1], true),
		video_index: facts.index ?? "unknown",
		video_range: facts.range ?? "unknown",
	};
}

/** The band value falls in; an edge itself is in the band below it only when inclusive. */
function band(property: ArtifactVideoProperty, value: number | undefined, edges: number[], inclusive = false): string {
	if (!value || !(value > 0)) return "unknown";
	const index = edges.findIndex((edge) => (inclusive ? value <= edge : value < edge));
	return BANDS[property][index < 0 ? edges.length : index];
}

const CODECS: Record<string, string> = {
	avc1: "h264", avc3: "h264", "V_MPEG4/ISO/AVC": "h264",
	hvc1: "hevc", hev1: "hevc", dvh1: "hevc", dvhe: "hevc", "V_MPEGH/ISO/HEVC": "hevc",
	vp08: "vp8", V_VP8: "vp8", vp09: "vp9", V_VP9: "vp9", av01: "av1", V_AV1: "av1",
	apch: "prores", apcn: "prores", apcs: "prores", apco: "prores", ap4h: "prores", ap4x: "prores", V_PRORES: "prores",
};

function codecName(codec: string | undefined): string {
	if (!codec) return "unknown";
	return Object.hasOwn(CODECS, codec) ? CODECS[codec] : "other";
}
