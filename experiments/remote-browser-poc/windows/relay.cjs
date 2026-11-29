// Keep the browser behind Windows loopback. Each Docker exec carries one TCP
// connection on its attached binary stdin/stdout, including WebSocket upgrades.
const net = require("node:net");
const { spawn } = require("node:child_process");
const { setTimeout: sleep } = require("node:timers/promises");

function createRelay(id, start = spawn, onFailure = () => {}) {
	if (!/^[0-9a-f]{64}$/.test(id)) throw new Error("Expected a Docker container ID.");
	const active = new Set();
	const server = net.createServer({ allowHalfOpen: true }, (client) => {
		const bridge = start("docker.exe", [
			"exec", "-i", "--user", "ContainerUser", id, "C:\\rbpoc\\rbbridge.exe",
		], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
		const abort = () => {
			client.destroy();
			bridge.stdin.destroy();
			if (!bridge.killed && bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
		};
		active.add(abort);
		client.on("error", abort);
		client.once("close", () => {
			active.delete(abort);
			abort();
		});
		// A FIN can mean a complete request followed by a lengthy response. Reap
		// an abandoned exec only if the half-closed connection then stays idle.
		client.once("end", () => client.setTimeout(60000, abort));
		bridge.on("error", (err) => {
			onFailure(err.code === "ENOENT" ? "docker.exe was not found" : "docker.exe failed to start");
			abort();
		});
		bridge.stdin.on("error", (err) => {
			// Docker may finish reading before its final response drains to stdout.
			if (err.code !== "EPIPE") abort();
		});
		bridge.stdout.on("error", abort);
		bridge.once("close", (code) => {
			if (code === 0) {
				client.destroySoon();
			} else if (!client.destroyed) {
				onFailure(Number.isInteger(code) ? `docker exec exited with status ${code}` : "docker exec was interrupted");
				client.destroy();
			}
		});
		client.pipe(bridge.stdin);
		bridge.stdout.pipe(client, { end: false });
	});
	function stop() {
		server.close();
		for (const abort of active) abort();
	}
	return { server, stop };
}

async function run(id, port) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Expected a TCP port.");
	let transportFailure;
	const { server, stop } = createRelay(id, spawn, (reason) => { transportFailure = reason; });
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", resolve);
	});
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	const url = `http://127.0.0.1:${port}`;
	let lastProbe = "no HTTP response";
	const deadline = Date.now() + 60000;
	while (server.listening && Date.now() < deadline) {
		try {
			const response = await fetch(`${url}/stats`, {
				headers: { Authorization: `Bearer ${process.env.RB_TOKEN}` },
				signal: AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now()))), redirect: "error",
			});
			lastProbe = `HTTP ${response.status}`;
			if (response.ok && Array.isArray((await response.json()).tabs)) {
				console.log(`Browser ready on ${url}. Press Ctrl+C to stop.`);
				return;
			}
			await response.body?.cancel().catch(() => {});
		} catch { /* Chromium or its exec may still be starting. */ }
		await sleep(500);
	}
	if (server.listening) {
		stop();
		throw new Error(`Browser readiness timed out after 60 seconds (${[lastProbe, transportFailure].filter(Boolean).join(", ")}).`);
	}
}

module.exports = { createRelay };
if (require.main === module) {
	run(process.argv[2], Number(process.argv[3])).catch((err) => {
		console.error(err.message);
		process.exitCode = 1;
	});
}
