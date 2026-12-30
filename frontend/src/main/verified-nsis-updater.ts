import { NsisUpdater } from "electron-updater";
import type { DownloadExecutorResult, DownloadExecutorTask } from "electron-updater/out/AppUpdater";
import { newError } from "builder-util-runtime";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";

export class VerifiedNsisUpdater extends NsisUpdater {
  protected override executeDownload(options: DownloadExecutorTask): Promise<DownloadExecutorResult> {
    return super.executeDownload({
      ...options,
      task: async (destination, ...rest) => {
        await options.task(destination, ...rest);
        const hash = createHash("sha512");
        await pipeline(createReadStream(destination), hash);
        if (hash.digest("base64") !== options.fileInfo.info.sha512) {
          throw newError("sha512 checksum mismatch in the downloaded installer", "ERR_CHECKSUM_MISMATCH");
        }
      },
    });
  }
}
