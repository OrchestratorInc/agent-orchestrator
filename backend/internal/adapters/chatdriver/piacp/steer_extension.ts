// agent-orchestrator: managed pi steering extension (do not edit)
// AO Chat steers Pi through this file (see steer.go) and gives it AO's browser
// tools (see browser.go). It does nothing unless AO_PI_STEER_DIR or
// AO_PI_BROWSER_FILE is set, so any other pi started in this workspace is
// unaffected.
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

const STEER_SESSIONS = Symbol.for("ao.pi.steer.sessions");
// A steer longer than this is refused rather than buffered without end.
const MAX_REQUEST_CHARS = 8 * 1024 * 1024;

// steerSessions returns this process's registry of steerable Pi sessions, or
// undefined when AO didn't start it. Pi runs every session of an AO session in
// one process and loads this file once per Pi session, so the first load
// starts the one socket and later loads share the registry.
//
// The folder is taken out of the environment on the first load, so a pi that
// the agent or its tools start from here neither opens nor takes over the
// session's socket.
function steerSessions() {
  if (globalThis[STEER_SESSIONS]) return globalThis[STEER_SESSIONS];
  const dir = process.env.AO_PI_STEER_DIR ?? "";
  delete process.env.AO_PI_STEER_DIR;
  if (!dir || process.platform === "win32") return undefined;
  const sessions = new Map();
  globalThis[STEER_SESSIONS] = sessions;
  const path = join(dir, "ao-steer.sock");
  // A socket that still answers belongs to another live Pi process; leave it
  // alone. One that does not is stale.
  const probe = createConnection(path);
  probe.on("connect", () => probe.destroy());
  probe.on("error", () => {
    try { rmSync(path, { force: true }); } catch {}
    const server = createServer((conn) => answerSteer(conn, sessions));
    server.on("error", () => {});
    server.listen(path, () => {
      process.once("exit", () => {
        try { rmSync(path, { force: true }); } catch {}
      });
    });
    server.unref();
  });
  return sessions;
}

// answerSteer reads one steer request and answers it once. A steer reaches
// only a running turn, after its current tool calls and before its next model
// call. With no turn running AO is told so and nothing is started:
// sendMessage never starts a turn by itself.
function answerSteer(conn, sessions) {
  let buffer = "";
  let handled = false;
  const answer = (reply) => {
    handled = true;
    buffer = "";
    conn.end(JSON.stringify(reply) + "\n");
  };
  conn.setEncoding("utf8");
  conn.on("error", () => {});
  conn.on("data", (chunk) => {
    if (handled) return;
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline < 0) {
      if (buffer.length > MAX_REQUEST_CHARS) answer({ outcome: "error", reason: "the steer is too long" });
      return;
    }
    try {
      const request = JSON.parse(buffer.slice(0, newline));
      const text = typeof request.text === "string" ? request.text.trim() : "";
      const session = sessions.get(request.sessionId);
      if (!text) {
        answer({ outcome: "error", reason: "the steer has no text" });
      } else if (!session || session.ctx.isIdle()) {
        answer({ outcome: "promptRequired" });
      } else {
        session.pi.sendMessage({ customType: "ao-steer", content: text, display: true }, { deliverAs: "steer" });
        answer({ outcome: "injected" });
      }
    } catch (error) {
      answer({ outcome: "error", reason: String(error) });
    }
  });
}

const BROWSER = Symbol.for("ao.pi.browser");
const BROWSER_TOOLS = ["browser_run", "browser"];
const BROWSER_START_MS = 10_000;

// browserServer returns this process's connection to AO's tool server
// (`ao mcp`), or undefined when AO gave it no browser access. pi-acp's process
// outlives a launch, so each load looks for the access of a newer one. The file
// is deleted once read and the variable leaves the environment, so a pi the
// agent starts from here gets neither.
function browserServer() {
  const state = (globalThis[BROWSER] ??= { file: process.env.AO_PI_BROWSER_FILE ?? "" });
  delete process.env.AO_PI_BROWSER_FILE;
  if (!state.file) return undefined;
  try {
    const capability = readFileSync(state.file, "utf8").trim();
    rmSync(state.file, { force: true });
    state.server?.stop();
    state.server = startBrowserServer(capability);
  } catch {}
  if (state.server?.stopped) state.server = startBrowserServer(state.server.capability);
  return state.server;
}

function startBrowserServer(capability) {
  const child = spawn("ao", ["mcp"], {
    env: { ...process.env, AO_BROWSER_CAPABILITY: capability },
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  const pending = new Map();
  const server = { capability, stopped: false };
  let nextId = 0;
  let buffer = "";
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const stopped = () => {
    server.stopped = true;
    for (const call of pending.values()) call.reject(new Error("Orchestrator's browser tools stopped"));
    pending.clear();
  };
  child.on("error", stopped);
  child.on("exit", stopped);
  child.stdin.on("error", () => {});
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop();
    for (const line of lines) {
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const call = message.method ? undefined : pending.get(message.id);
      if (!call) continue;
      pending.delete(message.id);
      if (message.error) call.reject(new Error(message.error.message));
      else call.resolve(message.result);
    }
  });
  // An idle connection must not keep pi-acp's process alive.
  for (const handle of [child, child.stdin, child.stdout]) handle.unref?.();
  const request = (method, params, signal) => new Promise((resolve, reject) => {
    if (server.stopped) return reject(new Error("Orchestrator's browser tools stopped"));
    if (signal?.aborted) return reject(new Error("Stopped"));
    const id = ++nextId;
    const abort = () => {
      pending.delete(id);
      send({ method: "notifications/cancelled", params: { requestId: id } });
      reject(new Error("Stopped"));
    };
    const settle = (done) => (value) => { signal?.removeEventListener("abort", abort); done(value); };
    pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
    signal?.addEventListener("abort", abort, { once: true });
    send({ id, method, params });
  });
  server.stop = () => child.kill();
  server.call = (name, args, signal) => request("tools/call", { name, arguments: args }, signal);
  server.tools = (async () => {
    await request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "ao-pi", version: "1" } });
    send({ method: "notifications/initialized" });
    const { tools } = await request("tools/list", {});
    return tools.filter((tool) => BROWSER_TOOLS.includes(tool.name));
  })();
  server.tools.catch(() => {});
  return server;
}

async function addBrowserTools(pi) {
  const server = browserServer();
  if (!server) return;
  const tools = await Promise.race([
    server.tools.catch(() => []),
    new Promise((resolve) => setTimeout(resolve, BROWSER_START_MS, []).unref()),
  ]);
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.title ?? tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(_id, args, signal) {
        const current = browserServer();
        await current.tools;
        const result = await current.call(tool.name, args, signal);
        // Pi marks a call failed only when it throws.
        if (result.isError) throw new Error(result.content.map((part) => part.text ?? "").join("\n"));
        return { content: result.content, details: {} };
      },
    });
  }
}

export default async function (pi) {
  await addBrowserTools(pi);
  // Pi's ACP adapter never emits session_start, so the socket opens when this
  // loads and the Pi session registers on its first turn, which brings its
  // context.
  const sessions = steerSessions();
  if (!sessions) return;
  let registered = "";
  const unregister = () => {
    if (registered && sessions.get(registered)?.pi === pi) sessions.delete(registered);
    registered = "";
  };
  const register = async (_event, ctx) => {
    const id = ctx.sessionManager.getSessionId() ?? "";
    if (!id) return;
    if (registered !== id) unregister();
    registered = id;
    sessions.set(id, { pi, ctx });
  };
  pi.on("session_start", register);
  pi.on("agent_start", register);
  pi.on("turn_start", register);
  pi.on("session_shutdown", async () => unregister());
}
