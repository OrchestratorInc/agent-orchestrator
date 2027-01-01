import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const frontendRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function buildHostBundle({ source = frontendRoot, output = join(source, "dist-host"), platform = process.platform, arch = process.arch } = {}) {
	if (platform !== "darwin" && platform !== "linux" && platform !== "win32") throw new Error(`Unsupported headless host platform: ${platform}`);
	const windows = platform === "win32";
	const exe = windows ? ".exe" : "";
	const daemon = join(source, "daemon", `ao${exe}`);
	const chatHost = join(source, "daemon", `ao-chat-host${exe}`);
	const mcp = join(source, "daemon", `ao-mcp${exe}`);
	const acpRuntime = join(source, "resources", "acp-runtime");
	const node = join(acpRuntime, "node", windows ? "node.exe" : "bin/node");
	const adapter = join(acpRuntime, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js");
	for (const file of [daemon, chatHost, mcp, node, adapter]) {
		if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`Headless bundle requires ${file}`);
	}

	mkdirSync(output, { recursive: true });
	const staging = mkdtempSync(join(output, ".ao-host-"));
	const target = windows ? "windows" : platform;
	const archive = join(output, `ao-host-${target}-${arch}.${windows ? "zip" : "tar.gz"}`);
	try {
		const resources = join(staging, "resources");
		mkdirSync(join(resources, "daemon"), { recursive: true });
		cpSync(daemon, join(resources, "daemon", `ao${exe}`));
		cpSync(chatHost, join(resources, "daemon", `ao-chat-host${exe}`));
		cpSync(mcp, join(resources, "daemon", `ao-mcp${exe}`));
		cpSync(acpRuntime, join(resources, "acp-runtime"), { recursive: true, verbatimSymlinks: true });
		if (windows) {
			// Windows unpacks a .zip with Expand-Archive, and PowerShell writes one with no extra tools.
			// CreateFromDirectory refuses an existing archive, so a rebuild replaces it.
			rmSync(archive, { force: true });
			const quote = (path) => path.replaceAll("'", "''");
			execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
				`Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${quote(staging)}', '${quote(archive)}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`], { stdio: "inherit" });
		} else {
			for (const file of ["daemon/ao", "daemon/ao-chat-host", "daemon/ao-mcp", "acp-runtime/node/bin/node"]) chmodSync(join(resources, file), 0o755);
			const temporary = join(staging, "host.tar.gz");
			execFileSync("tar", ["-czf", temporary, "-C", staging, "resources"], { stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
			renameSync(temporary, archive);
		}
		return archive;
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	console.log(buildHostBundle());
}
