const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { once } = require("node:events");
const { execFile } = require("node:child_process");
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
	const relay = createRelay(async () => ({ host: "127.0.0.1", port }));
	const localPort = await listen(t, relay);
	const socket = net.connect(localPort, "127.0.0.1");
	socket.end(payload);
	const chunks = [];
	for await (const data of socket) chunks.push(data);
	assert.deepEqual(Buffer.concat(chunks), reply);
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
	const relay = createRelay(async () => ({ host: "127.0.0.1", port }));
	const localPort = await listen(t, relay);
	const { stdout } = await promisify(execFile)("pwsh", [
		"-NoLogo", "-NoProfile", "-File", path.join(__dirname, "browser.ps1"), "upload", "@e1", input,
	], {
		cwd: directory, windowsHide: true,
		env: { ...process.env, RB_URL: `http://127.0.0.1:${localPort}`, RB_TOKEN: token },
	});
	assert.equal(stdout.trim(), "uploaded");
	assert.equal(await fs.readFile(path.join(directory, output), "utf8"), "download");
});
