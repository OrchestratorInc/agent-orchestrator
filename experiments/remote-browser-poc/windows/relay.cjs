// Windows NAT cannot publish to a specific host IP. Forward TCP so both the
// HTTP viewer and its WebSocket use the same host-only endpoint.
const net = require("node:net");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: sleep } = require("node:timers/promises");
const exec = promisify(execFile);

async function containerAddress(id) {
	const { stdout } = await exec("docker.exe", [
		"inspect", "--format",
		'{{if .State.Running}}{{(index .NetworkSettings.Networks "nat").IPAddress}}{{end}}',
		id,
	], { windowsHide: true, timeout: 3000 });
	const ip = stdout.trim();
	if (!net.isIPv4(ip) || ip === "0.0.0.0") throw new Error("The container has no running Windows NAT endpoint.");
	return { host: ip, port: 8080 };
}

function createRelay(resolveBackend) {
	return net.createServer({ allowHalfOpen: true }, (client) => {
		client.on("error", () => client.destroy());
		// A Docker restart can assign another IP. Only resolve the immutable ID
		// created by our launcher, including for long-lived viewer connections.
		resolveBackend().then((address) => {
			if (client.destroyed) return;
			const upstream = net.connect({ ...address, allowHalfOpen: true });
			upstream.on("error", () => { upstream.destroy(); client.destroy(); });
			client.on("close", () => { if (!upstream.writableEnded) upstream.destroy(); });
			upstream.on("close", () => { if (!client.writableEnded) client.destroy(); });
			client.pipe(upstream).pipe(client);
		}).catch(() => client.destroy());
	});
}

async function run(id, port) {
	if (!/^[0-9a-f]{64}$/.test(id) || !Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("Expected a Docker container ID and TCP port.");
	}
	const relay = createRelay(() => containerAddress(id));
	await new Promise((resolve, reject) => {
		relay.once("error", reject);
		relay.listen(port, "127.0.0.1", resolve);
	});
	const url = `http://127.0.0.1:${port}`;
	const deadline = Date.now() + 60000;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(`${url}/stats`, {
				headers: { Authorization: `Bearer ${process.env.RB_TOKEN}` },
				signal: AbortSignal.timeout(3000), redirect: "error",
			});
			if (response.ok && Array.isArray((await response.json()).tabs)) {
				console.log(`Browser ready on ${url}. Press Ctrl+C to stop.`);
				return;
			}
		} catch { /* Chromium may still be starting. */ }
		await sleep(500);
	}
	throw new Error("The browser did not return authenticated stats within 60 seconds.");
}

module.exports = { createRelay };
if (require.main === module) {
	run(process.argv[2], Number(process.argv[3])).catch((err) => {
		console.error(err.message);
		process.exit(1);
	});
}
