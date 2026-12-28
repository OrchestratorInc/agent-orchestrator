import { v1AgentApp } from "./node_modules/@agentclientprotocol/claude-agent-acp/dist/v1/acp-agent.js";
import { resolveSettings } from "@anthropic-ai/claude-agent-sdk";
import { createInterface } from "node:readline";

console.log = console.info = console.warn = console.debug = console.error;
process.on("unhandledRejection", reason => console.error(reason));
const policy = await resolveSettings({ settingSources: [] });
Object.assign(process.env, policy.effective.env);
const chats = new Map();

function send(message) {
	return new Promise((resolve, reject) => {
		process.stdout.write(JSON.stringify(message) + "\n", error => error ? reject(error) : resolve());
	});
}

function open(channel, env) {
	let input;
	const readable = new ReadableStream({ start(controller) { input = controller; } });
	const writable = new WritableStream({ write: frame => send({ channel, frame }) });
	const controller = new AbortController();
	const chat = { input, controller };
	const { closed } = v1AgentApp(console, agent => {
		agent.aoTransport = { env, signal: controller.signal };
		chat.agent = agent;
	}).connect({ readable, writable });
	chats.set(channel, chat);
	closed.then(() => close(channel)).catch(console.error);
	return chat;
}

async function close(channel) {
	const chat = chats.get(channel);
	if (!chat) return;
	chats.delete(channel);
	const queries = Object.values(chat.agent.sessions).map(session => session.query);
	let timer;
	try {
		await Promise.race([
			chat.agent.dispose(),
			new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
		]);
	} finally {
		clearTimeout(timer);
		chat.controller.abort();
		await Promise.allSettled(queries.map(query => query.return()));
		chat.input.close();
		await send({ channel, closed: true });
	}
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
	const { channel, frame, env } = JSON.parse(line);
	if (!frame) {
		const done = chats.has(channel) ? close(channel) : send({ channel, closed: true });
		void done.catch(console.error);
		continue;
	}
	const chat = chats.get(channel) ?? open(channel, env);
	chat.input.enqueue(frame);
}
await Promise.allSettled([...chats.keys()].map(close));
