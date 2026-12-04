import { describe, expect, it } from "vitest";

import { bgraToRgba, encodeRecording, type DecodeFrame, type RecordedFrame } from "./recording-gif";

// A "JPEG" here is one byte: the gray level the fake decoder paints.
const frame = (level: number, at: number, hidden = false): RecordedFrame => ({ jpeg: Buffer.from([level]), at, hidden });

const decoded: Array<{ width: number; height: number }> = [];
const decode: DecodeFrame = (jpeg, width, height) => {
  decoded.push({ width, height });
  const rgba = new Uint8Array(width * height * 4);
  for (let offset = 0; offset < rgba.length; offset += 4) rgba.set([jpeg[0], jpeg[0], jpeg[0], 255], offset);
  return { rgba, width, height };
};
const size = () => ({ width: 200, height: 100 });
const noYield = async () => undefined;

// Graphic control extensions, one per frame: their delays in hundredths.
function frameDelays(gif: Uint8Array): number[] {
  const delays: number[] = [];
  for (let i = 0; i + 5 < gif.length; i++)
    if (gif[i] === 0x21 && gif[i + 1] === 0xf9 && gif[i + 2] === 0x04) delays.push(gif[i + 4] | (gif[i + 5] << 8));
  return delays;
}

describe("encodeRecording", () => {
  it("writes a looping GIF with one frame per kept frame, timed by the gap to the next", async () => {
    const result = await encodeRecording([frame(10, 0), frame(200, 500), frame(90, 600)], {
      maxWidth: 960,
      maxBytes: 8 << 20,
      endAt: 2_600,
      decode,
      size,
      yieldToLoop: noYield,
    });
    const header = Buffer.from(result.data.subarray(0, 6)).toString("ascii");
    expect(header).toBe("GIF89a");
    expect(Buffer.from(result.data).includes(Buffer.from("NETSCAPE2.0"))).toBe(true);
    expect(result).toMatchObject({ width: 200, height: 100, frames: 3, redactedFrames: 0 });
    // The last frame was held 2 s, the cap.
    expect(frameDelays(result.data)).toEqual([50, 10, 200]);
    expect(result.data.at(-1)).toBe(0x3b);
  });

  it("holds a frame of an idle page at most two seconds", async () => {
    const result = await encodeRecording([frame(10, 0), frame(200, 9_000), frame(90, 9_100)], {
      maxWidth: 960, maxBytes: 8 << 20, endAt: 60_000, decode, size, yieldToLoop: noYield,
    });
    expect(frameDelays(result.data)).toEqual([200, 10, 200]);
  });

  it("scales to the width cap", async () => {
    decoded.length = 0;
    const result = await encodeRecording([frame(10, 0)], { maxWidth: 100, maxBytes: 8 << 20, endAt: 100, decode, size, yieldToLoop: noYield });
    expect(result).toMatchObject({ width: 100, height: 50 });
    expect(decoded.every((d) => d.width === 100 && d.height === 50)).toBe(true);
  });

  it("never decodes a hidden frame and counts it", async () => {
    decoded.length = 0;
    const result = await encodeRecording([frame(10, 0), frame(250, 100, true), frame(30, 200)], {
      maxWidth: 960, maxBytes: 8 << 20, endAt: 300, decode, size, yieldToLoop: noYield,
    });
    expect(result.redactedFrames).toBe(1);
    // Two for the palette sample, two to write: none for the hidden frame.
    expect(decoded).toHaveLength(4);
  });

  it("retries smaller, then refuses a GIF over the size cap", async () => {
    const frames = Array.from({ length: 6 }, (_, i) => frame(i * 40, i * 100));
    const small = await encodeRecording(frames, { maxWidth: 960, maxBytes: 8 << 20, endAt: 700, decode, size, yieldToLoop: noYield });
    const retried = await encodeRecording(frames, {
      maxWidth: 960, maxBytes: small.data.byteLength - 1, endAt: 700, decode, size, yieldToLoop: noYield,
    });
    expect(retried).toMatchObject({ width: 150, height: 75, frames: 4 });
    await expect(
      encodeRecording(frames, { maxWidth: 960, maxBytes: 10, endAt: 700, decode, size, yieldToLoop: noYield }),
    ).rejects.toMatchObject({ code: "BROWSER_RECORD_TOO_LARGE" });
  });

  it("refuses an empty recording", async () => {
    await expect(
      encodeRecording([], { maxWidth: 960, maxBytes: 8 << 20, endAt: 0, decode, size, yieldToLoop: noYield }),
    ).rejects.toMatchObject({ code: "BROWSER_RECORD_EMPTY" });
  });
});

describe("bgraToRgba", () => {
  it("swaps red and blue and makes pixels opaque", () => {
    expect([...bgraToRgba(new Uint8Array([1, 2, 3, 0, 9, 8, 7, 4]))]).toEqual([3, 2, 1, 255, 7, 8, 9, 255]);
  });
});
