const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createRelay } = require("./relay.cjs");

async function listen(t, server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => new Promise((resolve) => server.close(resolve)));
	return server.address().port;
}

// Exercise real pipes and a child process without requiring a Docker daemon.
const containerID = "a".repeat(64);
const fixtureProgram = `
	const net = require("node:net");
	const backend = net.connect(Number(process.argv[1]), "127.0.0.1");
	backend.on("error", () => process.exit(2));
	process.stderr.write("fixture diagnostics must not enter the byte stream");
	process.stdin.pipe(backend);
	backend.pipe(process.stdout, { end: false });
	backend.on("end", () => process.stdout.end(() => process.exit(0)));
`;

function fixtureRelay(port, onSpawn = () => {}) {
	return createRelay(containerID, (exe, args, options) => {
		assert.equal(exe, "docker.exe");
		assert.deepEqual(args, ["exec", "-i", "--user", "ContainerUser", containerID, "C:\\rbpoc\\rbbridge.exe"]);
		assert.deepEqual(options.stdio, ["pipe", "pipe", "ignore"]);
		const child = spawn(process.execPath, ["-e", fixtureProgram, String(port)], options);
		onSpawn(child);
		return child;
	});
}

async function listenRelay(t, relay) {
	const port = await listen(t, relay.server);
	t.after(relay.stop);
	return port;
}

test("relay carries a complete response after a client half-close", async (t) => {
	const payload = randomBytes(1024 * 1024);
	const reply = randomBytes(2 * 1024 * 1024);
	const backend = net.createServer({ allowHalfOpen: true }, (socket) => {
		const chunks = [];
		socket.on("data", (data) => chunks.push(data));
		socket.on("end", () => {
			assert.deepEqual(Buffer.concat(chunks), payload);
			socket.end(reply);
		});
	});
	const port = await listen(t, backend);
	const relay = fixtureRelay(port);
	const localPort = await listenRelay(t, relay);
	const socket = net.connect(localPort, "127.0.0.1");
	socket.end(payload);
	const chunks = [];
	for await (const data of socket) chunks.push(data);
	assert.deepEqual(Buffer.concat(chunks), reply);
});

test("relay carries bidirectional bytes until an abrupt viewer disconnect or shutdown", { timeout: 10000 }, async (t) => {
	const backend = net.createServer((socket) => {
		socket.on("error", () => {});
		socket.pipe(socket);
	});
	const port = await listen(t, backend);
	let child;
	const relay = fixtureRelay(port, (process) => { child = process; });
	const endpoint = await listenRelay(t, relay);
	for (const action of ["disconnect", "shutdown"]) {
		const socket = net.connect(endpoint, "127.0.0.1");
		socket.on("error", () => {});
		const socketClosed = new Promise((resolve) => socket.once("close", resolve));
		await once(socket, "connect");
		for (const message of [Buffer.from([16, 17, 0, 255]), randomBytes(64)]) {
			socket.write(message);
			let echoed;
			while ((echoed = socket.read(message.length)) === null) await once(socket, "readable");
			assert.deepEqual(echoed, message);
		}
		const closed = once(child, "close");
		if (action === "disconnect") socket.resetAndDestroy();
		else relay.stop();
		await Promise.all([closed, socketClosed]);
		assert.ok(child.killed);
	}
});

test("a missing docker executable closes the socket and reports only the startup failure", { timeout: 5000 }, async (t) => {
	let reason;
	const relay = createRelay(containerID, (_exe, _args, options) => {
		return spawn(path.join(os.tmpdir(), randomBytes(16).toString("hex") + ".exe"), [], options);
	}, (failure) => { reason = failure; });
	const port = await listenRelay(t, relay);
	const socket = net.connect(port, "127.0.0.1");
	socket.on("error", () => {});
	await new Promise((resolve) => socket.once("close", resolve));
	assert.equal(reason, "docker.exe was not found");
});

test("browser.ps1 sends the bearer, arguments and files through the relay", {
	skip: process.platform !== "win32", timeout: 30000,
}, async (t) => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rbpoc-client-"));
	const input = "document with spaces.txt";
	const output = "result.txt";
	t.after(async () => {
		await fs.rm(path.join(directory, input), { force: true });
		await fs.rm(path.join(directory, output), { force: true });
		await fs.rmdir(directory);
	});
	const token = randomBytes(32).toString("hex");
	await fs.writeFile(path.join(directory, input), "test upload");
	const backend = http.createServer(async (req, res) => {
		assert.equal(req.method, "POST");
		assert.equal(req.url, "/agent");
		assert.equal(req.headers.authorization, "Bearer " + token);
		const chunks = [];
		for await (const data of req) chunks.push(data);
		const body = JSON.parse(Buffer.concat(chunks));
		assert.deepEqual(body.args, ["upload", "@e1", input]);
		assert.deepEqual(body.files, { [input]: Buffer.from("test upload").toString("base64") });
		res.setHeader("Connection", "close");
		res.end(JSON.stringify({ output: "uploaded", files: { [output]: Buffer.from("download").toString("base64") } }));
	});
	const port = await listen(t, backend);
	const relay = fixtureRelay(port);
	const localPort = await listenRelay(t, relay);
	const { stdout } = await promisify(execFile)("pwsh", [
		"-NoLogo", "-NoProfile", "-File", path.join(__dirname, "browser.ps1"), "upload", "@e1", input,
	], {
		cwd: directory, windowsHide: true,
		env: { ...process.env, RB_URL: `http://127.0.0.1:${localPort}`, RB_TOKEN: token },
	});
	assert.equal(stdout.trim(), "uploaded");
	assert.equal(await fs.readFile(path.join(directory, output), "utf8"), "download");
});
