import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const { version } = JSON.parse(readFileSync("node_modules/electron/package.json", "utf8"));
if (version !== JSON.parse(readFileSync("package.json", "utf8")).devDependencies.electron) throw new Error("Reinstall the pinned Electron dependency with npm ci --ignore-scripts.");
const checksums = JSON.parse(readFileSync("node_modules/electron/checksums.json", "utf8"));
export const electronZipDir = path.resolve(process.env.ELECTRON_ZIP_DIR || "node_modules/electron");
const filename = `electron-v${version}-${process.platform}-${process.arch}.zip`;
export const zip = path.join(electronZipDir, filename);
if (!existsSync(zip)) throw new Error(`Missing ${filename}. Set ELECTRON_ZIP_DIR to a local directory containing the official Electron runtime archive. No download was attempted.`);
const digest = createHash("sha256");
for await (const chunk of createReadStream(zip)) digest.update(chunk);
if (digest.digest("hex") !== checksums[filename]) throw new Error("Electron archive checksum mismatch");
