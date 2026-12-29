import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const output = fileURLToPath(new URL("../ao-usage.exe", import.meta.url));
execFileSync("go", ["build", "-trimpath", "-o", output, "./cmd/ao-usage"], {
	cwd: new URL("../../backend/", import.meta.url),
	stdio: "inherit",
	windowsHide: true,
});
