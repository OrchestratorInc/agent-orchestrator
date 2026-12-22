import { createHash } from "node:crypto";
import path from "node:path";
import type { ScriptApproval } from "../shared/script-approval";

export function scriptApproval(input: ScriptApproval) {
	const clean = (value: unknown): value is string =>
		typeof value === "string" && value.length <= 4096 && !value.includes("\0");
	if (!input || !clean(input.id) || !input.id || !clean(input.path) || !path.isAbsolute(input.path)) throw new Error("Missing project identity.");
	const fields = [input.id, input.path];
	const commands = { postCreate: input.postCreate ?? [], preRemove: input.preRemove ?? [], symlinks: input.symlinks ?? [] };
	for (const [name, rows] of Object.entries(commands)) {
		if (!Array.isArray(rows) || rows.length > 128 || !rows.every(clean)) throw new Error("Invalid workspace scripts.");
		fields.push(name, String(rows.length), ...rows);
	}
	const env = input.env ?? {};
	if (typeof env !== "object" || Array.isArray(env)) throw new Error("Invalid workspace environment.");
	const keys = Object.keys(env).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
	if (keys.length > 128 || !keys.every(key => clean(key) && clean(env[key]))) throw new Error("Invalid workspace environment.");
	fields.push("env", String(keys.length));
	for (const key of keys) fields.push(key, env[key]);
	const detail = JSON.stringify({ project: input.id, path: input.path, ...commands, env }, null, 2)
		.replace(/[\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, value => "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0"));
	if (detail.length > 4096) throw new Error("Review smaller scripts to ensure all commands are visible.");
	return { detail, digest: createHash("sha256").update(fields.join("\0")).digest("hex") };
}
