import { applyPalette, GIFEncoder, quantize } from "gifenc";

import { browserError } from "./utils";

// Turns a recording's JPEG frames into one looping GIF. It runs in the main
// process, one frame at a time with a yield after each, so it never holds more
// than one decoded frame and never blocks the event loop for long: a single
// palette for the whole recording (sampled from a spread of frames) keeps each
// frame's work to one palette lookup per pixel.

export type RecordedFrame = { jpeg: Buffer; at: number; hidden: boolean };

export type DecodedFrame = { rgba: Uint8Array; width: number; height: number };

// Decodes a JPEG to RGBA at exactly width x height.
export type DecodeFrame = (jpeg: Buffer, width: number, height: number) => DecodedFrame;

// Reads a JPEG's size without decoding it.
export type FrameSize = (jpeg: Buffer) => { width: number; height: number };

export type EncodedRecording = {
  data: Uint8Array;
  width: number;
  height: number;
  frames: number;
  redactedFrames: number;
};

export type EncodeOptions = {
  maxWidth: number;
  maxBytes: number;
  endAt: number;
  decode: DecodeFrame;
  size: FrameSize;
  yieldToLoop?: () => Promise<void>;
};

const MIN_DELAY_MS = 20;
// A page that sat still (an agent thinking) holds its frame at most this
// long, so a GIF shows the flow rather than the waiting.
export const MAX_FRAME_HOLD_MS = 2_000;
const PALETTE_SAMPLE_FRAMES = 12;
const PALETTE_PIXEL_STRIDE = 7;
const HIDDEN_GRAY = 0x6b;

const defaultYield = () => new Promise<void>((resolve) => setImmediate(resolve));

export async function encodeRecording(frames: readonly RecordedFrame[], options: EncodeOptions): Promise<EncodedRecording> {
  if (!frames.length) throw browserError("BROWSER_RECORD_EMPTY", "The recording captured no frames");
  const first = options.size(frames[0].jpeg);
  const scale = Math.min(1, options.maxWidth / first.width);
  let width = Math.max(1, Math.round(first.width * scale));
  let height = Math.max(1, Math.round(first.height * scale));
  let kept = frames;
  let encoded = await encodeFrames(kept, width, height, options);
  // Too big: once more at three quarters the size and half the frames.
  if (encoded.data.byteLength > options.maxBytes) {
    width = Math.max(1, Math.round(width * 0.75));
    height = Math.max(1, Math.round(height * 0.75));
    kept = frames.filter((_, index) => index % 2 === 0 || index === frames.length - 1);
    encoded = await encodeFrames(kept, width, height, options);
  }
  if (encoded.data.byteLength > options.maxBytes)
    throw browserError(
      "BROWSER_RECORD_TOO_LARGE",
      `The recording is ${encoded.data.byteLength} bytes as a GIF, over the ${options.maxBytes}-byte limit. Record a shorter flow or a smaller --width.`,
    );
  return encoded;
}

async function encodeFrames(
  frames: readonly RecordedFrame[],
  width: number,
  height: number,
  options: EncodeOptions,
): Promise<EncodedRecording> {
  const yieldToLoop = options.yieldToLoop ?? defaultYield;
  const palette = await samplePalette(frames, width, height, options.decode, yieldToLoop);
  const hidden = hiddenFrame(width, height);
  const gif = GIFEncoder();
  let redactedFrames = 0;
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index];
    const next = index + 1 < frames.length ? frames[index + 1].at : options.endAt;
    const delay = Math.min(MAX_FRAME_HOLD_MS, Math.max(MIN_DELAY_MS, Math.round(next - frame.at)));
    let rgba: Uint8Array;
    if (frame.hidden) {
      redactedFrames++;
      rgba = hidden;
    } else {
      rgba = options.decode(frame.jpeg, width, height).rgba;
    }
    const indexed = applyPalette(rgba, palette, "rgb444");
    gif.writeFrame(indexed, width, height, index === 0 ? { palette, delay, repeat: 0 } : { delay });
    await yieldToLoop();
  }
  gif.finish();
  return { data: gif.bytes(), width, height, frames: frames.length, redactedFrames };
}

// One palette from every few pixels of a spread of visible frames, plus the
// gray used for hidden frames.
async function samplePalette(
  frames: readonly RecordedFrame[],
  width: number,
  height: number,
  decode: DecodeFrame,
  yieldToLoop: () => Promise<void>,
): Promise<number[][]> {
  const visible = frames.filter((frame) => !frame.hidden);
  const step = Math.max(1, Math.floor(visible.length / PALETTE_SAMPLE_FRAMES));
  const picked = visible.filter((_, index) => index % step === 0).slice(0, PALETTE_SAMPLE_FRAMES);
  const pixelsPerFrame = Math.ceil((width * height) / PALETTE_PIXEL_STRIDE);
  const sample = new Uint8Array((picked.length * pixelsPerFrame + 1) * 4);
  let offset = 0;
  for (const frame of picked) {
    const { rgba } = decode(frame.jpeg, width, height);
    for (let pixel = 0; pixel < width * height; pixel += PALETTE_PIXEL_STRIDE) {
      sample.set(rgba.subarray(pixel * 4, pixel * 4 + 4), offset);
      offset += 4;
    }
    await yieldToLoop();
  }
  sample.set([HIDDEN_GRAY, HIDDEN_GRAY, HIDDEN_GRAY, 255], offset);
  offset += 4;
  return quantize(sample.subarray(0, offset), 256, { format: "rgb444" });
}

function hiddenFrame(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) {
    rgba[offset] = HIDDEN_GRAY;
    rgba[offset + 1] = HIDDEN_GRAY;
    rgba[offset + 2] = HIDDEN_GRAY;
    rgba[offset + 3] = 255;
  }
  return rgba;
}

// Chromium's bitmaps are BGRA; frames are opaque.
export function bgraToRgba(bgra: Uint8Array): Uint8Array {
  const rgba = new Uint8Array(bgra.length);
  for (let offset = 0; offset + 3 < bgra.length; offset += 4) {
    rgba[offset] = bgra[offset + 2];
    rgba[offset + 1] = bgra[offset + 1];
    rgba[offset + 2] = bgra[offset];
    rgba[offset + 3] = 255;
  }
  return rgba;
}
