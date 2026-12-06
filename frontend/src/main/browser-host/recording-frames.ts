import { nativeImage } from "electron";

import { bgraToRgba, type DecodedFrame } from "./recording-gif";
import { browserError } from "./utils";

// Decodes a screencast JPEG to RGBA at exactly width x height.
export function decodeRecordingFrame(jpeg: Buffer, width: number, height: number): DecodedFrame {
  let image = nativeImage.createFromBuffer(jpeg);
  const size = image.getSize();
  if (size.width !== width || size.height !== height) image = image.resize({ width, height, quality: "good" });
  const out = image.getSize();
  if (out.width !== width || out.height !== height)
    throw browserError("BROWSER_RECORD_FRAME_INVALID", "A recorded frame could not be decoded");
  return { rgba: bgraToRgba(image.toBitmap()), width, height };
}
