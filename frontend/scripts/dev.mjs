import { spawnSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const exe = process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : process.platform === "win32" ? "electron.exe" : "electron";
const binary = path.resolve("node_modules/electron/dist", exe);
if (!existsSync(binary)) throw new Error("Place the verified Electron runtime under node_modules/electron/dist or use the offline package task.");
if (readFileSync("node_modules/electron/dist/version", "utf8").trim() !== JSON.parse(readFileSync("package.json", "utf8")).devDependencies.electron) throw new Error("Stale Electron runtime. Reinstall dependencies with npm ci --ignore-scripts and run dev:warm.");
const env = Object.fromEntries(["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "USER", "LOGNAME", "SHELL", "USERPROFILE", "SystemRoot", "LOCALAPPDATA", "APPDATA", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "LANG", "AO_DATA_DIR"].filter(key => process.env[key]).map(key => [key, process.env[key]]));
const result = spawnSync(binary, ["."], { stdio: "inherit", env });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
